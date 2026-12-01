<?php
// ── Inventory & Requests ───────────────────────────────────────────────────
// Campus list for the equipment browser tabs
$campuses_result = mysqli_query($conn, "SELECT campus_id, campus_name FROM tbl_campuses ORDER BY campus_id ASC");
$campuses_list   = [];
while ($row = mysqli_fetch_assoc($campuses_result)) $campuses_list[] = $row;

// Category list scoped to the selected campus tab (JS switches which are shown; PHP loads all)
$category_result  = mysqli_query($conn, "SELECT DISTINCT i.category, i.campus_id FROM tbl_inventory i WHERE i.is_archived = 0 AND i.category != 'Sports' ORDER BY i.campus_id ASC, i.category ASC");
$inventory_result = mysqli_query($conn, "SELECT i.*, c.campus_name FROM tbl_inventory i LEFT JOIN tbl_campuses c ON c.campus_id = i.campus_id WHERE i.is_archived = 0 AND i.category != 'Sports' ORDER BY i.item_name ASC");
$uid_safe = mysqli_real_escape_string($conn, $_SESSION['faculty_id']);

require_once __DIR__ . '/faculty-stats.php';

$requests_raw = mysqli_query($conn, "SELECT * FROM tbl_requests WHERE faculty_id='$uid_safe' ORDER BY request_date DESC");
$requests_js = [];
while ($row = mysqli_fetch_assoc($requests_raw)) $requests_js[] = $row;

$faculty_request_stats = faculty_dashboard_request_stats($requests_js);
$stat_total    = $faculty_request_stats['total'];
$stat_waiting  = $faculty_request_stats['waiting'];
$stat_approved = $faculty_request_stats['approved'];
$stat_on_loan  = $faculty_request_stats['on_loan'];
$stat_declined = $faculty_request_stats['declined'];
$stat_overdue  = $faculty_request_stats['overdue'];

// ── Stats ──────────────────────────────────────────────────────────────────
$overdue_block_enabled = BookingSchedule::overdueBlock();
$has_overdue_block = $stat_overdue > 0 && $overdue_block_enabled;

// The "Borrowing Blocked" notice shows as a toast once per login session —
// not on every page load/refresh. It reappears after logout+login, or once
// the PHP session itself has expired (e.g. from being away too long).
$show_overdue_toast = $has_overdue_block && empty($_SESSION['overdue_toast_shown']);
// Notification Preferences: a faculty who turned off Overdue notices (or everything)
// gets no pop-up. The arbitration toggle separately controls whether borrowing is blocked.
require_once __DIR__ . '/../../notifications/core/preferences.php';
if ($show_overdue_toast && !notif_family_enabled($conn, 'faculty', (string)$_SESSION['faculty_id'], 'overdue')) {
    $show_overdue_toast = false;
}
if ($has_overdue_block) {
    $_SESSION['overdue_toast_shown'] = true;
} else {
    // No longer blocked (e.g. the item was returned) — clear the flag so
    // the toast shows fresh again if they end up blocked in the future.
    unset($_SESSION['overdue_toast_shown']);
}
// ── Requests JSON for JS ───────────────────────────────────────────────────
$requests_json = json_encode($requests_js, JSON_HEX_TAG | JSON_HEX_APOS | JSON_HEX_QUOT | JSON_HEX_AMP);
