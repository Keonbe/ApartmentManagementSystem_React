<?php
// Marks a unit vacant when it reads as occupied or reserved but no application,
// tenancy or hold is using it (a move-out or cancellation that did not finish).
// update_room.php refuses manual status changes, so this is the only repair.
header('Content-Type: application/json');
require_once __DIR__ . '/../cors.php';
header("Access-Control-Allow-Methods: POST, OPTIONS");
header("Access-Control-Allow-Headers: Content-Type, Authorization, X-Admin-Id, X-User-Id");

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(200);
    exit();
}

require_once __DIR__ . '/../config.php';

$admin_id = require_admin($conn);

function fail($code, $message) {
    http_response_code($code);
    echo json_encode(['success' => false, 'message' => $message]);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') fail(405, 'Method Not Allowed');

$input = read_json_input();
$room_id = is_string($input['roomId'] ?? null) ? trim($input['roomId']) : '';
if ($room_id === '') fail(422, 'Unit number is required.');

try {
    $conn->begin_transaction();
    $stmt = $conn->prepare("SELECT status, tenant_name FROM rooms WHERE id = ? AND archived_at IS NULL FOR UPDATE");
    $stmt->bind_param('s', $room_id);
    $stmt->execute();
    $room = $stmt->get_result()->fetch_assoc();
    $stmt->close();

    if (!$room) {
        $conn->rollback();
        fail(404, 'Unit not found.');
    }
    if (!in_array($room['status'], ['occupied', 'reserved'], true)) {
        $conn->rollback();
        fail(409, "Unit $room_id is already {$room['status']}.");
    }
    if ($claim = unit_claim($conn, $room_id, true)) {
        $conn->rollback();
        fail(409, "Unit $room_id cannot be released: it is held by $claim.");
    }

    // last_tenant first: assignments run left to right and tenant_name is cleared next.
    $free = $conn->prepare("UPDATE rooms SET status = 'vacant', last_tenant = COALESCE(tenant_name, last_tenant), tenant_name = NULL, lease_start = NULL, lease_end = NULL, occupants = 0 WHERE id = ?");
    $free->bind_param('s', $room_id);
    $free->execute();
    $free->close();
    $conn->commit();
} catch (Throwable $e) {
    $conn->rollback();
    server_error_response($e, 'Could not release the unit. Nothing was changed.');
    exit;
}

// The unit is vacant from here on: a failure below must not report otherwise.
try {
    log_activity($conn, $admin_id, 'unit', 'Released Unit',
        "Unit $room_id marked vacant (was {$room['status']}" . ($room['tenant_name'] ? ", showing {$room['tenant_name']}" : '') . "); nothing was using it.");
    notify_unit_waitlist($conn, $room_id);
} catch (Throwable $e) {
    error_log('[AMS] release_unit follow-up: ' . $e->getMessage());
}

echo json_encode(['success' => true, 'message' => "Unit $room_id is vacant."]);
$conn->close();
