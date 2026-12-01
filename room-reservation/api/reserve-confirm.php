<?php
declare(strict_types=1);

/**
 * room-reservation/api/chat-reserve.php
 *
 * AI chatbot middleware — executes a room reservation that the AI
 * has already collected and the faculty has confirmed via the chat UI.
 *
 * This endpoint reuses the same validation rules as submit-faculty-reserve.php
 * but accepts JSON only (no file upload — AI-assisted reservations are always
 * filed as 'personal' with no request letter; one can be attached from the Reserve form).
 *
 * POST body (JSON):
 *   csrf_token, room_id, reservation_date, start_time, end_time,
 *   purpose, attendees (optional, default 1)
 *
 * Response:
 *   { status: 'success', reservation_id, room_name, final_status, message }
 *   { status: 'error',   message }
 *
 * Depth: 2  →  config prefix: __DIR__ . '/../../config/…'
 */

ini_set('display_errors', '0');
ini_set('display_startup_errors', '0');
error_reporting(E_ALL);
ini_set('log_errors', '1');

require_once __DIR__ . '/../../config/security-headers.php';
date_default_timezone_set('Asia/Manila');

ob_start();
header('Content-Type: application/json');
header('Cache-Control: no-store');

function reserve_respond(int $code, string $status, string $message, array $extra = []): never
{
    ob_end_clean();
    http_response_code($code);
    echo json_encode(array_merge(['status' => $status, 'message' => $message], $extra));
    exit;
}

// ── Method guard ──────────────────────────────────────────────────────────────
if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    reserve_respond(405, 'error', 'Method not allowed.');
}

// ── Session guard ─────────────────────────────────────────────────────────────
require_once __DIR__ . '/../../config/session.php';
if (empty($_SESSION['faculty_id'])) {
    reserve_respond(401, 'error', 'Unauthorized.');
}
$faculty_id   = (string)$_SESSION['faculty_id'];
$faculty_name = (string)($_SESSION['faculty_name'] ?? '');

// ── Parse JSON body ───────────────────────────────────────────────────────────
$body = json_decode((string)file_get_contents('php://input'), true);
if (!is_array($body)) {
    reserve_respond(400, 'error', 'Invalid request body.');
}

// ── CSRF guard ────────────────────────────────────────────────────────────────
require_once __DIR__ . '/../../config/csrf.php';
$submitted_token = trim((string)($body['csrf_token'] ?? ''));
$session_token   = (string)($_SESSION['csrf_token'] ?? '');
if ($session_token === '' || $submitted_token === '' || !hash_equals($session_token, $submitted_token)) {
    reserve_respond(403, 'error', 'Invalid session token. Please refresh the page.');
}

// ── Extract and validate fields ───────────────────────────────────────────────
$room_id    = (int)($body['room_id']           ?? 0);
$res_date   = trim((string)($body['reservation_date'] ?? ''));
$start_time = trim((string)($body['start_time']       ?? ''));
$end_time   = trim((string)($body['end_time']         ?? ''));
$purpose    = trim((string)($body['purpose']          ?? ''));
$attendees  = max(1, (int)($body['attendees']         ?? 1));

if (!$room_id || !$res_date || !$start_time || !$end_time || !$purpose) {
    reserve_respond(422, 'error', 'Missing required reservation details. Please try again.');
}

// Past datetime check
$now_manila   = new DateTime('now', new DateTimeZone('Asia/Manila'));
$req_datetime = DateTime::createFromFormat(
    'Y-m-d H:i',
    $res_date . ' ' . $start_time,
    new DateTimeZone('Asia/Manila')
);
if ($req_datetime === false || $req_datetime <= $now_manila) {
    reserve_respond(422, 'error', 'The reservation date and time is in the past. Please choose a future time.');
}

// End must be after start
if ($end_time <= $start_time) {
    reserve_respond(422, 'error', 'End time must be after start time.');
}

// ── Database connection ───────────────────────────────────────────────────────
require_once __DIR__ . '/../../config/db.php';
$conn = getDB();
$conn->set_charset('utf8mb4');

// ── Reservation rules from Settings → Arbitration ───────────────────────
require_once __DIR__ . '/../core/room-rules.php';
RoomRules::load($conn);
// Room schedule rules (Settings → Arbitration → Room schedule): open days, hours, longest reservation
foreach ([RoomRules::closedDayError($res_date), RoomRules::hoursError($start_time, $end_time), RoomRules::lengthError($start_time, $end_time)] as $schedule_err) {
    if ($schedule_err !== null) {
        reserve_respond(422, 'error', $schedule_err);
    }
}

// No additional cap — max hours is enforced by RoomRules::lengthError() above

$advance_err = RoomRules::advanceError($res_date);
if ($advance_err !== null) {
    reserve_respond(422, 'error', $advance_err);
}
// The assistant cannot attach a file, so when a letter is required a later date has to be booked on the Facilities page
if (RoomRules::letterRequired() && RoomRules::isLaterDate($res_date)) {
    reserve_respond(422, 'error', 'A request letter is required for later-date reservations. Please reserve it from the Facilities page so you can attach one.');
}

