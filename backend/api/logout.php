<?php
header('Content-Type: application/json');
require_once __DIR__ . '/../cors.php';
header("Access-Control-Allow-Methods: POST, OPTIONS");
header("Access-Control-Allow-Headers: Content-Type, Authorization, X-User-Id, X-Admin-Id, X-Session-Token");

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(200);
    exit();
}

require_once "../config.php";

$token = get_bearer_token();
$user = get_authenticated_user($conn);
if ($user) {
    log_activity($conn, $user['id'], 'auth', 'Signed Out', ucfirst($user['role'] === 'admin' ? 'admin' : 'tenant') . " #{$user['id']} signed out");
}
if ($token) {
    $stmt = $conn->prepare("DELETE FROM sessions WHERE token = ?");
    $stored = session_token_hash($token);
    $stmt->bind_param("s", $stored);
    $stmt->execute();
    $stmt->close();
}

echo json_encode(["success" => true, "message" => "Logged out"]);
$conn->close();
?>
