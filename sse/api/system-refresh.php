<?php
declare(strict_types=1);

require_once __DIR__ . '/../../config/security-headers.php';
require_once __DIR__ . '/../../config/session.php';

header('Content-Type: application/json');
header('Cache-Control: no-store');
session_write_close();

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'GET') {
    http_response_code(405);
    echo json_encode(['status' => 'error', 'error' => 'Method not allowed.']);
    exit;
}

require_once __DIR__ . '/../../config/db.php';
require_once __DIR__ . '/../../shared/core/arbitration-config.php';

try {
    $token = ArbitrationConfig::refreshToken(getDB());
    echo json_encode(['status' => 'success', 'token' => $token]);
} catch (Throwable $e) {
    error_log('[system-refresh] ' . $e->getMessage());
    http_response_code(500);
    echo json_encode(['status' => 'error', 'error' => 'Could not check for system updates.']);
}