// ── Verify room exists and is bookable ────────────────────────────────────────
$room_chk = $conn->prepare(
    "SELECT room_name FROM tbl_rooms
      WHERE room_id = ? AND is_archived = 0 AND status = 'Available'
      LIMIT 1"
);
$room_chk->bind_param('i', $room_id);
$room_chk->execute();
$room_row = $room_chk->get_result()->fetch_assoc();
$room_chk->close();

if (!$room_row) {
    reserve_respond(422, 'error', 'That room is no longer available for booking. Please choose a different room.');
}
$room_name = (string)$room_row['room_name'];

// ── Quota check ───────────────────────────────────────────────────────────────
require_once __DIR__ . '/../core/room-quota.php';
require_once __DIR__ . '/../core/room-buffer.php';   // 10-minute review buffer for same-day requests
fcty_quota_lock($conn, $faculty_id);

$active_now = fcty_active_room_reservations($conn, $faculty_id);
if (count($active_now) >= RoomRules::maxActive()) {
    fcty_quota_unlock($conn, $faculty_id);
    reserve_respond(409, 'error',
        'You already have ' . RoomRules::maxActive() . ' active room reservations. '
        . 'Cancel one or wait until it ends before reserving another.'
    );
}

// ── Same-day buffer: refuse an overlap up front (first come, first served) ────
$buffered = ps_room_is_buffered_same_day($res_date);
if ($buffered) {
    $overlap_err = ps_room_overlap_error($conn, $room_id, $res_date, $start_time, $end_time);
    if ($overlap_err !== null) {
        fcty_quota_unlock($conn, $faculty_id);
        reserve_respond(409, 'error', $overlap_err);
    }
}

// ── Filed as the faculty member's own reservation ─────────────────────────────
$submitted_as = 'personal';

// ── Insert reservation ────────────────────────────────────────────────────────
// Same-day: Approved at once. A LATER DATE waits for an admin's decision.
$is_future_day   = ps_room_is_future_date($res_date);
$hold_for_review = RoomRules::holdsForReview($res_date) || $buffered;   // later date, same-day buffer, or same-day when auto-confirm is off
$initial_status = $hold_for_review ? 'Waiting' : 'Approved';
if ($hold_for_review) {
    ps_room_ensure_waiting_status($conn);
}
$ins = $conn->prepare(
    "INSERT INTO tbl_room_reservations
        (room_id, faculty_id, faculty_name, submitted_as,
         purpose, attendees, reservation_date, start_time, end_time,
         status, request_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())"
);
$ins->bind_param(
    'issssissss',
    $room_id, $faculty_id, $faculty_name, $submitted_as,
    $purpose, $attendees, $res_date, $start_time, $end_time, $initial_status
);

if (!$ins->execute()) {
    fcty_quota_unlock($conn, $faculty_id);
    error_log('[PUPSync chat-reserve] insert failed: ' . $conn->error);
    reserve_respond(500, 'error', 'Could not save the reservation. Please try again.');
}
$reservation_id = (int)$conn->insert_id;
$ins->close();

// ── Run Arbitration Engine ────────────────────────────────────────────────────
require_once __DIR__ . '/../../equipment-booking/core/arbitration-engine.php';
ArbitrationEngine::processRoomReservation($conn, $reservation_id, $hold_for_review);

// ── Check final status ────────────────────────────────────────────────────────
$sel = $conn->prepare(
    "SELECT status, reason FROM tbl_room_reservations WHERE id = ? LIMIT 1"
);
$sel->bind_param('i', $reservation_id);
$sel->execute();
$final = $sel->get_result()->fetch_assoc();
$sel->close();

$final_status = (string)($final['status'] ?? 'Approved');
$final_reason = (string)($final['reason'] ?? '');

// Same-day request that passed every check: start its review buffer.
$buffer_info = [];
if ($buffered && $final_status === 'Waiting') {
    $buffer_deadline = ps_room_buffer_deadline($res_date, $start_time);
    ps_room_buffer_mark($conn, $reservation_id, $buffer_deadline);
    $buffer_info = ps_room_buffer_payload($buffer_deadline);
}

fcty_quota_unlock($conn, $faculty_id);

// If declined, remove the row (same as submit-student-reserve.php behaviour)
if ($final_status === 'Declined') {
    $del = $conn->prepare("DELETE FROM tbl_room_reservations WHERE id = ?");
    if ($del) { $del->bind_param('i', $reservation_id); $del->execute(); $del->close(); }
    reserve_respond(409, 'error',
        'The reservation could not be approved: ' . ($final_reason ?: 'time slot conflict.')
        . ' Please choose a different room or time.'
    );
}

// ── Success ───────────────────────────────────────────────────────────────────
ob_end_clean();
http_response_code(200);
echo json_encode($buffer_info + [
    'status'         => 'success',
    'message'        => $buffer_info
        ? 'Reservation request sent – an admin has a few minutes to review it; if nobody acts it is confirmed automatically when the room is still free.'
        : ($final_status === 'Waiting' ? 'Reservation request sent – waiting for admin approval.' : 'Reservation confirmed.'),
    'reservation_id' => $reservation_id,
    'room_name'      => $room_name,
    'final_status'   => $final_status,
    'res_date'       => $res_date,
    'start_time'     => $start_time,
    'end_time'       => $end_time,
]);
