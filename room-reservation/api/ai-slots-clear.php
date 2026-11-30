<?php
declare(strict_types=1);
ini_set('display_errors', '0');
ini_set('log_errors', '1');

require_once __DIR__ . '/../../config/security-headers.php';
require_once __DIR__ . '/../../config/session.php';

header('Content-Type: application/json');
header('Cache-Control: no-store');

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['status' => 'error', 'message' => 'Method not allowed.']);
    exit;
}

if (empty($_SESSION['faculty_id'])) {
    http_response_code(401);
    echo json_encode(['status' => 'error', 'message' => 'Unauthorized.']);
    exit;
}

require_once __DIR__ . '/../../config/csrf.php';
$body = json_decode((string)file_get_contents('php://input'), true);
$submitted_token = trim((string)(is_array($body) ? ($body['csrf_token'] ?? '') : ''));
$session_token   = (string)($_SESSION['csrf_token'] ?? '');
if ($session_token === '' || $submitted_token === '' ||
    !hash_equals($session_token, $submitted_token)) {
    http_response_code(403);
    echo json_encode(['status' => 'error', 'message' => 'Invalid session token.']);
    exit;
}

// Clear all slot state
unset(
    $_SESSION['ai_slots'],
    $_SESSION['ai_slot_attempts'],
    $_SESSION['ai_pref_campus'],
    $_SESSION['ai_chat_history']
);

echo json_encode(['status' => 'ok']);