<?php
declare(strict_types=1);
ini_set('display_errors', '0');
ini_set('log_errors', '1');

/**
 * room-reservation/api/ai-available-slots.php
 *
 * Returns available start times and their valid durations for a given
 * campus and date. Used by the AI chatbot to show only real free slots.
 *
 * POST body (JSON): { csrf_token, campus, date }
 * Response: { slots: [ { start: "09:00", label: "9:00 AM", durations: ["1h","2h","3h"] }, ... ] }
 */

require_once __DIR__ . '/../../config/security-headers.php';
date_default_timezone_set('Asia/Manila');

ob_start();
header('Content-Type: application/json');
header('Cache-Control: no-store');

function slots_respond(int $code, array $payload): never {
    ob_end_clean();
    http_response_code($code);
    echo json_encode($payload);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    slots_respond(405, ['error' => 'Method not allowed.']);
}

require_once __DIR__ . '/../../config/session.php';
if (empty($_SESSION['faculty_id'])) {
    slots_respond(401, ['error' => 'Unauthorized.']);
}

$body = json_decode((string)file_get_contents('php://input'), true);
if (!is_array($body)) {
    slots_respond(400, ['error' => 'Invalid request body.']);
}

require_once __DIR__ . '/../../config/csrf.php';
$submitted_token = trim((string)($body['csrf_token'] ?? ''));
$session_token   = (string)($_SESSION['csrf_token'] ?? '');
if ($session_token === '' || $submitted_token === '' ||
    !hash_equals($session_token, $submitted_token)) {
    slots_respond(403, ['error' => 'Invalid session token.']);
}

$campus = trim(strtolower((string)($body['campus'] ?? '')));
if (!in_array($campus, ['main', 'cite'], true)) {
    slots_respond(400, ['error' => 'campus must be "main" or "cite".']);
}
$campus_id = ($campus === 'cite') ? 2 : 1;

$res_date = trim((string)($body['date'] ?? ''));
if (!preg_match('/^\d{4}-\d{2}-\d{2}$/', $res_date)) {
    slots_respond(400, ['error' => 'date must be YYYY-MM-DD.']);
}

require_once __DIR__ . '/../../config/db.php';
$conn = getDB();
$conn->set_charset('utf8mb4');

require_once __DIR__ . '/../core/room-rules.php';
RoomRules::load($conn);

// Validate date
$closed_err = RoomRules::closedDayError($res_date);
if ($closed_err !== null) slots_respond(400, ['error' => $closed_err]);
$advance_err = RoomRules::advanceError($res_date);
if ($advance_err !== null) slots_respond(400, ['error' => $advance_err]);

$day_start  = (int)substr(RoomRules::dayStart(), 0, 2); // e.g. 7
$day_end    = (int)substr(RoomRules::dayEnd(),   0, 2); // e.g. 20
$max_hours  = RoomRules::maxHours();                     // e.g. 13

// Get all bookable rooms for this campus
$rooms_stmt = $conn->prepare(
    "SELECT r.room_id FROM tbl_rooms r
       JOIN tbl_buildings b ON b.building_id = r.building_id
      WHERE b.campus_id = ? AND r.status = 'Available' AND r.is_archived = 0"
);
$rooms_stmt->bind_param('i', $campus_id);
$rooms_stmt->execute();
$room_rows = $rooms_stmt->get_result()->fetch_all(MYSQLI_ASSOC);
$rooms_stmt->close();

if (empty($room_rows)) {
    slots_respond(200, ['slots' => [], 'message' => 'No bookable rooms at this campus.']);
}

$all_room_ids = array_column($room_rows, 'room_id');

// Build a blocked-hours map: room_id → array of [start_hour, end_hour] blocked ranges
// Sources: approved reservations + class schedule
$blocked = []; // room_id → array of [start_min, end_min]

// 1. Approved reservations
$placeholders = implode(',', array_fill(0, count($all_room_ids), '?'));
$types = str_repeat('i', count($all_room_ids));
require_once __DIR__ . '/../core/room-buffer.php';
$holds_sql = ps_room_buffer_ensure_column($conn)
    ? "(status = 'Approved' OR (status = 'Waiting' AND buffer_until IS NOT NULL))"
    : "status = 'Approved'";

