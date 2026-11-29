<?php
// Takes the per-person charge back out of an occupied unit's rate (renewals
// before 2026-11-28 saved it there). Only for a unit the check lists, and only
// to the rate the admin confirmed. The tenant's own rent does not change.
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
if ($e = v_amount($input['rent'] ?? null, 'Monthly rent', 0.01, 99999999.99, false)) fail(422, $e);
$rent = (float)$input['rent'];

try {
    $conn->begin_transaction();
    $stmt = $conn->prepare("SELECT floor, monthly_rent FROM rooms WHERE id = ? AND archived_at IS NULL FOR UPDATE");
    $stmt->bind_param('s', $room_id);
    $stmt->execute();
    $room = $stmt->get_result()->fetch_assoc();
    $stmt->close();
    if (!$room) {
        $conn->rollback();
        fail(404, 'Unit not found.');
    }

    $check = unit_rate_charge_candidates($conn)[$room_id] ?? null;
    if (!$check) {
        $conn->rollback();
        fail(409, "Unit $room_id's rent does not need this correction.");
    }
    if (abs($check['base'] - $rent) > 0.001) {
        $conn->rollback();
        fail(409, "The figures for Unit $room_id changed. Refresh and check the amount again.");
    }

    $floor_rate = floor_rate_for($conn, $room['floor']);
    $custom = ($floor_rate === null || abs($floor_rate - $rent) > 0.001) ? 1 : 0;
    $rent_text = money_str($rent);
    $upd = $conn->prepare("UPDATE rooms SET monthly_rent = ?, rent_is_custom = ? WHERE id = ?");
    $upd->bind_param('sis', $rent_text, $custom, $room_id);
    $upd->execute();
    $upd->close();
    $conn->commit();
} catch (Throwable $e) {
    $conn->rollback();
    server_error_response($e, 'Could not change the unit rent. Nothing was changed.');
    exit;
}

try {
    log_activity($conn, $admin_id, 'unit', 'Corrected Unit Rent',
        "Unit $room_id rent ₱" . number_format($check['rate'], 2) . " -> ₱" . number_format($rent, 2)
        . " (removed the ₱" . number_format($check['surcharge'], 2) . " extra-person charge). The tenant's rent is unchanged.");
} catch (Throwable $e) {
    error_log('[AMS] reset_unit_rate follow-up: ' . $e->getMessage());
}

echo json_encode(['success' => true, 'message' => "Unit $room_id rent is now ₱" . number_format($rent, 2) . "."]);
$conn->close();
