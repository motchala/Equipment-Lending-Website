<?php

/** Send an administrator-authored overdue-return notice to one faculty inbox. */

declare(strict_types=1);

ob_start();
require_once __DIR__ . '/../../config/security-headers.php';
header('Content-Type: application/json');

function overdue_notice_response(int $code, string $message, array $extra = []): void
{
    while (ob_get_level() > 0) ob_end_clean();
    http_response_code($code);
    echo json_encode(array_merge(['status' => $code < 400 ? 'success' : 'error', 'message' => $message], $extra));
    exit;
}

/** Every overdue notice this endpoint sends starts its title with this text (used for the once-a-day limit). */
const OVERDUE_NOTICE_TITLE_PREFIX = 'Immediate Return Required: ';

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    overdue_notice_response(405, 'POST is required.');
}

require_once __DIR__ . '/../../config/session.php';
if (empty($_SESSION['admin']) || $_SESSION['admin'] !== true) {
    overdue_notice_response(401, 'Unauthorized. Admin access is required.');
}
require_once __DIR__ . '/../../config/csrf.php';
$csrf = (string)($_POST['csrf_token'] ?? '');
if ($csrf === '' || empty($_SESSION['csrf_token']) || !hash_equals($_SESSION['csrf_token'], $csrf)) {
    overdue_notice_response(403, 'Invalid or expired session. Please refresh the page and try again.');
}

$rawId = $_POST['request_id'] ?? '';
if (!is_scalar($rawId) || !ctype_digit((string)$rawId) || (int)$rawId < 1) {
    overdue_notice_response(400, 'Invalid overdue loan.');
}

date_default_timezone_set('Asia/Manila');
require_once __DIR__ . '/../../config/db.php';
require_once __DIR__ . '/../../shared/core/activity-logger.php';
require_once __DIR__ . '/../../notifications/core/faculty-data.php';
require_once __DIR__ . '/../../notifications/core/preferences.php';
require_once __DIR__ . '/../../notifications/core/push.php';

$conn = getDB();
$conn->set_charset('utf8mb4');
admin_activity_bootstrap($conn);
fnotif_ensure_admin_notice_table($conn);

$requestId = (int)$rawId;
$adminName = (string)($_SESSION['admin_name'] ?? 'Admin');
$adminId = admin_current_id($conn);
$noticeTransactionOpen = false;

