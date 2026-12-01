<?php
error_reporting(E_ALL);
ini_set('display_errors', 1);

echo "Step 1: PHP works<br>";

require_once __DIR__ . '/config/env.php';
load_env();

echo "DB_HOST: " . ($_ENV['DB_HOST'] ?? 'NOT SET') . "<br>";
echo "DB_USER: " . ($_ENV['DB_USER'] ?? 'NOT SET') . "<br>";
echo "DB_NAME: " . ($_ENV['DB_NAME'] ?? 'NOT SET') . "<br>";

echo "Trying DB...<br>";
require_once __DIR__ . '/config/db.php';
$conn = getDB();
echo "DB OK!<br>";

echo "Trying session...<br>";
require_once __DIR__ . '/config/session.php';
echo "Session OK!<br>";

echo "All good!<br>";
