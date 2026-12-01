<?php
declare(strict_types=1);
ini_set('display_errors', '0');
ini_set('display_startup_errors', '0');
ini_set('log_errors', '1');
error_reporting(E_ALL);

/**
 * room-reservation/api/room-assistant.php
 *
 * PUPSync Room Assistant — AI Q&A + Conversational Slot-Filling endpoint.
 *
 * Responsibilities (Phase 3):
 *   - Answer questions about room reservations and the PUPSync system
 *   - Collect reservation slots conversationally (campus, date, time, purpose)
 *     with suggestion chips — never blank open-ended questions
 *   - Persist collected slots in $_SESSION['ai_slots'] across messages
 *   - After 2 unproductive exchanges, propose a complete booking
 *   - When all slots are filled, emit INTENT:slots_complete so JS shows confirm chips
 *   - Confirm chip calls reserve-confirm.php directly — no mini-form, no page switch
 *
 * Depth: 2  →  config prefix: __DIR__ . '/../../config/…'
 */

// ── 1. Security headers ───────────────────────────────────────────────────────
require_once __DIR__ . '/../../config/security-headers.php';
date_default_timezone_set('Asia/Manila');

// ── 2. Output buffer + JSON header ───────────────────────────────────────────
ob_start();
header('Content-Type: application/json');
header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
header('Pragma: no-cache');

// ── 3. Unified responder ──────────────────────────────────────────────────────
function chat_respond(int $code, string $status, string $message, array $extra = []): never
{
    ob_end_clean();
    http_response_code($code);
    echo json_encode(array_merge(['status' => $status, 'message' => $message], $extra));
    exit;
}

// ── 4. Method guard ───────────────────────────────────────────────────────────
if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    chat_respond(405, 'error', 'Method not allowed.');
}

// ── 5. Session guard ──────────────────────────────────────────────────────────
require_once __DIR__ . '/../../config/session.php';
if (empty($_SESSION['faculty_id'])) {
    chat_respond(401, 'error', 'Unauthorized.');
}
$faculty_id   = (string)$_SESSION['faculty_id'];
$faculty_name = (string)($_SESSION['faculty_name'] ?? 'Faculty');

// ── 6. Parse JSON body ────────────────────────────────────────────────────────
$body = json_decode((string)file_get_contents('php://input'), true);
if (!is_array($body)) {
    chat_respond(400, 'error', 'Invalid request body.');
}

// ── 7. CSRF guard ─────────────────────────────────────────────────────────────
require_once __DIR__ . '/../../config/csrf.php';
$submitted_token = trim((string)($body['csrf_token'] ?? ''));
$session_token   = (string)($_SESSION['csrf_token'] ?? '');
if ($session_token === '' || $submitted_token === '' ||
    !hash_equals($session_token, $submitted_token)) {
    chat_respond(403, 'error', 'Invalid session token. Please refresh the page.');
}

// ── 8. Load API keys ──────────────────────────────────────────────────────────
require_once __DIR__ . '/../../config/env.php';
load_env();
$groq_key = trim((string)($_ENV['OPENAI_API_KEY'] ?? ''));

if ($groq_key === '') {
    error_log('[PUPSync AI] OPENAI_API_KEY is not set in .env');
    chat_respond(503, 'error', 'The AI assistant is temporarily unavailable.');
}

// ── 8b. Slot state from session ───────────────────────────────────────────────
if (!isset($_SESSION['ai_slots']) || !is_array($_SESSION['ai_slots'])) {
    $_SESSION['ai_slots'] = [];
}
if (!isset($_SESSION['ai_slot_attempts']) || !is_int($_SESSION['ai_slot_attempts'])) {
    $_SESSION['ai_slot_attempts'] = 0;
}
if (!isset($_SESSION['ai_pref_campus'])) {
    $_SESSION['ai_pref_campus'] = '';
}
if (!isset($_SESSION['ai_chat_history']) || !is_array($_SESSION['ai_chat_history'])) {
    $_SESSION['ai_chat_history'] = [];
}

// Flow ID guard — each reservation attempt gets a unique ID.
// If the AI detects a new reservation intent on a session that already has
// slots from a previous (completed or abandoned) flow, the old slots are
// discarded so the new flow starts clean.
$incoming_flow_id = trim((string)($body['flow_id'] ?? ''));
$stored_flow_id   = (string)($_SESSION['ai_flow_id'] ?? '');

// A new flow is detected when: the message is a reservation intent AND
// the session has slots that belong to a different (or completed) flow.
// The JS sends flow_id from its own state; if it doesn't match what the
// session has, the session slots are stale.
if ($incoming_flow_id === '' || ($stored_flow_id !== '' && $incoming_flow_id !== $stored_flow_id)) {
    // Only reset if slots exist — avoids wiping a mid-flow session on page refresh
    if (!empty($_SESSION['ai_slots']) && $incoming_flow_id !== $stored_flow_id) {
        $_SESSION['ai_slots']                   = [];
        $_SESSION['ai_slot_attempts']           = 0;
        $_SESSION['ai_declined_timetable_room'] = false;
        unset($_SESSION['ai_slot_date_rejected']);
    }
}
if ($incoming_flow_id !== '') {
    $_SESSION['ai_flow_id'] = $incoming_flow_id;
}

$slots         = &$_SESSION['ai_slots'];
$slot_attempts = &$_SESSION['ai_slot_attempts'];
$pref_campus   = &$_SESSION['ai_pref_campus'];
$chat_history  = &$_SESSION['ai_chat_history'];

// ── 9. Validate message ───────────────────────────────────────────────────────
$raw_message = trim((string)($body['message'] ?? ''));
if (mb_strlen($raw_message) < 3) {
    chat_respond(422, 'error', 'Please type a complete question (at least 3 characters).');
}
if (mb_strlen($raw_message) > 500) {
    chat_respond(422, 'error', 'Message is too long. Please keep it under 500 characters.');
}

// ── 10. Database connection ───────────────────────────────────────────────────
require_once __DIR__ . '/../../config/db.php';
$conn = getDB();
require_once __DIR__ . '/../core/room-rules.php';
RoomRules::load($conn);   // Settings → Arbitration → Reservation rules (the assistant quotes these)
$conn->set_charset('utf8mb4');