try {
    $loanStmt = $conn->prepare(
        "SELECT id, faculty_id, faculty_name, equipment_name, return_date, return_time
           FROM tbl_requests
          WHERE id = ? AND status = 'Overdue'
          LIMIT 1"
    );
    if (!$loanStmt) throw new RuntimeException('Could not read the overdue loan.');
    $loanStmt->bind_param('i', $requestId);
    $loanStmt->execute();
    $loan = $loanStmt->get_result()->fetch_assoc();
    $loanStmt->close();

    if (!$loan) {
        overdue_notice_response(409, 'This loan is no longer overdue, so no notice was sent.');
    }

    $dueTime = !empty($loan['return_time']) ? (string)$loan['return_time'] : '23:59:59';
    $dueTs = (new DateTimeImmutable(
        (string)$loan['return_date'] . ' ' . $dueTime,
        new DateTimeZone('Asia/Manila')
    ))->getTimestamp();
    $lateDuration = fnotif_overdue_duration(time() - $dueTs);
    $dueLabel = date('F j, Y', $dueTs);
    if (!empty($loan['return_time'])) $dueLabel .= ' at ' . date('g:i A', $dueTs);
    $title = OVERDUE_NOTICE_TITLE_PREFIX . $loan['equipment_name'];
    $message = 'This is an official overdue-return notice from PUPSync Admin. '
        . $loan['equipment_name'] . ' was due on ' . $dueLabel . ' and is now overdue by '
        . $lateDuration . '. '
        . 'Please return this equipment to the Admin Office immediately. Your borrowing access remains blocked until the return is recorded.';

    // The unique daily claim serializes sends for one faculty across all overdue loans/admins.
    // The history check also honors notices sent before the claim table was introduced.
    $nowStr    = date('Y-m-d H:i:s');
    $dayStart  = date('Y-m-d') . ' 00:00:00';
    $dayEnd    = date('Y-m-d', strtotime('tomorrow')) . ' 00:00:00';
    $unlockTs  = strtotime('tomorrow');
    $titleLike = OVERDUE_NOTICE_TITLE_PREFIX . '%';
    $facultyId = (string)$loan['faculty_id'];

    $conn->begin_transaction();
    $noticeTransactionOpen = true;

    $prior = $conn->prepare(
        'SELECT MAX(created_at) AS sent_at
           FROM tbl_faculty_admin_notice
          WHERE faculty_id = ? AND title LIKE ? AND created_at >= ? AND created_at < ?'
    );
    if (!$prior) throw new RuntimeException('Could not check the daily notice limit.');
    $prior->bind_param('ssss', $facultyId, $titleLike, $dayStart, $dayEnd);
    $prior->execute();
    $priorAt = $prior->get_result()->fetch_assoc()['sent_at'] ?? null;
    $prior->close();
    if ($priorAt !== null) {
        $conn->rollback();
        $noticeTransactionOpen = false;
        $when = ' at ' . date('g:i A', strtotime((string)$priorAt));
        overdue_notice_response(
            429,
            'A notice was already sent to ' . $loan['faculty_name'] . ' today' . $when . '. You can send another one tomorrow.',
            ['code' => 'already_sent_today', 'faculty_id' => $facultyId, 'unlock_ts' => $unlockTs]
        );
    }

    $claim = $conn->prepare(
        'INSERT INTO tbl_faculty_admin_notice_daily (faculty_id, notice_date, request_id, created_at)
         VALUES (?, ?, ?, ?)'
    );
    if (!$claim) throw new RuntimeException('Could not claim the daily notice limit.');
    $today = date('Y-m-d');
    $claim->bind_param('ssis', $facultyId, $today, $requestId, $nowStr);
    $claimError = 0;
    $claimed = false;
    try {
        $claimed = $claim->execute();
    } catch (mysqli_sql_exception $e) {
        $claimError = (int)$e->getCode();
    }
    if (!$claimed) {
        if ($claimError === 0) $claimError = (int)$claim->errno;
        $claim->close();
        $conn->rollback();
        $noticeTransactionOpen = false;
        if ($claimError === 1062) {
            overdue_notice_response(
                429,
                'A notice was already sent to ' . $loan['faculty_name'] . ' today. You can send another one tomorrow.',
                ['code' => 'already_sent_today', 'faculty_id' => $facultyId, 'unlock_ts' => $unlockTs]
            );
        }
        throw new RuntimeException('Could not claim the daily notice limit.');
    }
    $claim->close();

    $insert = $conn->prepare(
        'INSERT INTO tbl_faculty_admin_notice
            (faculty_id, request_id, admin_id, admin_name, title, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    if (!$insert) throw new RuntimeException('Could not prepare the notice.');
    $insert->bind_param('siissss', $facultyId, $requestId, $adminId, $adminName, $title, $message, $nowStr);
    if (!$insert->execute()) {
        $insert->close();
        throw new RuntimeException('Could not send the notice.');
    }
    $insert->close();
    $conn->commit();
    $noticeTransactionOpen = false;

    admin_log_activity(
        $conn,
        'request',
        'Sent overdue return notice for ' . $loan['equipment_name'] . ' to ' . $loan['faculty_name'],
        null,
        ['action' => 'overdue_notice_sent', 'ref_type' => 'request', 'ref_id' => $requestId]
    );

    // Push notification — mirrors the in-app overdue notice
    

    // The On Loan screen calls this with fetch() and updates the row in place (no page reload).
    // A plain form post (no JavaScript) still gets the old redirect.
    if (strtolower((string)($_SERVER['HTTP_X_REQUESTED_WITH'] ?? '')) !== 'xmlhttprequest') {
        header('Location: ../../admin-dashboard.php?view=inventory&notice_sent=1#tab-inventory', true, 303);
        exit;
    }
    $cnt = 1;
    $cntStmt = $conn->prepare('SELECT COUNT(*) FROM tbl_faculty_admin_notice WHERE request_id = ?');
    if ($cntStmt) {
        $cntStmt->bind_param('i', $requestId);
        $cntStmt->execute();
        $cntStmt->bind_result($cnt);
        $cntStmt->fetch();
        $cntStmt->close();
    }
    overdue_notice_response(200, 'Overdue notice sent to the borrower.', [
        'request_id'   => $requestId,
        'faculty_id'   => $facultyId,
        'notice_count' => (int)$cnt,
        'last_label'   => date('M j, Y g:i A', strtotime($nowStr)),
        'unlock_ts'    => $unlockTs,
    ]);
} catch (Throwable $e) {
    if ($noticeTransactionOpen) {
        $conn->rollback();
    }
    error_log('[send-overdue-notice] ' . $e->getMessage());
    overdue_notice_response(500, 'Could not send the overdue notice. Please try again.');
}