$res_stmt = $conn->prepare(
    "SELECT room_id,
            HOUR(start_time)*60+MINUTE(start_time) AS start_min,
            HOUR(end_time)*60+MINUTE(end_time)     AS end_min
       FROM tbl_room_reservations
      WHERE room_id IN ({$placeholders})
        AND reservation_date = ?
        AND {$holds_sql}"
);
$bind_args = array_merge([$types . 's'], $all_room_ids, [$res_date]);
$refs = [];
foreach ($bind_args as $k => $v) { $refs[$k] = &$bind_args[$k]; }
call_user_func_array([$res_stmt, 'bind_param'], $refs);
$res_stmt->execute();
foreach ($res_stmt->get_result()->fetch_all(MYSQLI_ASSOC) as $row) {
    $blocked[(int)$row['room_id']][] = [(int)$row['start_min'], (int)$row['end_min']];
}
$res_stmt->close();

// 2. Class schedule conflicts
try {
    require_once __DIR__ . '/../core/class-schedule.php';
    $date_obj = new DateTimeImmutable($res_date, new DateTimeZone('Asia/Manila'));
    $iso_dow  = (int)$date_obj->format('N'); // 1=Mon…6=Sat
    $cs_stmt  = $conn->prepare(
        "SELECT room_id,
                HOUR(start_time)*60+MINUTE(start_time) AS start_min,
                HOUR(end_time)*60+MINUTE(end_time)     AS end_min
           FROM tbl_class_schedule
          WHERE room_id IN ({$placeholders})
            AND day_of_week = ?
            AND is_tba = 0"
    );
    $cs_bind = array_merge([$types . 'i'], $all_room_ids, [$iso_dow]);
    $cs_refs = [];
    foreach ($cs_bind as $k => $v) { $cs_refs[$k] = &$cs_bind[$k]; }
    call_user_func_array([$cs_stmt, 'bind_param'], $cs_refs);
    $cs_stmt->execute();
    foreach ($cs_stmt->get_result()->fetch_all(MYSQLI_ASSOC) as $row) {
        $blocked[(int)$row['room_id']][] = [(int)$row['start_min'], (int)$row['end_min']];
    }
    $cs_stmt->close();
} catch (Throwable $e) {
    error_log('[ai-available-slots] class schedule check failed: ' . $e->getMessage());
}

// For each start hour, find the maximum continuous duration with at least 1 free room
$total_rooms = count($all_room_ids);
$available_slots = [];

$now_manila = new DateTimeImmutable('now', new DateTimeZone('Asia/Manila'));
$is_today   = ($res_date === $now_manila->format('Y-m-d'));

for ($start_hour = $day_start; $start_hour < $day_end; $start_hour++) {
    $start_min = $start_hour * 60;

    // Skip past times for today
    if ($is_today) {
        $current_min = (int)$now_manila->format('G') * 60 + (int)$now_manila->format('i');
        if ($start_min <= $current_min) continue;
    }

    // Find valid durations: 1h, 2h, 3h (up to max_hours and day_end)
    $valid_durations = [];
    for ($dur = 1; $dur <= min($max_hours, $day_end - $start_hour); $dur++) {
        $end_min = $start_min + $dur * 60;
        if ($end_min > $day_end * 60) break;

        // Check if at least 1 room is free for [start_min, end_min]
        $free_exists = false;
        foreach ($all_room_ids as $rid) {
            $room_blocked = $blocked[$rid] ?? [];
            $is_free = true;
            foreach ($room_blocked as [$bs, $be]) {
                if ($bs < $end_min && $be > $start_min) {
                    $is_free = false;
                    break;
                }
            }
            if ($is_free) { $free_exists = true; break; }
        }

        if ($free_exists) {
            $valid_durations[] = $dur . 'h';
        } else {
            // No room free for this duration — stop extending
            break;
        }
    }

    if (!empty($valid_durations)) {
        // Format label: "9:00 AM"
        $h = $start_hour % 12 ?: 12;
        $ap = $start_hour < 12 ? 'AM' : 'PM';
        $available_slots[] = [
            'start'     => sprintf('%02d:00', $start_hour),
            'label'     => "{$h}:00 {$ap}",
            'durations' => $valid_durations,
        ];
    }
}

slots_respond(200, [
    'slots'   => $available_slots,
    'campus'  => $campus,
    'date'    => $res_date,
]);
