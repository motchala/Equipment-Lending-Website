<?php
error_reporting(E_ALL);
ini_set('display_errors', 1);

echo "Step 1: PHP works<br>";

$env_path = __DIR__ . '/config/.env';
$env_path2 = __DIR__ . '/.env';
echo "config/.env exists: " . (file_exists($env_path) ? 'YES' : 'NO') . "<br>";
echo "root .env exists: " . (file_exists($env_path2) ? 'YES' : 'NO') . "<br>";

echo "Step 2: Trying DB...<br>";
$conn = @new mysqli('sql210.infinityfree.com', 'if0_43587001', 'vP5MfZBVu2MZgY', 'if0_43587001_pupsync');
if ($conn->connect_error) {
    echo "DB Error: " . $conn->connect_error . "<br>";
} else {
    echo "DB connected OK!<br>";
}
