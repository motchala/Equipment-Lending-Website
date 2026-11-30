<?php

/** Record an administrator-verified equipment return without a QR token. */

declare(strict_types=1);

ob_start();
require_once __DIR__ . '/../../config/security-headers.php';
header('Content-Type: application/json');

function manual_return_response(int $code, string $status, string $message): void
{
    while (ob_get_level() > 0) ob_end_clean();
    http_response_code($code);
    echo json_encode(['status' => $status, 'message' => $message]);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    manual_return_response(405, 'error', 'POST is required.');
}

require_once __DIR__ . '/../../config/session.php';
if (empty($_SESSION['admin']) || $_SESSION['admin'] !== true) {
    manual_return_response(401, 'error', 'Unauthorized. Admin access is required.');
}

require_once __DIR__ . '/../../config/csrf.php';
$csrf = (string)($_POST['csrf_token'] ?? '');
if ($csrf === '' || empty($_SESSION['csrf_token']) || !hash_equals($_SESSION['csrf_token'], $csrf)) {
    manual_return_response(403, 'error', 'Invalid or expired session. Please refresh the page and try again.');
}

$rawId = $_POST['request_id'] ?? '';
if (!is_scalar($rawId) || !ctype_digit((string)$rawId) || (int)$rawId < 1) {
    manual_return_response(400, 'error', 'Invalid loan record.');
}
$condition = trim((string)($_POST['return_condition'] ?? 'Good'));
if (!in_array($condition, ['Good', 'Fair', 'Damaged', 'Missing'], true)) {
    manual_return_response(400, 'error', 'Invalid return condition.');
}
$notes = trim((string)($_POST['admin_notes'] ?? ''));
if (mb_strlen($notes) > 2000) {
    manual_return_response(400, 'error', 'Admin notes must be 2,000 characters or fewer.');
}

date_default_timezone_set('Asia/Manila');
require_once __DIR__ . '/../../config/db.php';
require_once __DIR__ . '/../core/booking-schedule.php';
require_once __DIR__ . '/../../shared/core/activity-logger.php';

$conn = getDB();
$conn->set_charset('utf8mb4');
BookingSchedule::ensureSchema($conn);
admin_activity_bootstrap($conn);
$requestId = (int)$rawId;
$adminName = (string)($_SESSION['admin_name'] ?? 'Admin');
$adminId = admin_current_id($conn);

