<?php
/**
 * equipment-booking/api/qr-status.php
 *
 * Read-only. Tells the Faculty page whether the Claim QR / Return QR that is open on screen
 * is still waiting to be scanned, so the QR pop-up can close itself once the admin has
 * processed it (the page asks only when a live update says something changed).
 *
 *   GET ?kind=claim|return &token=<the token inside the QR>
 *   -> { "ok": true, "remaining": N }
 *
 *   remaining = how many of THIS faculty's requests the QR still covers:
 *     claim   Approved requests that still carry this claim token (single) or bundle claim token
 *     return  On Loan / Overdue requests it still covers (the whole bundle when it is a bundle QR)
 *   0 means the QR has been used up (scanned and confirmed, manually handled, declined, ...).
 *
 * Only the signed-in faculty's own requests are ever counted, so a token that is not theirs
 * simply answers 0. No writes, no output other than the JSON above.
 */
require_once __DIR__ . '/../../config/security-headers.php';
require_once __DIR__ . '/../../config/session.php';

header('Content-Type: application/json');
header('Cache-Control: no-store');

if (empty($_SESSION['faculty_id'])) {
    http_response_code(401);
    echo json_encode(['ok' => false]);
    exit();
}
$uid = (string)$_SESSION['faculty_id'];
session_write_close();   // read-only call: do not hold the session lock

$kind  = (string)($_GET['kind'] ?? '');
$token = trim((string)($_GET['token'] ?? ''));

if (!in_array($kind, ['claim', 'return'], true) || $token === '' || !preg_match('/^[A-Za-z0-9_\-]{8,128}$/', $token)) {
    http_response_code(400);
    echo json_encode(['ok' => false]);
    exit();
}

require_once __DIR__ . '/../../config/db.php';
$conn = getDB();

$remaining = 0;

try {
    if ($kind === 'claim') {
        $stmt = $conn->prepare(
            "SELECT COUNT(*) AS n
               FROM tbl_requests
              WHERE faculty_id = ? AND status = 'Approved'
                AND (claim_token = ? OR bundle_claim_token = ?)"
        );
        if ($stmt) {
            $stmt->bind_param('sss', $uid, $token, $token);
            $stmt->execute();
            $remaining = (int)($stmt->get_result()->fetch_assoc()['n'] ?? 0);
            $stmt->close();
        }
    } else {
        // The token on a bundle's Return QR belongs to one row of the bundle; the QR covers every
        // item of that bundle that is still out.
        $stmt = $conn->prepare(
            "SELECT batch_id
               FROM tbl_requests
              WHERE faculty_id = ? AND return_token = ? AND status IN ('On Loan','Overdue')
              LIMIT 1"
        );
        if ($stmt) {
            $stmt->bind_param('ss', $uid, $token);
            $stmt->execute();
            $row = $stmt->get_result()->fetch_assoc();
            $stmt->close();

            if ($row) {
                $batch = trim((string)($row['batch_id'] ?? ''));
                if ($batch === '') {
                    $remaining = 1;
                } else {
                    $cnt = $conn->prepare(
                        "SELECT COUNT(*) AS n
                           FROM tbl_requests
                          WHERE faculty_id = ? AND batch_id = ? AND status IN ('On Loan','Overdue')"
                    );
                    if ($cnt) {
                        $cnt->bind_param('ss', $uid, $batch);
                        $cnt->execute();
                        $remaining = max(1, (int)($cnt->get_result()->fetch_assoc()['n'] ?? 1));
                        $cnt->close();
                    }
                }
            }
        }
    }
} catch (Throwable $e) {
    error_log('[PUPSync qr-status] ' . $e->getMessage());
    http_response_code(500);
    echo json_encode(['ok' => false]);
    $conn->close();
    exit();
}

$conn->close();
echo json_encode(['ok' => true, 'remaining' => $remaining]);
