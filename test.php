<?php
error_reporting(E_ALL);
ini_set('display_errors', 1);

echo "DIR: " . __DIR__ . "<br>";
echo "dirname(DIR): " . dirname(__DIR__) . "<br>";

$paths = [
    __DIR__ . '/.env',
    dirname(__DIR__) . '/.env',
    '/htdocs/.env',
];

foreach ($paths as $p) {
    echo $p . " exists: " . (file_exists($p) ? 'YES' : 'NO') . "<br>";
}

echo "<br>Trying to load env.php...<br>";
require_once __DIR__ . '/config/env.php';
load_env();
echo "DB_HOST: " . ($_ENV['DB_HOST'] ?? 'NOT SET') . "<br>";
echo "DB_NAME: " . ($_ENV['DB_NAME'] ?? 'NOT SET') . "<br>";