try {
    $conn->begin_transaction();
    $find = $conn->prepare(
        "SELECT id, faculty_id, faculty_name, equipment_name, status, borrow_qty, stock_applied, batch_id
           FROM tbl_requests WHERE id = ? LIMIT 1 FOR UPDATE"
    );
    if (!$find) throw new RuntimeException('Could not read the loan record.');
    $find->bind_param('i', $requestId);
    $find->execute();
    $loan = $find->get_result()->fetch_assoc();
    $find->close();

    if (!$loan) {
        $conn->rollback();
        manual_return_response(404, 'error', 'Loan record not found.');
    }
    if (!in_array($loan['status'], ['Approved', 'On Loan', 'Overdue'], true)) {
        $conn->rollback();
        manual_return_response(409, 'error', 'This loan has already been closed or cannot be returned.');
    }

    $returnedAt = date('Y-m-d H:i:s');
    $update = $conn->prepare(
        "UPDATE tbl_requests SET status = 'Returned', returned_at = ?, return_token = NULL,
                return_condition = ?
          WHERE id = ? AND status IN ('Approved', 'On Loan', 'Overdue')"
    );
    if (!$update) throw new RuntimeException('Could not update the loan record.');
    $update->bind_param('ssi', $returnedAt, $condition, $requestId);
    $update->execute();
    if ($update->affected_rows !== 1) {
        $update->close();
        throw new RuntimeException('The loan changed before its return could be recorded.');
    }
    $update->close();

    // Do not add stock for a future booking that has never taken stock out.
    // A 'Missing' item never came back, so its stock is not restored (same rule as the QR return).
    $returnQty = ((int)$loan['stock_applied'] === 1) ? max(1, (int)$loan['borrow_qty']) : 0;
    if ($returnQty > 0 && !in_array($condition, ['Missing', 'Damaged'], true)) {
        $stock = $conn->prepare('UPDATE tbl_inventory SET quantity = quantity + ? WHERE item_name = ?');
        if (!$stock) throw new RuntimeException('Could not restore inventory.');
        $stock->bind_param('is', $returnQty, $loan['equipment_name']);
        $stock->execute();
        if ($stock->affected_rows !== 1) {
            $stock->close();
            throw new RuntimeException('The inventory item no longer exists.');
        }
        $stock->close();
    }

    // Write the return condition back to the catalog so the item's current
    // condition reflects the last known state. Only downgrade (Damaged/Missing/Fair)
    // — do not overwrite a worse condition with 'Good' since another unit of the
    // same item might already be flagged.
    if (in_array($condition, ['Damaged', 'Missing', 'Fair'], true)) {
        $condUpd = $conn->prepare(
            "UPDATE tbl_inventory SET `condition` = ? WHERE item_name = ? LIMIT 1"
        );
        if ($condUpd) {
            $condUpd->bind_param('ss', $condition, $loan['equipment_name']);
            $condUpd->execute();
            $condUpd->close();
        }
    }

    $details = 'Condition: ' . $condition . ($notes === '' ? '' : "\nNotes: " . $notes);
    $reason = 'Equipment returned manually by an administrator - condition: ' . $condition;
    $log = $conn->prepare(
        "INSERT INTO tbl_arbitration_log
            (request_id, borrower_id, borrower_name, equipment_name, decision, rule_applied, reason, override_by, override_by_id, override_reason, created_at)
         VALUES (?, ?, ?, ?, 'Returned', 'manual_return', ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
            decision = 'Returned', rule_applied = 'manual_return', reason = VALUES(reason),
            override_by = VALUES(override_by), override_by_id = VALUES(override_by_id),
            override_reason = VALUES(override_reason), created_at = VALUES(created_at)"
    );
    if (!$log) throw new RuntimeException('Could not record the return.');
    $log->bind_param('isssssiss', $requestId, $loan['faculty_id'], $loan['faculty_name'], $loan['equipment_name'], $reason, $adminName, $adminId, $details, $returnedAt);
    $log->execute();
    $log->close();

    // Damaged / Missing: tell the faculty on their account, same as the QR return does.
    if (in_array($condition, ['Damaged', 'Missing'], true)) {
        $noticeTitle = ($condition === 'Missing' ? 'Missing Item Reported' : 'Damaged Item Reported') . ': ' . $loan['equipment_name'];
        $noticeMsg   = 'Admin recorded your returned item "' . $loan['equipment_name'] . '" as ' . strtolower($condition)
            . '. This has been flagged on your account and may affect future borrow requests. Contact the admin office if you believe this is an error.';
        $notice = $conn->prepare(
            "INSERT INTO tbl_faculty_admin_notice
                (faculty_id, request_id, admin_id, admin_name, title, message, created_at)
             VALUES (?, ?, ?, ?, ?, ?, NOW())"
        );
        if ($notice) {
            $notice->bind_param('siisss', $loan['faculty_id'], $requestId, $adminId, $adminName, $noticeTitle, $noticeMsg);
            $notice->execute();
            $notice->close();
        }
    }

    $conn->commit();
    admin_log_activity(
        $conn,
        'request',
        'Returned ' . $loan['equipment_name'] . ' (' . $condition . ') - ' . $loan['faculty_name'] . ' [manual]',
        null,
        ['action' => 'request_returned', 'ref_type' => 'request', 'ref_id' => $requestId]
    );
    // The On Loan screen calls this with fetch() (X-Requested-With: XMLHttpRequest) and updates
    // the row in place, so no page reload is needed. A plain form post (no JavaScript) still
    // gets the old redirect.
    if (strtolower((string)($_SERVER['HTTP_X_REQUESTED_WITH'] ?? '')) !== 'xmlhttprequest') {
        header('Location: ../../admin-dashboard.php?view=inventory&manual_return=1#tab-inventory', true, 303);
        exit;
    }
    // Check if this request was part of a bundle and count still-active siblings.
    $bundleRemaining = 0;
    $bundleTotal     = 0;
    $batchId = trim((string)($loan['batch_id'] ?? ''));
    if ($batchId !== '') {
        $bsCount = $conn->prepare(
            "SELECT
               COUNT(*) AS total,
               SUM(CASE WHEN status IN ('Approved','On Loan','Overdue') THEN 1 ELSE 0 END) AS remaining
             FROM tbl_requests WHERE batch_id = ?"
        );
        if ($bsCount) {
            $bsCount->bind_param('s', $batchId);
            $bsCount->execute();
            $bsRow = $bsCount->get_result()->fetch_assoc();
            $bsCount->close();
            $bundleTotal     = (int)($bsRow['total']     ?? 0);
            $bundleRemaining = (int)($bsRow['remaining'] ?? 0);
        }
    }

    while (ob_get_level() > 0) ob_end_clean();
    http_response_code(200);
    $retTs = strtotime($returnedAt) ?: time();
    echo json_encode([
        'status'            => 'success',
        'message'           => 'Manual return recorded.',
        'request_id'        => $requestId,
        'was_overdue'       => $loan['status'] === 'Overdue',
        'returned_at_label' => date('M d, Y g:i A', $retTs),
        'returned_date'     => date('M d', $retTs),
        'returned_time'     => date('g:i A', $retTs),
        'handled_by'        => $adminName,
        'handled_label'     => date('M j, g:i A', $retTs),
        'bundle_remaining'  => $bundleRemaining,
        'bundle_total'      => $bundleTotal,
    ]);
    exit;
} catch (Throwable $e) {
    try {
        $conn->rollback();
    } catch (Throwable $ignored) {
    }
    error_log('[manual-return] ' . $e->getMessage());
    manual_return_response(500, 'error', 'Could not record the return. Please try again.');
}