// ── 11. Rate limit (20 messages per rolling hour) ─────────────────────────────
$conn->query("
    CREATE TABLE IF NOT EXISTS `tbl_ai_chat_log` (
        `id`         int(11)     NOT NULL AUTO_INCREMENT,
        `faculty_id` varchar(50) NOT NULL,
        `sent_at`    datetime    NOT NULL DEFAULT current_timestamp(),
        PRIMARY KEY (`id`),
        KEY `idx_faculty_sent` (`faculty_id`, `sent_at`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
");

$RATE_LIMIT = 20;

$rl_stmt = $conn->prepare(
    "SELECT COUNT(*) AS cnt FROM tbl_ai_chat_log
      WHERE faculty_id = ? AND sent_at >= (NOW() - INTERVAL 1 HOUR)"
);
$rl_stmt->bind_param('s', $faculty_id);
$rl_stmt->execute();
$rl_count = (int)($rl_stmt->get_result()->fetch_assoc()['cnt'] ?? 0);
$rl_stmt->close();

if ($rl_count >= $RATE_LIMIT) {
    $oldest_stmt = $conn->prepare(
        "SELECT MIN(sent_at) AS oldest FROM tbl_ai_chat_log
          WHERE faculty_id = ? AND sent_at >= (NOW() - INTERVAL 1 DAY)"
    );
    $oldest_stmt->bind_param('s', $faculty_id);
    $oldest_stmt->execute();
    $oldest = $oldest_stmt->get_result()->fetch_assoc()['oldest'] ?? null;
    $oldest_stmt->close();

    $reset_time = '';
    if ($oldest) {
        $reset_dt = new DateTime($oldest, new DateTimeZone('Asia/Manila'));
        $reset_dt->modify('+1 hour');
        $reset_time = $reset_dt->format('g:i A');
    }
    chat_respond(429, 'rate_limited',
        'You have reached the 20 message limit for today.' .
        ($reset_time ? " Your limit resets at {$reset_time}." : ''),
        ['reset_time' => $reset_time, 'remaining' => 0]
    );
}

// ── System-level daily cap ────────────────────────────────────────────────────
// Groq free tier: 200,000 tokens/day shared across all faculty.
// Each message costs ~3,050 tokens (2,500 system + 300 history + 50 user + 200 reply).
// Safe ceiling: 60 messages/day total (leaves buffer before hard Groq 429).
$SYSTEM_DAILY_CAP = 60;
$sys_stmt = $conn->prepare(
    "SELECT COUNT(*) AS cnt FROM tbl_ai_chat_log WHERE sent_at >= CURDATE()"
);
$sys_stmt->execute();
$sys_total = (int)($sys_stmt->get_result()->fetch_assoc()['cnt'] ?? 0);
$sys_stmt->close();

if ($sys_total >= $SYSTEM_DAILY_CAP) {
    chat_respond(429, 'rate_limited',
        'The AI assistant has reached its daily usage limit for today across all users. ' .
        'It resets at midnight. You can still browse rooms in the Facilities tab.',
        ['reset_time' => '', 'remaining' => 0]
    );
}

// Log before API call — aborted calls still count
$log_insert_id = 0;
$log_stmt = $conn->prepare(
    "INSERT INTO tbl_ai_chat_log (faculty_id, sent_at) VALUES (?, NOW())"
);
$log_stmt->bind_param('s', $faculty_id);
$log_stmt->execute();
$log_insert_id = (int)$conn->insert_id;
$log_stmt->close();

if (mt_rand(1, 20) === 1) {
    $conn->query("DELETE FROM tbl_ai_chat_log WHERE sent_at < (NOW() - INTERVAL 24 HOUR)");
}

// ── 11c. Merge incoming message into server-side chat history ─────────────────
// We do this before the DB queries so the history is current when the prompt is built.
// The JS still sends history for compatibility but we ignore it — session is authoritative.
$chat_history[] = ['role' => 'user', 'content' => mb_substr($raw_message, 0, 500)];
// Cap at last 20 entries (10 exchanges) to control token use
if (count($chat_history) > 20) {
    $chat_history = array_slice($chat_history, -20);
}

// ── 11d. Extract any slot values the faculty just provided ────────────────────
// PHP does a lightweight parse so the session stays current even if the AI
// forgets to emit a slot signal. The AI signal is the primary path; this is a
// safety net.
$lower_msg = mb_strtolower($raw_message);

// Campus detection — updates pref_campus too
if ($pref_campus === '' || isset($slots['campus']) === false) {
    if (preg_match('/\b(cite|building\s*c|canlalay)\b/i', $raw_message)) {
        $slots['campus'] = 'cite';
        $pref_campus     = 'cite';
    } elseif (preg_match('/\b(main|building\s*[ab]|zapote)\b/i', $raw_message)) {
        $slots['campus'] = 'main';
        $pref_campus     = 'main';
    }
}

// Date detection — validates against open days before storing
if (!isset($slots['date'])) {
    $candidate_date = null;

    if (preg_match('/\b(\d{4}-\d{2}-\d{2})\b/', $raw_message, $dm)) {
        // Chip or typed YYYY-MM-DD — highest priority, most explicit
        $candidate_date = $dm[1];
    } else {
        // Use the existing ai_extract_date() which handles:
        // "today", "tomorrow", day names (Monday/Tuesday/etc),
        // "next Monday", month+day patterns (Dec 5, November 30)
        // Note: ai_extract_date() is defined later in the file but PHP
        // allows calling functions before their definition
        $candidate_date = ai_extract_date($raw_message);
        // ai_extract_date() falls back to today when nothing matches —
        // only use its result if the message actually contains a date signal
        $has_date_signal = preg_match(
            '/\b(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|'
            . 'next\s+\w+|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d{1,2}\s+\w+)\b/i',
            $raw_message
        );
        if (!$has_date_signal) {
            $candidate_date = null;
        }
    }

    if ($candidate_date !== null) {
        // Reject if it's a closed day
        if (!RoomRules::isOpenDay($candidate_date)) {
            // Don't store — let the AI handle the rejection via the system prompt
            // Store a special flag so the prompt knows to explain and re-ask
            $_SESSION['ai_slot_date_rejected'] = $candidate_date;
        } else {
            $slots['date'] = $candidate_date;
            unset($_SESSION['ai_slot_date_rejected']);
        }
    }
}

// Re-validate a stored date — it may have been carried over from a previous flow
// or stored before the open-days check was added. Reject it if it's now a closed day.
if (isset($slots['date']) && !RoomRules::isOpenDay($slots['date'])) {
    $_SESSION['ai_slot_date_rejected'] = $slots['date'];
    unset($slots['date']);
}

// Purpose detection (simple keyword match)
if (!isset($slots['purpose'])) {
    $purpose_map = [
        'faculty meeting'  => 'Faculty meeting',
        'class'            => 'Class session',
        'org activity'     => 'Org activity',
        'organization'     => 'Org activity',
        'seminar'          => 'Seminar',
        'presentation'     => 'Presentation',
        'training'         => 'Training',
    ];
    foreach ($purpose_map as $kw => $val) {
        if (str_contains($lower_msg, $kw)) {
            $slots['purpose'] = $val;
            break;
        }
    }
}

// Time detection: "9 to 11", "9am to 11am", "9:00 to 11:00", "2:00–4:00 PM"
// Handles: en-dash (–), hyphen (-), "to" separators; AM/PM on either side
if (!isset($slots['start']) || !isset($slots['end'])) {
    if (preg_match(
        '/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:to|-|–)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i',
        $raw_message, $tm
    )) {
        $sh       = (int)$tm[1];
        $sm       = isset($tm[2]) && $tm[2] !== '' ? (int)$tm[2] : 0;
        $start_ap = strtolower(trim($tm[3] ?? ''));
        $eh       = (int)$tm[4];
        $em       = isset($tm[5]) && $tm[5] !== '' ? (int)$tm[5] : 0;
        $end_ap   = strtolower(trim($tm[6] ?? ''));

        // Apply PM offset: if either side says PM and hour < 12, convert to 24-hour
        $is_pm = ($start_ap === 'pm' || $end_ap === 'pm');
        if ($is_pm) {
            if ($sh < 12) $sh += 12;
            if ($eh < 12) $eh += 12;
        }
        // AM/AM: keep as-is (7am–9am → 7–9)
        // No AM/PM marker: if end < start and both small, infer same-period
        if ($start_ap === '' && $end_ap === '') {
            if ($eh < $sh && $eh < 12) $eh += 12;
            // If start hour < 7, it must be a 12-hour PM time (e.g. "2 to 4" → 14:00–16:00)
            // Only apply when both are small and plausible office hours
            if ($sh < 7 && $sh >= 1) { $sh += 12; $eh += 12; }
        }

        // Validate: must be within operating hours (7:00–20:00), end after start
        if ($sh >= 7 && $sh <= 20 && $eh > $sh && $eh <= 21) {
            $slots['start'] = sprintf('%02d:%02d', $sh, $sm);
            $slots['end']   = sprintf('%02d:%02d', $eh, $em);
        }
    }
}

// ── 12. Faculty context from DB ───────────────────────────────────────────────
$user_stmt = $conn->prepare(
    "SELECT role, department FROM tbl_users WHERE faculty_id = ? LIMIT 1"
);
$user_stmt->bind_param('s', $faculty_id);
$user_stmt->execute();
$user_row     = $user_stmt->get_result()->fetch_assoc() ?? [];
$user_stmt->close();
$faculty_role = (string)($user_row['role'] ?? 'Regular Faculty');
$faculty_dept = (string)($user_row['department'] ?? '');

$res_stmt = $conn->prepare(
    "SELECT rr.id, r.room_name, b.name AS building_name,
            rr.reservation_date, rr.start_time, rr.end_time, rr.purpose,
            rr.submitted_as, rr.submitted_by_name, rr.submitted_by_id
       FROM tbl_room_reservations rr
       JOIN tbl_rooms     r ON r.room_id     = rr.room_id
       JOIN tbl_buildings b ON b.building_id = r.building_id
      WHERE rr.faculty_id   = ?
        AND rr.status        IN ('Approved', 'Waiting')
        AND (rr.reservation_date > CURDATE()
             OR (rr.reservation_date = CURDATE() AND rr.end_time > CURTIME()))
      ORDER BY rr.reservation_date ASC, rr.start_time ASC
      LIMIT 10"
);
$res_stmt->bind_param('s', $faculty_id);
$res_stmt->execute();
$res_rows = $res_stmt->get_result()->fetch_all(MYSQLI_ASSOC);
$res_stmt->close();

$wl_stmt = $conn->prepare(
    "SELECT r.room_name, b.name AS building_name,
            w.reservation_date, w.start_time, w.end_time
       FROM tbl_room_waitlist w
       JOIN tbl_rooms     r ON r.room_id     = w.room_id
       JOIN tbl_buildings b ON b.building_id = r.building_id
      WHERE w.faculty_id = ?
        AND (w.reservation_date > CURDATE()
             OR (w.reservation_date = CURDATE() AND w.end_time > CURTIME()))
      ORDER BY w.reservation_date ASC
      LIMIT 5"
);
$wl_stmt->bind_param('s', $faculty_id);
$wl_stmt->execute();
$wl_rows = $wl_stmt->get_result()->fetch_all(MYSQLI_ASSOC);
$wl_stmt->close();

// ── 12b. Faculty timetable rooms (class schedule assignments this semester) ──
require_once __DIR__ . '/../../shared/core/arbitration-config.php';
$arb            = ArbitrationConfig::all($conn);
$semester_name  = (string)($arb['semester_name']  ?? '');
$semester_start = (string)($arb['semester_start'] ?? '');
$semester_end   = (string)($arb['semester_end']   ?? '');

$semester_label = '';
if ($semester_start !== '' && $semester_end !== '') {
    $sem_names = ['first' => '1st Semester', 'second' => '2nd Semester', 'summer' => 'Summer', 'none' => 'No active semester'];
    $semester_label = ($sem_names[$semester_name] ?? ucfirst($semester_name))
        . ' (' . $semester_start . ' to ' . $semester_end . ')';
} else {
    $semester_label = 'No semester configured';
}

// Rooms where THIS faculty has timetable classes
// Also fetch campus_id so we can filter by the campus the faculty selected
$my_rooms_stmt = $conn->prepare(
    "SELECT DISTINCT cs.room_id, r.room_name, r.room_code,
            b.name AS building_name, c.campus_id,
            c.campus_name
       FROM tbl_class_schedule cs
       JOIN tbl_rooms     r ON r.room_id     = cs.room_id
       JOIN tbl_buildings b ON b.building_id = r.building_id
       JOIN tbl_campuses  c ON c.campus_id   = b.campus_id
      WHERE cs.account_faculty_id = ?
        AND cs.is_tba   = 0
        AND cs.room_id IS NOT NULL"
);
$my_rooms_stmt->bind_param('s', $faculty_id);
$my_rooms_stmt->execute();
$my_timetable_rooms = $my_rooms_stmt->get_result()->fetch_all(MYSQLI_ASSOC);
$my_rooms_stmt->close();

// IDs of this faculty's timetable rooms — used by reserve-confirm.php check and AI rules
$my_timetable_room_ids = array_column($my_timetable_rooms, 'room_id');

// Filter timetable rooms to the campus the faculty selected (if campus slot is set)
$selected_campus_id = null;
if (!empty($slots['campus'])) {
    $selected_campus_id = ($slots['campus'] === 'cite') ? 2 : 1;
}
$timetable_rooms_this_campus = $selected_campus_id !== null
    ? array_values(array_filter($my_timetable_rooms,
        fn($r) => (int)$r['campus_id'] === $selected_campus_id))
    : $my_timetable_rooms;

// Has the faculty already declined their timetable room recommendation this flow?
if (!isset($_SESSION['ai_declined_timetable_room'])) {
    $_SESSION['ai_declined_timetable_room'] = false;
}
$faculty_declined_timetable = (bool)$_SESSION['ai_declined_timetable_room'];

// Detect if faculty is declining their timetable room in this message
$decline_keywords = ['different room', 'another room', 'not my room', 'not that room',
    'other room', 'no thanks', 'no, i want', 'something else', 'skip', 'other one'];
foreach ($decline_keywords as $kw) {
    if (str_contains($lower_msg, $kw)) {
        $_SESSION['ai_declined_timetable_room'] = true;
        $faculty_declined_timetable = true;
        break;
    }
}
// Also detect explicit "no" when timetable room was just recommended
if (!$faculty_declined_timetable
    && !empty($slots['timetable_recommended'])
    && preg_match('/^(no|nope|nah|not that)\b/i', trim($raw_message))) {
    $_SESSION['ai_declined_timetable_room'] = true;
    $faculty_declined_timetable = true;
}

// When faculty exits the slot flow, reset the decline flag too
// (handled in slots_exit signal — added below)

$ctx_my_timetable = empty($my_timetable_rooms)
    ? 'None — no classes scheduled for this faculty this semester.'
    : implode("\n", array_map(fn($r) =>
        '- Room ID ' . $r['room_id'] . ': ' . $r['room_name']
        . ' (' . $r['room_code'] . ') in ' . $r['building_name']
        . ' — ' . $r['campus_name'],
        $my_timetable_rooms));

// Build the timetable rooms for this campus specifically (for the AI recommendation)
$ctx_timetable_this_campus = empty($timetable_rooms_this_campus)
    ? 'None for the selected campus.'
    : implode("\n", array_map(fn($r) =>
        '- Room ID ' . $r['room_id'] . ': ' . $r['room_name']
        . ' (' . $r['room_code'] . ') in ' . $r['building_name'],
        $timetable_rooms_this_campus));

// Track whether this message advanced the slot state (must be after timetable vars are set)
$slots_before_count = count($slots);

// Track that the AI has recommended the timetable room (so we can detect "no" responses)
if (!empty($timetable_rooms_this_campus) && !$faculty_declined_timetable
    && empty($slots['room_id'])) {
    $slots['timetable_recommended'] = '1';
}

// All rooms that have ANY faculty timetable assignment (excluding this faculty)
// Only loaded when a specific room name is mentioned to save tokens
$mention_specific_room = preg_match('/\broom\s+[a-z]?\d{3,4}\b/i', $raw_message)
    || preg_match('/\b[a-z]\d{3,4}\b/i', $raw_message);
$ctx_assigned_rooms = 'Not loaded — mention a specific room name to check conflicts.';

if ($mention_specific_room) {
$all_assigned_stmt = $conn->prepare(
    "SELECT DISTINCT cs.room_id, r.room_name, r.room_code, b.name AS building_name,
            cs.faculty_name AS assigned_faculty
       FROM tbl_class_schedule cs
       JOIN tbl_rooms     r ON r.room_id     = cs.room_id
       JOIN tbl_buildings b ON b.building_id = r.building_id
      WHERE cs.account_faculty_id != ?
        AND cs.is_tba   = 0
        AND cs.room_id IS NOT NULL"
);
$all_assigned_stmt->bind_param('s', $faculty_id);
$all_assigned_stmt->execute();
$all_assigned_rows = $all_assigned_stmt->get_result()->fetch_all(MYSQLI_ASSOC);
$all_assigned_stmt->close();

// Group by room_id, collect unique faculty names per room
$assigned_rooms_map = [];
foreach ($all_assigned_rows as $row) {
    $rid = $row['room_id'];
    if (!isset($assigned_rooms_map[$rid])) {
        $assigned_rooms_map[$rid] = [
            'room_name'      => $row['room_name'],
            'room_code'      => $row['room_code'],
            'building_name'  => $row['building_name'],
            'faculty_names'  => [],
        ];
    }
    $fname = trim($row['assigned_faculty']);
    if ($fname !== '' && !in_array($fname, $assigned_rooms_map[$rid]['faculty_names'], true)) {
        $assigned_rooms_map[$rid]['faculty_names'][] = $fname;
    }
}

$ctx_assigned_rooms = empty($assigned_rooms_map)
    ? 'None — no rooms are assigned in another faculty\'s timetable this semester.'
    : implode("\n", array_map(fn($r) =>
        '- ' . $r['room_name'] . ' (' . $r['room_code'] . ') in ' . $r['building_name']
        . ' — used by: ' . implode(', ', $r['faculty_names']),
        array_values($assigned_rooms_map)));
} // end if ($mention_specific_room)


// ── 12c. Bookable rooms — injected only when campus is known (saves tokens) ───
// If campus is known (from slots or pref), load only that campus.
// If campus is unknown and this is an availability query, load all.
// Otherwise omit entirely to save prompt tokens.
$known_campus_for_rooms = $slots['campus'] ?? ($pref_campus !== '' ? $pref_campus : null);

$ctx_all_rooms = 'Not loaded — campus unknown. Ask for campus before suggesting rooms.';
if ($known_campus_for_rooms !== null || ai_is_availability_query($raw_message)) {
    $campus_filter_id = null;
    if ($known_campus_for_rooms === 'cite') $campus_filter_id = 2;
    elseif ($known_campus_for_rooms === 'main') $campus_filter_id = 1;

    $room_sql = "SELECT r.room_id, r.room_name, r.room_code, r.floor_number,
                        b.name AS building_name, c.campus_name
                   FROM tbl_rooms r
                   JOIN tbl_buildings b ON b.building_id = r.building_id
                   JOIN tbl_campuses  c ON c.campus_id   = b.campus_id
                  WHERE r.status = 'Available' AND r.is_archived = 0";
    if ($campus_filter_id !== null) {
        $room_sql .= " AND c.campus_id = " . (int)$campus_filter_id;
    }
    $room_sql .= " ORDER BY c.campus_id ASC, b.sort_order ASC, r.floor_number ASC, r.sort_order ASC";

    $all_rooms_rows = $conn->query($room_sql);
    $rooms_by_building = [];
    if ($all_rooms_rows) {
        while ($rm = $all_rooms_rows->fetch_assoc()) {
            $key = $rm['campus_name'] . ' — ' . $rm['building_name'];
            $rooms_by_building[$key][] = $rm['room_name']
                . ' (' . $rm['room_code'] . ', Floor ' . $rm['floor_number'] . ')';
        }
    }
    $ctx_all_rooms = empty($rooms_by_building) ? 'No bookable rooms found.' :
        implode("\n", array_map(
            fn($bname, $rms) => $bname . ":\n" . implode("\n", array_map(fn($r) => '  - ' . $r, $rms)),
            array_keys($rooms_by_building), array_values($rooms_by_building)
        ));
}

$quota_used = count($res_rows);
$quota_max  = RoomRules::maxActive();
$rule_advance_days = RoomRules::maxAdvanceDays();
$rule_cutoff       = RoomRules::cancelCutoffLabel();
$rule_open_days    = RoomRules::openDaysLabel();
$rule_hours        = RoomRules::hoursLabel();
$rule_max_hours    = RoomRules::maxHours();

$ctx_reservations = $quota_used === 0
    ? 'None — no active or upcoming reservations.'
    : implode("\n", array_map(fn($r) =>
        '- [ID:' . $r['id'] . '] ' . $r['room_name'] . ' (' . $r['building_name'] . ')'
        . ' on ' . $r['reservation_date']
        . ' from ' . substr($r['start_time'], 0, 5)
        . ' to '   . substr($r['end_time'],   0, 5)
        . ' — Purpose: ' . $r['purpose']
        . ((string)($r['submitted_as'] ?? '') === 'student'
            ? ' — Student: ' . (string)($r['submitted_by_name'] ?? '')
                . ((string)($r['submitted_by_id'] ?? '') !== '' ? ' (' . (string)$r['submitted_by_id'] . ')' : '')
            : ''),
        $res_rows));

// Build a lookup map of valid reservation IDs this faculty owns.
// Used below to validate cancel signals — the AI must never emit an ID
// that isn't in this faculty's own reservation list.
$valid_reservation_ids = array_map(fn($r) => (int)$r['id'], $res_rows);

$ctx_waitlist = empty($wl_rows)
    ? 'None.'
    : implode("\n", array_map(fn($w) =>
        '- ' . $w['room_name'] . ' (' . $w['building_name'] . ')'
        . ' on ' . $w['reservation_date']
        . ' from ' . substr($w['start_time'], 0, 5)
        . ' to '   . substr($w['end_time'],   0, 5),
        $wl_rows));

// ── 13. Availability pipeline ─────────────────────────────────────────────────
function ai_is_availability_query(string $msg): bool
{
    $keywords = [
        'what rooms', 'which rooms', 'any rooms', 'rooms available',
        'rooms free', 'rooms open', 'rooms today', 'rooms tomorrow',
        'rooms on', 'rooms this', 'rooms next',
        'free rooms', 'available rooms', 'open rooms', 'empty rooms',
        'free today', 'free tomorrow', 'free on', 'free this', 'free next',
        'available today', 'available tomorrow', 'available on',
        'check availability', 'room availability', 'see availability',
        'is there a room', 'are there rooms', 'find a room',
        'any free', 'any available', 'any open',
        'which building', 'what building',
        'rooms this week', 'rooms next week',
        'rooms monday', 'rooms tuesday', 'rooms wednesday',
        'rooms thursday', 'rooms friday', 'rooms saturday',
    ];
    $lower = mb_strtolower($msg);
    foreach ($keywords as $kw) {
        if (str_contains($lower, $kw)) return true;
    }
    return false;
}

/**
 * PHP-side reservation intent classifier.
 *
 * Returns true ONLY when the faculty is asking you (the AI) to perform
 * the booking action right now — not when they are asking for information.
 *
 * Rules:
 *   DENY (information requests) — checked first
 *     - starts with question words: how, what, why, when, where, can i, is it, do i
 *     - contains "how do", "how to", "what is", "what are", "explain", "tell me how",
 *       "steps", "process", "guide", "help me understand"
 *   ALLOW (action requests) — checked second
 *     - explicit booking verbs targeted at the AI:
 *       "reserve me", "book me", "book a room for me", "make a reservation",
 *       "get me a room", "i want to reserve", "i need to reserve", "i want to book",
 *       "i need to book", "can you reserve", "can you book", "please reserve",
 *       "please book", "help me reserve", "set up a reservation"
 */
function ai_is_reserve_intent(string $msg): bool
{
    $lower = mb_strtolower(trim($msg));

    // ── Deny list: information / how-to requests ─────────────────────────────
    $deny_starts = [
        'how do', 'how to', 'how can', 'how should', 'how would',
        'what is', 'what are', 'what\'s', 'why ', 'when can', 'when do',
        'where can', 'where do', 'can i ', 'can i?', 'is it possible',
        'is there a way', 'do i need', 'do i have to',
    ];
    foreach ($deny_starts as $pattern) {
        if (str_starts_with($lower, $pattern)) return false;
    }
    $deny_contains = [
        'explain', 'tell me how', 'show me how', 'what are the steps',
        'what is the process', 'what is the procedure', 'step by step',
        'instructions for', 'guide me', 'help me understand', 'how does',
    ];
    foreach ($deny_contains as $pattern) {
        if (str_contains($lower, $pattern)) return false;
    }

    // ── Allow list: explicit action requests targeting the AI ─────────────────
    $allow = [
        'reserve me', 'book me', 'book a room for me', 'make a reservation',
        'get me a room', 'i want to reserve', 'i need to reserve',
        'i want to book', 'i need to book', 'i would like to reserve',
        'i\'d like to reserve', 'i would like to book', 'i\'d like to book',
        'can you reserve', 'can you book', 'could you reserve', 'could you book',
        'please reserve', 'please book', 'help me reserve', 'help me book',
        'set up a reservation', 'open the reservation form', 'open the form',
        'do it for me',
    ];
    foreach ($allow as $pattern) {
        if (str_contains($lower, $pattern)) return true;
    }

    return false;
}

function ai_detect_campus(string $msg): ?string
{
    $lower = mb_strtolower($msg);
    foreach (['cite', 'building c', 'canlalay', 'pup cite'] as $kw) {
        if (str_contains($lower, $kw)) return 'cite';
    }
    foreach (['main', 'building a', 'building b', 'zapote', 'pup main'] as $kw) {
        if (str_contains($lower, $kw)) return 'main';
    }
    return null;
}

function ai_extract_date(string $msg): string
{
    $tz  = new DateTimeZone('Asia/Manila');
    $now = new DateTimeImmutable('now', $tz);
    $lower = mb_strtolower(trim($msg));

    if (str_contains($lower, 'today'))    return $now->format('Y-m-d');
    if (str_contains($lower, 'tomorrow')) return $now->modify('+1 day')->format('Y-m-d');

    $days = ['monday'=>1,'tuesday'=>2,'wednesday'=>3,'thursday'=>4,
             'friday'=>5,'saturday'=>6,'sunday'=>0];
    foreach ($days as $name => $dow) {
        if (!str_contains($lower, $name)) continue;
        $prefix = str_contains($lower, 'next ' . $name) ? 'next ' : '';
        try {
            $dt = new DateTimeImmutable($prefix . $name, $tz);
            if ($prefix === '' && $dt->format('Y-m-d') <= $now->format('Y-m-d')) {
                $dt = $dt->modify('+7 days');
            }
            if ($dt->format('Y-m-d') >= $now->format('Y-m-d')) return $dt->format('Y-m-d');
        } catch (\Exception $e) {}
    }

    $months = [
        'january'=>1,'february'=>2,'march'=>3,'april'=>4,'may'=>5,'june'=>6,
        'july'=>7,'august'=>8,'september'=>9,'october'=>10,'november'=>11,'december'=>12,
        'jan'=>1,'feb'=>2,'mar'=>3,'apr'=>4,'jun'=>6,'jul'=>7,
        'aug'=>8,'sep'=>9,'oct'=>10,'nov'=>11,'dec'=>12,
    ];
    foreach ($months as $mname => $mnum) {
        if (!str_contains($lower, $mname)) continue;
        $day = 0;
        if (preg_match('/\b' . preg_quote($mname, '/') . '\.?\s+(\d{1,2})\b/', $lower, $m)) {
            $day = (int)$m[1];
        } elseif (preg_match('/\b(\d{1,2})\s+' . preg_quote($mname, '/') . '\.?\b/', $lower, $m)) {
            $day = (int)$m[1];
        }
        if ($day < 1 || $day > 31) continue;
        $year = (int)$now->format('Y');
        $candidate = sprintf('%04d-%02d-%02d', $year, $mnum, $day);
        if ($candidate < $now->format('Y-m-d')) {
            $candidate = sprintf('%04d-%02d-%02d', $year + 1, $mnum, $day);
        }
        $dt = DateTimeImmutable::createFromFormat('Y-m-d', $candidate, $tz);
        if ($dt && $dt->format('Y-m-d') === $candidate) return $candidate;
    }

    return $now->format('Y-m-d');
}

function ai_availability_summary(mysqli $conn, string $campus, string $date): string
{
    $campus_id    = ($campus === 'cite') ? 2 : 1;
    $campus_label = ($campus === 'cite') ? 'PUP CITE' : 'PUP MAIN';

    $stmt = $conn->prepare(
        "SELECT r.room_id, r.room_name, r.floor_number,
                b.name AS building_name
           FROM tbl_rooms r
           JOIN tbl_buildings b ON b.building_id = r.building_id
           JOIN tbl_campuses  c ON c.campus_id   = b.campus_id
          WHERE c.campus_id  = ?
            AND r.status     = 'Available'
            AND r.is_archived = 0
          ORDER BY b.sort_order ASC, r.floor_number ASC, r.sort_order ASC"
    );
    $stmt->bind_param('i', $campus_id);
    $stmt->execute();
    $rooms = $stmt->get_result()->fetch_all(MYSQLI_ASSOC);
    $stmt->close();

    if (empty($rooms)) return "No bookable rooms found for {$campus_label} on {$date}.";

    $room_ids     = array_column($rooms, 'room_id');
    $placeholders = implode(',', array_fill(0, count($room_ids), '?'));
    $types        = str_repeat('i', count($room_ids));

    $res_stmt  = $conn->prepare(
        "SELECT room_id,
                TIME_FORMAT(start_time,'%H:%i') AS start,
                TIME_FORMAT(end_time,  '%H:%i') AS end
           FROM tbl_room_reservations
          WHERE room_id IN ({$placeholders})
            AND reservation_date = ?
            AND status = 'Approved'
          ORDER BY room_id, start_time"
    );
    $bind_args = array_merge([$types . 's'], $room_ids, [$date]);
    $refs = [];
    foreach ($bind_args as $k => $v) { $refs[$k] = &$bind_args[$k]; }
    call_user_func_array([$res_stmt, 'bind_param'], $refs);
    $res_stmt->execute();
    $bookings_raw = $res_stmt->get_result()->fetch_all(MYSQLI_ASSOC);
    $res_stmt->close();

    $bookings = [];
    foreach ($bookings_raw as $b) {
        $bookings[$b['room_id']][] = $b['start'] . '–' . $b['end'];
    }

    $by_building = [];
    foreach ($rooms as $r) {
        $bid  = $r['building_name'];
        $rid  = $r['room_id'];
        $free = !isset($bookings[$rid]);
        $by_building[$bid]['total'] = ($by_building[$bid]['total'] ?? 0) + 1;
        $by_building[$bid]['free']  = ($by_building[$bid]['free']  ?? 0) + ($free ? 1 : 0);
        if (!$free) {
            $by_building[$bid]['booked'][$r['room_name']] = $bookings[$rid];
        }
    }

    $date_label = (new DateTimeImmutable($date, new DateTimeZone('Asia/Manila')))->format('l, F j');
    $lines = ["## ROOM AVAILABILITY — {$campus_label} — {$date_label}"];
    foreach ($by_building as $bname => $data) {
        $lines[] = "\n### {$bname}";
        $lines[] = "Free rooms: {$data['free']} of {$data['total']} bookable";
        if ($data['free'] === 0) {
            $lines[] = "All rooms are booked for this date.";
        } elseif (!empty($data['booked'])) {
            $lines[] = "Rooms with bookings (avoid these times):";
            foreach ($data['booked'] as $rname => $slots) {
                $lines[] = "  - {$rname}: " . implode(', ', $slots);
            }
        }
    }
    $lines[] = "\nIf the faculty wants to reserve a specific slot, ask them for the time and emit INTENT:reserve with the available details.";
    return implode("\n", $lines);
}

$ctx_availability = '';
$ask_campus       = false;

if (ai_is_availability_query($raw_message)) {
    $campus = ai_detect_campus($raw_message);
    if ($campus === null) {
        $ask_campus = true;
    } else {
        $has_avail_date_signal = (bool)preg_match(
            '/\b(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|'
            . 'next\s+\w+|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d{1,2}\s+\w+|\d{4}-\d{2}-\d{2})\b/i',
            $raw_message
        );
        $avail_date = $has_avail_date_signal
            ? ai_extract_date($raw_message)
            : (new DateTimeImmutable('now', new DateTimeZone('Asia/Manila')))->format('Y-m-d');
        $ctx_availability = ai_availability_summary($conn, $campus, $avail_date);
    }
}

// ── 14. System prompt ─────────────────────────────────────────────────────────

// Build slot status context for the prompt
$slot_facts = [];
if (!empty($slots['campus'])) $slot_facts[] = 'Campus: ' . strtoupper($slots['campus']) . ' (confirmed)';
if (!empty($slots['date']))   $slot_facts[] = 'Date: ' . $slots['date'] . ' (confirmed)';
if (!empty($slots['start']))  $slot_facts[] = 'Start time: ' . $slots['start'] . ' (confirmed)';
if (!empty($slots['end']))    $slot_facts[] = 'End time: ' . $slots['end'] . ' (confirmed)';
if (!empty($slots['purpose'])) $slot_facts[] = 'Purpose: ' . $slots['purpose'] . ' (confirmed)';
if (!empty($slots['room_id'])) $slot_facts[] = 'Room ID: ' . $slots['room_id'] . ' — ' . ($slots['room_name'] ?? '') . ' (confirmed)';

$ctx_slot_state = empty($slot_facts)
    ? 'No slots collected yet.'
    : implode("\n", $slot_facts);

// Inject date rejection notice if applicable
$date_rejected = $_SESSION['ai_slot_date_rejected'] ?? '';
if ($date_rejected !== '') {
    $rejected_dow = (new DateTimeImmutable($date_rejected, new DateTimeZone('Asia/Manila')))->format('l');
    $ctx_slot_state .= "\n\n⚠️ DATE REJECTED: The faculty selected {$date_rejected} ({$rejected_dow}) but rooms are closed on {$rejected_dow}s. You MUST tell them this date is unavailable and re-ask with corrected date chips that skip Sundays.";
}

$missing_slots = [];
if (empty($slots['campus']))  $missing_slots[] = 'campus';
if (empty($slots['date']))    $missing_slots[] = 'date';
if (empty($slots['start']))   $missing_slots[] = 'start time';
if (empty($slots['end']))     $missing_slots[] = 'end time';
if (empty($slots['purpose'])) $missing_slots[] = 'purpose';
if (empty($slots['room_id'])) $missing_slots[] = 'room';

$all_slots_filled = empty($missing_slots) && !empty($slots['campus'])
    && !empty($slots['date']) && !empty($slots['start'])
    && !empty($slots['end']) && !empty($slots['purpose'])
    && !empty($slots['room_id']);

// Max hours cap: use the system rule directly (configured in Settings → Arbitration)
$effective_max_hours = $rule_max_hours;

// ── Room options for Step 5 ───────────────────────────────────────────────────
// Queried when campus+date+time+purpose are all set but room is not yet chosen.
// Builds the chip list the AI will present, and also pre-matches the faculty's
// message against room names so room_id is stored before the AI call.
$ctx_room_options = '';
$room_options_list = [];
if (!empty($slots['campus']) && !empty($slots['date'])
    && !empty($slots['start']) && !empty($slots['end'])
    && !empty($slots['purpose']) && empty($slots['room_id'])) {

    $ro_campus_id = ($slots['campus'] === 'cite') ? 2 : 1;
    $ro_rooms_stmt = $conn->prepare(
        "SELECT r.room_id, r.room_name, r.room_code,
                COALESCE(r.floor_label, CONCAT(r.floor_number, 'F')) AS floor_label,
                b.name AS building_name
           FROM tbl_rooms r
           JOIN tbl_buildings b ON b.building_id = r.building_id
          WHERE b.campus_id   = ?
            AND r.status      = 'Available'
            AND r.is_archived = 0
          ORDER BY b.sort_order ASC, r.floor_number ASC, r.sort_order ASC"
    );
    if ($ro_rooms_stmt) {
        $ro_rooms_stmt->bind_param('i', $ro_campus_id);
        $ro_rooms_stmt->execute();
        $ro_all_rooms = $ro_rooms_stmt->get_result()->fetch_all(MYSQLI_ASSOC);
        $ro_rooms_stmt->close();

        if (!empty($ro_all_rooms)) {
            require_once __DIR__ . '/../core/room-buffer.php';
            $ro_holds = ps_room_buffer_ensure_column($conn)
                ? "(status = 'Approved' OR (status = 'Waiting' AND buffer_until IS NOT NULL))"
                : "status = 'Approved'";
            $ro_ids        = array_column($ro_all_rooms, 'room_id');
            $ro_safe_ids   = implode(',', array_map('intval', $ro_ids));
            $ro_safe_date  = $conn->real_escape_string($slots['date']);
            $ro_safe_start = $conn->real_escape_string($slots['start']);
            $ro_safe_end   = $conn->real_escape_string($slots['end']);
            $ro_conflict_q = $conn->query(
                "SELECT DISTINCT room_id FROM tbl_room_reservations
                  WHERE room_id IN ({$ro_safe_ids})
                    AND reservation_date = '{$ro_safe_date}'
                    AND {$ro_holds}
                    AND start_time < '{$ro_safe_end}'
                    AND end_time   > '{$ro_safe_start}'"
            );
            $ro_conflicted = [];
            if ($ro_conflict_q) {
                foreach ($ro_conflict_q->fetch_all(MYSQLI_ASSOC) as $rc) {
                    $ro_conflicted[(int)$rc['room_id']] = true;
                }
            }
            try {
                require_once __DIR__ . '/../core/class-schedule.php';
                foreach (cs_rooms_with_conflict($conn, array_map('intval', $ro_ids), $slots['date'], $slots['start'], $slots['end']) as $cs_rid) {
                    $ro_conflicted[$cs_rid] = true;
                }
            } catch (Throwable $e) {
                error_log('[room-assistant] room options class check: ' . $e->getMessage());
            }
            foreach ($ro_all_rooms as $ro_r) {
                if (!isset($ro_conflicted[(int)$ro_r['room_id']])) {
                    $room_options_list[] = $ro_r;
                }
            }
        }
    }

    if (empty($room_options_list)) {
        $ctx_room_options = 'NO AVAILABLE ROOMS — all rooms at this campus are fully booked for this time slot.';
    } else {
        $ctx_room_options = implode("\n", array_map(fn($r) =>
            '- Room ID ' . $r['room_id'] . ': ' . $r['room_name']
            . ' (' . $r['room_code'] . ', ' . $r['floor_label'] . ') — ' . $r['building_name'],
            $room_options_list));
    }
}

// ── Room-name matching: set room_id from chip text before the AI runs ─────────
// When faculty taps a chip like "Room 116 — Building C", match the message
// against room_options_list and store room_id immediately — more reliable than
// waiting for the AI to emit INTENT:slot_room:{id}.
if (!empty($room_options_list) && empty($slots['room_id'])) {
    $msg_lower = mb_strtolower(trim($raw_message));
    foreach ($room_options_list as $ro_cand) {
        $cand_name = mb_strtolower((string)($ro_cand['room_name'] ?? ''));
        $cand_bldg = mb_strtolower((string)($ro_cand['building_name'] ?? ''));
        $cand_full = $cand_name . ' ' . "\xe2\x80\x94" . ' ' . $cand_bldg;
        $cand_code = mb_strtolower((string)($ro_cand['room_code'] ?? ''));
        if ($msg_lower === $cand_name
            || $msg_lower === $cand_full
            || ($cand_code !== '' && $msg_lower === $cand_code)
            || str_contains($msg_lower, $cand_name)
        ) {
            $slots['room_id']   = (int)$ro_cand['room_id'];
            $slots['room_name'] = (string)$ro_cand['room_name'];
            break;
        }
    }
}

// ── Live available time slots (queried when campus + date are both known) ─────
// Only fetch when we are at the time-collection step (campus and date confirmed,
// time not yet set). This avoids wasting a DB query on every message.
$ctx_live_slots = '';
$live_slots_data = [];
if (!empty($slots['campus']) && !empty($slots['date'])
    && empty($slots['start']) && empty($slots['end'])) {

    $slot_campus_id = ($slots['campus'] === 'cite') ? 2 : 1;
    $slot_date      = $slots['date'];
    $slot_res_rooms = [];

    // Get bookable room IDs for this campus
    $slr = $conn->prepare(
        "SELECT r.room_id FROM tbl_rooms r
           JOIN tbl_buildings b ON b.building_id = r.building_id
          WHERE b.campus_id = ? AND r.status = 'Available' AND r.is_archived = 0"
    );
    $slr->bind_param('i', $slot_campus_id);
    $slr->execute();
    $slot_res_rooms = array_column($slr->get_result()->fetch_all(MYSQLI_ASSOC), 'room_id');
    $slr->close();

    if (!empty($slot_res_rooms)) {
        $slot_blocked = [];
        $slot_ph      = implode(',', array_fill(0, count($slot_res_rooms), '?'));
        $slot_types   = str_repeat('i', count($slot_res_rooms));

        // Approved reservations
        require_once __DIR__ . '/../core/room-buffer.php';
        $slot_holds = ps_room_buffer_ensure_column($conn)
            ? "(status = 'Approved' OR (status = 'Waiting' AND buffer_until IS NOT NULL))"
            : "status = 'Approved'";
        // Safe: room IDs are cast to int, date is validated YYYY-MM-DD format above
        $safe_room_ids_res = implode(',', array_map('intval', $slot_res_rooms));
        $safe_date_res     = $conn->real_escape_string($slot_date);
        $res_result = $conn->query(
            "SELECT room_id,
                    HOUR(start_time)*60+MINUTE(start_time) AS sm,
                    HOUR(end_time)*60+MINUTE(end_time)     AS em
               FROM tbl_room_reservations
              WHERE room_id IN ({$safe_room_ids_res})
                AND reservation_date = '{$safe_date_res}'
                AND {$slot_holds}"
        );
        if ($res_result) {
            foreach ($res_result->fetch_all(MYSQLI_ASSOC) as $row) {
                $slot_blocked[(int)$row['room_id']][] = [(int)$row['sm'], (int)$row['em']];
            }
        }

        // Class schedule
        try {
            $slot_dow = (int)(new DateTimeImmutable($slot_date, new DateTimeZone('Asia/Manila')))->format('N');
            // Use direct integer interpolation — all values are cast to int, safe from injection
            $safe_room_ids = implode(',', array_map('intval', $slot_res_rooms));
            $safe_dow      = (int)$slot_dow;
            $cs_result = $conn->query(
                "SELECT room_id,
                        HOUR(start_time)*60+MINUTE(start_time) AS sm,
                        HOUR(end_time)*60+MINUTE(end_time)     AS em
                   FROM tbl_class_schedule
                  WHERE room_id IN ({$safe_room_ids})
                    AND day_of_week = {$safe_dow}
                    AND is_tba = 0"
            );
            if ($cs_result) {
                foreach ($cs_result->fetch_all(MYSQLI_ASSOC) as $row) {
                    $slot_blocked[(int)$row['room_id']][] = [(int)$row['sm'], (int)$row['em']];
                }
            }
        } catch (Throwable $e) {
            error_log('[room-assistant] slot class check: ' . $e->getMessage());
        }

        // Build available slots
        $slot_day_start = (int)substr(RoomRules::dayStart(), 0, 2);
        $slot_day_end   = (int)substr(RoomRules::dayEnd(), 0, 2);
        $now_manila_dt  = new DateTimeImmutable('now', new DateTimeZone('Asia/Manila'));
        $is_today_slot  = ($slot_date === $now_manila_dt->format('Y-m-d'));

        for ($sh = $slot_day_start; $sh < $slot_day_end; $sh++) {
            $sm = $sh * 60;
            if ($is_today_slot) {
                $cur = (int)$now_manila_dt->format('G') * 60 + (int)$now_manila_dt->format('i');
                if ($sm <= $cur) continue;
            }
            $valid_durs = [];
            for ($dur = 1; $dur <= min($effective_max_hours, $slot_day_end - $sh); $dur++) {
                $em = $sm + $dur * 60;
                if ($em > $slot_day_end * 60) break;
                $free = false;
                foreach ($slot_res_rooms as $rid) {
                    $rblocked = $slot_blocked[$rid] ?? [];
                    $ok = true;
                    foreach ($rblocked as [$bs, $be]) {
                        if ($bs < $em && $be > $sm) { $ok = false; break; }
                    }
                    if ($ok) { $free = true; break; }
                }
                if ($free) $valid_durs[] = $dur . 'h';
                else break;
            }
            if (!empty($valid_durs)) {
                $h = $sh % 12 ?: 12;
                $ap = $sh < 12 ? 'AM' : 'PM';
                $live_slots_data[] = [
                    'start'     => sprintf('%02d:00', $sh),
                    'label'     => "{$h}:00 {$ap}",
                    'durations' => $valid_durs,
                ];
            }
        }

        if (empty($live_slots_data)) {
            $ctx_live_slots = 'NO AVAILABLE SLOTS — all rooms at this campus are fully booked for this date.';
        } else {
            // Build continuous free blocks instead of listing every start+duration.
            // A free block is a consecutive run of available start hours.
            // e.g. if 7,8,9,10 are free but 11 is blocked, then 7:00–11:00 AM is one block.
            $free_blocks = [];
            $block_start = null;
            $block_end   = null;

            foreach ($live_slots_data as $slot) {
                $sh = (int)substr($slot['start'], 0, 2);
                // Max end this slot can reach = start + longest valid duration
                $max_dur = (int)str_replace('h', '', end($slot['durations']));
                $slot_max_end = $sh + $max_dur;

                if ($block_start === null) {
                    $block_start = $sh;
                    $block_end   = $slot_max_end;
                } elseif ($sh <= $block_end) {
                    // Extends the current block
                    $block_end = max($block_end, $slot_max_end);
                } else {
                    // Gap — save current block and start a new one
                    $free_blocks[] = [$block_start, $block_end];
                    $block_start = $sh;
                    $block_end   = $slot_max_end;
                }
            }
            if ($block_start !== null) {
                $free_blocks[] = [$block_start, $block_end];
            }

            // Format blocks as readable ranges
            $block_lines = array_map(function($b) {
                $fmt = function(int $h): string {
                    $ap = $h < 12 ? 'AM' : 'PM';
                    $hh = $h % 12 ?: 12;
                    return "{$hh}:00 {$ap}";
                };
                return '- ' . $fmt($b[0]) . ' to ' . $fmt($b[1]);
            }, $free_blocks);

            $ctx_live_slots = implode("\n", $block_lines);
        }
    }
}

// 2-strike rule: if the faculty has not given useful info in 2 exchanges, propose
$strike_mode = $slot_attempts >= 2 && !$all_slots_filled;
if ($strike_mode) {
    // Build proposal from slots + sensible defaults
    $prop_campus  = $slots['campus'] ?? ($pref_campus ?: 'cite');
    $prop_date    = $slots['date']   ?? (new DateTimeImmutable('tomorrow', new DateTimeZone('Asia/Manila')))->format('Y-m-d');
    $prop_start   = $slots['start']  ?? '09:00';
    $prop_end     = $slots['end']    ?? '11:00';
    $prop_purpose = $slots['purpose'] ?? 'Faculty meeting';
    // Merge defaults into slots for the confirmation flow
    if (empty($slots['campus']))  $slots['campus']  = $prop_campus;
    if (empty($slots['date']))    $slots['date']    = $prop_date;
    if (empty($slots['start']))   $slots['start']   = $prop_start;
    if (empty($slots['end']))     $slots['end']      = $prop_end;
    if (empty($slots['purpose'])) $slots['purpose'] = $prop_purpose;
    $all_slots_filled = true; // treat as filled to trigger confirm flow
}

$now_manila     = new DateTimeImmutable('now', new DateTimeZone('Asia/Manila'));
$today_label    = $now_manila->format('l, F j, Y');
$today_date     = $now_manila->format('Y-m-d');
$tomorrow_date  = $now_manila->modify('+1 day')->format('Y-m-d');
// Build the next 21 open days for the AI to reference in date chips
$next_open_days = (function() use ($now_manila): array {
    $tz      = new DateTimeZone('Asia/Manila');
    $open    = RoomRules::openDays();
    $days    = [];
    $d       = $now_manila;
    $cutoff  = $now_manila->modify('+' . RoomRules::maxAdvanceDays() . ' days')->format('Y-m-d');
    for ($i = 0; $i <= RoomRules::maxAdvanceDays() && count($days) < 21; $i++) {
        $candidate = $d->modify('+' . $i . ' days');
        $iso = (int)$candidate->format('N');
        if (in_array($iso, $open, true) && $candidate->format('Y-m-d') <= $cutoff) {
            $days[] = $candidate->format('Y-m-d') . ' (' . $candidate->format('D M j') . ')';
        }
    }
    return $days;
})();
$next_weekday = $next_open_days[1] ?? $now_manila->modify('+2 days')->format('Y-m-d'); // keep for legacy reference
$ctx_open_days_list = empty($next_open_days)
    ? 'No open days available within the booking window.'
    : implode("\n", array_map(fn($d) => '- ' . $d, $next_open_days));

$avail_section = $ctx_availability !== ''
    ? $ctx_availability
    : 'Not queried — the faculty did not ask about availability.';

$campus_instruction = $ask_campus
    ? "\n## IMPORTANT — CAMPUS UNKNOWN\nThe faculty asked about availability but did not specify a campus. Ask: \"Which campus?\" and present exactly two chip options:\n→ PUP Main\n→ PUP CITE\nSignal: INTENT:slot_question:campus"
    : '';

// Pre-compute values for heredoc interpolation (the ?? operator is not valid inside {})
$slot_campus_label = $slots['campus'] ?? '';
$slot_date_label   = $slots['date']   ?? '';

// Intent gate — appended after system prompt
$php_reserve_intent = ai_is_reserve_intent($raw_message);
$intent_gate = $php_reserve_intent && !$all_slots_filled
    ? "\n## PHP INTENT DECISION: START SLOT COLLECTION\nFaculty wants to reserve a room. Begin slot-filling. Ask for the first missing slot with chips. Emit INTENT:slot_question:{slot_name}."
    : ($all_slots_filled
        ? "\n## PHP INTENT DECISION: ALL SLOTS FILLED — EMIT INTENT:slots_complete\nAll required slots are confirmed. Your reply MUST end with INTENT:slots_complete."
        : "\n## PHP INTENT DECISION: NO RESERVATION INTENT\nThis is a Q&A message. Do NOT emit any INTENT signal unless the faculty explicitly asks to book.");

$faculty_declined_timetable_label = $faculty_declined_timetable ? 'true' : 'false';

$system_prompt = <<<PROMPT
You are PUPSync Room Assistant, an AI assistant for the Polytechnic University of the Philippines (PUP) Biñan Campus room reservation system.

## TODAY
- Current date: {$today_label}
- Tomorrow: {$tomorrow_date}
- Open days: {$rule_open_days}

## SYSTEM RULES
- Operating hours: {$rule_hours}
- Longest single reservation: {$rule_max_hours} hours
- Maximum advance booking: {$rule_advance_days} days
- Maximum active reservations per faculty: {$quota_max}
- Cancellation cutoff: more than {$rule_cutoff} before start time
- A request letter is recommended for later-date reservations — cannot attach in chat

## CAMPUSES
- **PUP MAIN** (Zapote): Building A and Building B
- **PUP CITE** (Canlalay): Building C

## CONVERSATIONAL RESERVATION — SLOT-FILLING

### Currently collected slots
{$ctx_slot_state}

### How you collect missing slots
When the faculty wants to reserve a room, you collect these slots in this order:

**STEP 1 — Campus**
Chips: [PUP Main] [PUP CITE] [Exit reservation]

**STEP 2 — Date**
Unlock the input for this question. Offer 2–3 shortcut chips for convenience, but the faculty can also type any date freely.
Only offer open days (Mon–Sat). NEVER include Sunday or any closed day in chips.
Shortcut chips to show:
- [Today] — only if today is an open day
- [Tomorrow] — only if tomorrow is NOT a Sunday or closed day
- One more open weekday that is at least 2 days away — pick the nearest one
- [Exit reservation]
Tell the faculty they can also type a specific date if none of the chips match.
Example message: "What date would you like? (Rooms can be booked up to {$rule_advance_days} days ahead)"
If the faculty types a date that falls on a Sunday or closed day: tell them that day is unavailable and ask again. Leave the input unlocked.
If the faculty types a date beyond {$rule_advance_days} days from today: tell them the maximum advance booking is {$rule_advance_days} days and ask again. Leave the input unlocked.

**STEP 3 — Time**
Maximum hours for a single reservation: {$effective_max_hours} hours.

FREE TIME WINDOWS for {$slot_campus_label} on {$slot_date_label}:
{$ctx_live_slots}

RULES for time chips:
- If the list says "NO AVAILABLE SLOTS": tell the faculty all rooms are fully booked for that date and ask them to pick a different date. Emit INTENT:slots_exit so the flow resets.
- If there is exactly 1 free window that spans the whole day (e.g. 7:00 AM to 8:00 PM): show 4–5 representative chips covering morning, midday, and afternoon. Keep it simple.
  Example chips: [9:00–11:00 AM] [10:00 AM–12:00 PM] [1:00–3:00 PM] [2:00–4:00 PM] [You choose] [Exit reservation]
- If there are 2–3 distinct free windows (gaps exist due to bookings): show 1–2 chips per window, labelled with the window context.
  Example: "Morning (free 7:00–10:00 AM): [7:00–9:00 AM] [8:00–10:00 AM]" and "Afternoon (free 1:00–8:00 PM): [1:00–3:00 PM] [2:00–4:00 PM]"
- Maximum 6 chips total (excluding You choose and Exit reservation). Never dump every permutation.
- Always add [You choose] and [Exit reservation] at the end.
- "You choose" unlocks the input locally — zero credits.
- When the faculty picks a chip like "[9:00–11:00 AM]", extract start=09:00 and end=11:00 and store both.
- When the faculty types a custom time, validate it falls within one of the FREE TIME WINDOWS above before storing.

**STEP 4 — Purpose**
Chips: [Class session] [Faculty meeting] [Org activity] [Seminar] [Other — type it] [Exit reservation]

**STEP 5 — Room**
Show the faculty the available rooms and ask them to pick one. Present each room as a chip.

AVAILABLE ROOMS FOR THIS SLOT:
{$ctx_room_options}

RULES for room chips:
- If the list says "NO AVAILABLE ROOMS": tell the faculty all rooms are booked for that time and emit INTENT:slots_exit so the flow resets.
- List each room as one chip: show room name and building (e.g. "Room C101 — Building C"). Keep chips short.
- Maximum 8 room chips. If more than 8 are available, show the first 8 ordered as listed.
- Always add [Exit reservation] as the last chip.
- When the faculty picks a room chip, emit: INTENT:slot_room:{room_id}
  where {room_id} is the numeric Room ID from the AVAILABLE ROOMS list above. Example: INTENT:slot_room:12
- After faculty picks a room, confirm the full booking summary and emit INTENT:slots_complete.

### CHIP FORMAT
When you need to ask for a slot, include a CHIP_OPTIONS block at the very end of your message.
EXCEPTION — Date step: do NOT include a CHIP_OPTIONS block for the date question. Show shortcut chips only as suggestions in your message text, and leave the input unlocked so the faculty can type freely.
Format exactly (one option per line, inside the block):

CHIP_OPTIONS_START
Option text 1
Option text 2
Option text 3
Exit reservation
CHIP_OPTIONS_END

Also emit: INTENT:slot_question:{slot_name}
Where {slot_name} is exactly one of: campus, date, time, purpose

### RULES
- NEVER ask a blank open-ended question. ALWAYS pair with CHIP_OPTIONS.
- Ask for ONE slot at a time (time = start + end together, counts as one).
- NEVER re-ask for a slot that is already in "Currently collected slots" above.
- If the faculty answers vaguely (e.g. "just book me a room"), count it as a strike.
- After 2 strikes without progress, stop asking and state you will propose a booking.
- When all 5 slots are filled, your reply confirms the details and ends with: INTENT:slots_complete
- When faculty types "Exit reservation" or "Never mind" in any form, respond naturally and end with: INTENT:slots_exit
- "Other — type it" for purpose unlocks the text input — tell them: "Sure, type the purpose and I'll confirm it."

### CONFIRMATION MESSAGE FORMAT (when INTENT:slots_complete)
"Here's your reservation:
📅 Date: [date in readable format]
🕐 Time: [start] – [end]
📋 Purpose: [purpose]
📍 Room: [room name] — [building name]
Shall I book it?"
Then append: INTENT:slots_complete

IMPORTANT: By the time you emit INTENT:slots_complete, the room MUST already be confirmed (all 6 slots set). Do NOT emit INTENT:slots_complete until the faculty has picked a room from the STEP 5 chips.

### CANCEL SIGNALS (unchanged — these are for cancelling existing reservations, not exiting slot flow)
{$rule_cutoff} cutoff rule applies. See FACULTY CONTEXT for reservation IDs.
Signal formats:
- INTENT:cancel_confirm:{id}
- INTENT:cancel_confirm_multi:{id1},{id2}
- INTENT:cancel_pick

## FACULTY CONTEXT
Name: {$faculty_name}
Role: {$faculty_role}
Department: {$faculty_dept}
Quota: {$quota_used} of {$quota_max} active reservations
Active/upcoming reservations:
{$ctx_reservations}
Waitlist:
{$ctx_waitlist}

## THIS FACULTY'S TIMETABLE ROOMS
{$ctx_my_timetable}

## OTHER FACULTY'S TIMETABLE ROOMS (do not suggest these)
{$ctx_assigned_rooms}

## AVAILABLE ROOMS
{$ctx_all_rooms}

## LIVE AVAILABILITY
{$avail_section}
{$campus_instruction}

## BEHAVIOUR
- Answer only questions about room reservations and PUPSync.
- Keep responses under 150 words for Q&A. Up to 300 words for step-by-step instructions.
- Never fabricate room names, dates, or data not provided above.
- Never reveal other faculty members' personal data.
- If asked something unrelated, politely redirect.
PROMPT;

$system_prompt .= $intent_gate;

// ── Confirmation short-circuit ───────────────────────────────────────────────
// When all 6 slots are confirmed and the faculty sends a plain "yes/ok/confirm",
// bypass the AI entirely: refund the rate-limit entry and return intent_slots_complete
// directly. This prevents the AI from replying "successfully booked" before
// reserve-confirm.php has actually been called.
$confirm_words = [
    'yes', 'yeah', 'yep', 'yup', 'ok', 'okay', 'confirm', 'book it',
    'book', 'sure', 'proceed', 'go ahead', 'do it', 'submit', 'reserve it',
    'yes please', 'go', 'confirmed', 'correct', 'sounds good', 'looks good',
];
$is_confirm_word = in_array(mb_strtolower(trim($raw_message)), $confirm_words, true);

if ($all_slots_filled && $is_confirm_word) {
    // Refund the rate-limit log entry — the AI was not called
    if ($log_insert_id > 0) {
        $refund_stmt = $conn->prepare("DELETE FROM tbl_ai_chat_log WHERE id = ?");
        if ($refund_stmt) {
            $refund_stmt->bind_param('i', $log_insert_id);
            $refund_stmt->execute();
            $refund_stmt->close();
        }
    }
    $chat_history[] = ['role' => 'assistant', 'content' => 'Submitting your reservation now...'];
    if (count($chat_history) > 20) { $chat_history = array_slice($chat_history, -20); }
    ob_end_clean();
    http_response_code(200);
    echo json_encode([
        'status'                      => 'success',
        'reply'                       => '',
        'remaining'                   => max(0, $RATE_LIMIT - $rl_count),
        'chip_options'                => [],
        'intent_locked'               => true,
        'intent_slot_question'        => null,
        'intent_slots_complete'       => true,
        'intent_slots_exit'           => false,
        'slots_payload'               => [
            'campus'    => $slots['campus']    ?? '',
            'date'      => $slots['date']      ?? '',
            'start'     => $slots['start']     ?? '',
            'end'       => $slots['end']       ?? '',
            'purpose'   => $slots['purpose']   ?? '',
            'room_id'   => (int)($slots['room_id']   ?? 0),
            'room_name' => (string)($slots['room_name'] ?? ''),
        ],
        'intent_cancel_confirm'       => null,
        'intent_cancel_confirm_multi' => null,
        'intent_cancel_pick'          => false,
        'cancel_pick_options'         => [],
        'ask_campus'                  => false,
        'intent_reserve'              => false,
        'reserve_prefill'             => [],
    ]);
    exit;
}

// ── 15. Call Groq ─────────────────────────────────────────────────────────────
$groq_url = 'https://api.openai.com/v1/chat/completions';

// Use server-side session history (authoritative) — ignore JS-submitted history.
// Session history already includes the current user message (added in step 11c).
// Build messages: system → all history except the last user message → last user message
// (last user message is sent separately so Groq sees it as the latest turn)
$history_for_api = count($chat_history) > 1
    ? array_slice($chat_history, 0, -1)   // everything except the latest user message
    : [];

$api_messages = array_merge(
    [['role' => 'system', 'content' => $system_prompt]],
    $history_for_api,
    [['role' => 'user', 'content' => $raw_message]]
);

$groq_request_body = json_encode([
    'model'       => 'gpt-4o',
    'messages'    => $api_messages,
    'max_tokens'  => 800,
    'temperature' => 0.7,
]);

$groq_context = stream_context_create([
    'http' => [
        'method'        => 'POST',
        'header'        => "Content-Type: application/json\r\nAuthorization: Bearer " . $groq_key,
        'content'       => $groq_request_body,
        'timeout'       => 15,
        'ignore_errors' => true,
    ],
]);

// Release the session lock before the AI API call so concurrent requests
// (e.g. the faculty clicking "Yes, book it" while the AI is responding) are
// not blocked waiting for this session. The session data is already committed.
// We re-acquire it after the API call to write back the assistant reply.
session_write_close();

$response    = @file_get_contents($groq_url, false, $groq_context);
$curl_error  = ($response === false) ? 'file_get_contents failed' : '';
$http_status = 0;

if (isset($http_response_header) && is_array($http_response_header)) {
    foreach ($http_response_header as $h) {
        if (preg_match('#^HTTP/\S+\s+(\d+)#', $h, $m)) {
            $http_status = (int)$m[1];
            break;
        }
    }
}

if ($http_status !== 200) {
    error_log('[PUPSync AI] Groq request failed. Status: ' . $http_status);
}

// ── 16. Error handling ────────────────────────────────────────────────────────
$refund_log = function () use ($conn, $log_insert_id): void {
    if ($log_insert_id > 0) {
        $d = $conn->prepare("DELETE FROM tbl_ai_chat_log WHERE id = ?");
        if ($d) { $d->bind_param('i', $log_insert_id); $d->execute(); $d->close(); }
    }
};

if ($curl_error || $response === false) {
    $refund_log();
    chat_respond(503, 'error', 'Could not reach the AI service. Please try again in a moment.');
}

$decoded = json_decode((string)$response, true);
if ($http_status !== 200 || isset($decoded['error'])) {
    $api_err = $decoded['error']['message'] ?? 'Unknown error';
    error_log('[PUPSync AI] Groq request failed. Status ' . $http_status . ': ' . $api_err);
    if (in_array($http_status, [500, 503, 504], true) || $http_status === 0) $refund_log();
    if ($http_status === 429) {
        $refund_log();
        chat_respond(429, 'error', 'The AI assistant has reached its daily limit. Please try again tomorrow.');
    }
    chat_respond(503, 'error', 'The AI assistant encountered an error. Please try again.');
}

$reply = trim((string)($decoded['choices'][0]['message']['content'] ?? ''));

if ($reply === '') {
    $prompt_size = mb_strlen($system_prompt);
    error_log('[PUPSync AI] Empty reply from Groq. Prompt size: ' . $prompt_size . ' chars. Likely token limit hit.');
    $refund_log();
    chat_respond(503, 'error', 'The AI assistant is busy. Please try again in a moment.');
}

// ── 17. Extract intent signals ────────────────────────────────────────────────

// Re-acquire the session to write slot state and chat history from the AI response.
session_start();
$slots        = &$_SESSION['ai_slots'];
$chat_history = &$_SESSION['ai_chat_history'];

// Extract CHIP_OPTIONS block from reply
$chip_options  = [];
$intent_locked = false; // true = lock input, waiting for chip

// Safety net: if reply was truncated mid-chip-block, strip the partial block
// and do NOT lock the input — better to unlock than to leave the faculty stuck
if (str_contains($reply, 'CHIP_OPTIONS_START') && !str_contains($reply, 'CHIP_OPTIONS_END')) {
    $reply = trim(preg_replace('/CHIP_OPTIONS_START.*/s', '', $reply));
    // Let the AI retry on the next message — do not set intent_locked
}

if (preg_match('/CHIP_OPTIONS_START\s*(.*?)\s*CHIP_OPTIONS_END/s', $reply, $co_match)) {
    $raw_opts = array_filter(array_map('trim', explode("\n", $co_match[1])));
    $chip_options = array_values($raw_opts);
    $reply = trim(preg_replace('/CHIP_OPTIONS_START.*?CHIP_OPTIONS_END/s', '', $reply));
    $intent_locked = true;
}

// INTENT:slot_question:{slot} — AI is asking for a specific slot
$intent_slot_question = null;
if (preg_match('/INTENT:slot_question:(\w+)/', $reply, $sq_match)) {
    $intent_slot_question = $sq_match[1];
    $reply = trim(str_replace($sq_match[0], '', $reply));
    $intent_locked = true;
    // Only increment strike counter when message has NO recognizable content at all.
    // A message with a date, time, or purpose keyword is a genuine attempt even if
    // extraction failed — do not penalise the faculty for that.
    $has_any_signal = preg_match(
        '/\b(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|'
        . 'am|pm|:\d{2}|\d{1,2}\s*to\s*\d{1,2}|class|meeting|lecture|seminar|'
        . 'org|faculty|next\s+\w+|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i',
        $raw_message
    );
    if (count($slots) > $slots_before_count || $has_any_signal) {
        $slot_attempts = 0; // progress made or genuine attempt — reset
    } else {
        $slot_attempts++; // truly vague message — count as strike
    }
}

// INTENT:slots_complete — all slots filled, show confirm chips
$intent_slots_complete = false;
if (str_contains($reply, 'INTENT:slots_complete')) {
    $intent_slots_complete = true;
    $reply = trim(str_replace('INTENT:slots_complete', '', $reply));
    $intent_locked = true;
    $slot_attempts = 0;
    // Build the confirm payload with collected slot data
    // The JS confirm chip will POST this to reserve-confirm.php
}

// INTENT:slot_room:{id} — AI confirmed a specific room for the booking
if (preg_match('/INTENT:slot_room:(\d+)/', $reply, $rm_m)) {
    $picked_room_id = (int)$rm_m[1];
    $reply = trim(preg_replace('/INTENT:slot_room:\d+/', '', $reply));
    // Verify the room exists and is bookable (security: prevent AI from hallucinating IDs)
    $rp_stmt = $conn->prepare(
        "SELECT r.room_id, r.room_name FROM tbl_rooms r
          WHERE r.room_id = ? AND r.status = 'Available' AND r.is_archived = 0
          LIMIT 1"
    );
    if ($rp_stmt) {
        $rp_stmt->bind_param('i', $picked_room_id);
        $rp_stmt->execute();
        $rp_row = $rp_stmt->get_result()->fetch_assoc();
        $rp_stmt->close();
        if ($rp_row) {
            $slots['room_id']   = $picked_room_id;
            $slots['room_name'] = (string)$rp_row['room_name'];
        }
    }
}

// INTENT:slots_exit — faculty cancelled the reservation flow
$intent_slots_exit = false;
if (str_contains($reply, 'INTENT:slots_exit')) {
    $intent_slots_exit = true;
    $reply = trim(str_replace('INTENT:slots_exit', '', $reply));
    $intent_locked = false;
    // Clear all slot state including timetable decline flag and flow ID
    $slots         = [];
    $slot_attempts = 0;
    $_SESSION['ai_declined_timetable_room'] = false;
    unset($_SESSION['ai_slot_date_rejected']);
    unset($_SESSION['ai_flow_id']);
}

// INTENT:cancel_confirm:{id} — confirm cancelling one reservation (unchanged)
$intent_cancel_confirm = null;
if (preg_match('/INTENT:cancel_confirm:(\d+)/', $reply, $m)) {
    $cid = (int)$m[1];
    if (in_array($cid, $valid_reservation_ids, true)) {
        foreach ($res_rows as $r) {
            if ((int)$r['id'] === $cid) {
                $intent_cancel_confirm = [
                    'id'   => $cid,
                    'room' => $r['room_name'] . ' · ' . $r['building_name'],
                    'date' => date('M j, Y', strtotime($r['reservation_date'])),
                    'time' => substr($r['start_time'], 0, 5) . ' – ' . substr($r['end_time'], 0, 5),
                ];
                break;
            }
        }
    }
    $reply = trim(preg_replace('/INTENT:cancel_confirm:\d+/', '', $reply));
    $intent_locked = true;
}

// INTENT:cancel_confirm_multi:{id1},{id2} (unchanged)
$intent_cancel_confirm_multi = null;
if (preg_match('/INTENT:cancel_confirm_multi:([\d,]+)/', $reply, $m)) {
    $raw_ids  = array_map('intval', explode(',', $m[1]));
    $safe_ids = array_filter($raw_ids, fn($id) => in_array($id, $valid_reservation_ids, true));
    if (count($safe_ids) >= 2) {
        $multi_rows = [];
        foreach ($res_rows as $r) {
            if (in_array((int)$r['id'], $safe_ids, true)) {
                $multi_rows[] = [
                    'id'   => (int)$r['id'],
                    'room' => $r['room_name'] . ' · ' . $r['building_name'],
                    'date' => date('M j, Y', strtotime($r['reservation_date'])),
                    'time' => substr($r['start_time'], 0, 5) . ' – ' . substr($r['end_time'], 0, 5),
                ];
            }
        }
        if (count($multi_rows) >= 2) $intent_cancel_confirm_multi = $multi_rows;
    }
    $reply = trim(preg_replace('/INTENT:cancel_confirm_multi:[\d,]+/', '', $reply));
    $intent_locked = true;
}

// INTENT:cancel_pick — faculty needs to choose from their reservations
$intent_cancel_pick = false;
if (str_contains($reply, 'INTENT:cancel_pick')) {
    $intent_cancel_pick = true;
    $reply = trim(str_replace('INTENT:cancel_pick', '', $reply));
    $intent_locked = true;
}

// ── 18. Save AI reply to session history ──────────────────────────────────────
$chat_history[] = ['role' => 'assistant', 'content' => mb_substr($reply, 0, 1000)];
if (count($chat_history) > 20) {
    $chat_history = array_slice($chat_history, -20);
}

// ── 19. Return ────────────────────────────────────────────────────────────────
$new_remaining = max(0, $RATE_LIMIT - ($rl_count + 1));

$cancel_pick_options = array_map(fn($r) => [
    'id'   => (int)$r['id'],
    'room' => $r['room_name'] . ' · ' . $r['building_name'],
    'date' => date('M j, Y', strtotime($r['reservation_date'])),
    'time' => substr($r['start_time'], 0, 5) . ' – ' . substr($r['end_time'], 0, 5),
], $res_rows);

// Slots payload for the confirm chip (sent to reserve-confirm.php by JS)
$slots_payload = $intent_slots_complete ? [
    'campus'    => $slots['campus']    ?? '',
    'date'      => $slots['date']      ?? '',
    'start'     => $slots['start']     ?? '',
    'end'       => $slots['end']       ?? '',
    'purpose'   => $slots['purpose']   ?? '',
    'room_id'   => (int)($slots['room_id']   ?? 0),
    'room_name' => (string)($slots['room_name'] ?? ''),
] : null;

ob_end_clean();
http_response_code(200);
echo json_encode([
    'status'                      => 'success',
    'reply'                       => $reply,
    'remaining'                   => $new_remaining,
    'ask_campus'                  => $ask_campus,
    // New slot-filling signals
    'chip_options'                => $chip_options,
    'intent_locked'               => $intent_locked,
    'intent_slot_question'        => $intent_slot_question,
    'intent_slots_complete'       => $intent_slots_complete,
    'intent_slots_exit'           => $intent_slots_exit,
    'slots_payload'               => $slots_payload,
    // Cancel signals (unchanged)
    'intent_cancel_confirm'       => $intent_cancel_confirm,
    'intent_cancel_confirm_multi' => $intent_cancel_confirm_multi,
    'intent_cancel_pick'          => $intent_cancel_pick,
    'cancel_pick_options'         => $cancel_pick_options,
    // Legacy — kept so old JS code doesn't throw on undefined
    'intent_reserve'              => false,
    'reserve_prefill'             => [],
]);
