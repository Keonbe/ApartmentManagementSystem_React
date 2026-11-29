<?php
// GET: the data health report for the admin Dashboard (data_health.php). Read only.
header('Content-Type: application/json');
require_once __DIR__ . '/../../config.php';
require_once __DIR__ . '/../../data_health.php';

require_admin($conn);

if ($_SERVER['REQUEST_METHOD'] !== 'GET') {
    http_response_code(405);
    echo json_encode(['success' => false, 'message' => 'Method not allowed']);
    exit;
}

try {
    echo json_encode(['success' => true] + run_data_health($conn));
} catch (Throwable $e) {
    server_error_response($e, 'Failed to check the records.');
}
$conn->close();
