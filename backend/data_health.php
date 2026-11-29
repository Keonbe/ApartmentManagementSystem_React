<?php
// Data health check: finds rows that contradict each other (an occupied unit with
// no tenant, a bill paid beyond its total ...) before a tenant runs into them.
// It only reads; every problem is fixed from its own admin page.
// Used by api/admin/data_health.php, cron/check_data_integrity.php and
// cron/daily_sweep.php. Needs config.php loaded first.

if (realpath($_SERVER['SCRIPT_FILENAME'] ?? '') === __FILE__) {
    http_response_code(403);
    exit('Forbidden');
}

const DATA_HEALTH_ITEM_LIMIT = 10;     // rows named per check; count has them all
const DATA_HEALTH_REFUND_DAYS = 14;    // an undecided or unpaid refund older than this

// One row per check: key, title, meaning (what to do about it), the admin page
// that handles it, and a query returning one `item` label per problem.
function data_health_definitions($conn) {
    // A tenant living in a unit. room_name holds 'A' or, on old rows, 'Room A'.
    $tenant = "ra.status IN ('active', 'pending-move-out') AND ra.archive_date IS NULL";
    $in_room = "(ra.room_name = r.id OR ra.room_name = CONCAT('Room ', r.id))";
    $name = "CONCAT(ra.first_name, ' ', ra.last_name)";
    $claiming = "('" . implode("','", ROOM_CLAIMING_APPLICATION_STATUSES) . "')";
    $open = billing_open_status_sql();
    $balance = invoice_balance_sql('i');
    $refund_days = DATA_HEALTH_REFUND_DAYS;
    // Past the checkout window the daily clean-up releases a bill; one day of
    // grace so a bill due for release today is not reported.
    $checkout_days = payment_window_days($conn) + 1;
    // The monthly charge only exists above this many people; 0 = no charge set.
    $pricing = occupant_pricing($conn);
    $charged_above = $pricing['fee'] > 0 ? (int)$pricing['included'] : PHP_INT_MAX;

    return [
        [
            'key' => 'unit_occupied_no_tenant',
            'title' => 'Occupied units with no tenant',
            'meaning' => 'The unit cannot be rented while it reads as occupied. Open it on the Units page to mark it vacant.',
            'path' => '/admin-units',
            'sql' => "SELECT CONCAT('Unit ', r.id) AS item FROM rooms r
                      WHERE r.status = 'occupied' AND r.archived_at IS NULL
                        AND NOT EXISTS (SELECT 1 FROM rent_applications ra WHERE $in_room AND $tenant)
                      ORDER BY r.id",
        ],
        [
            'key' => 'tenant_unit_not_occupied',
            'title' => 'Tenants whose unit is not marked occupied',
            'meaning' => 'The unit could be offered to someone else.',
            'path' => '/admin-tenants',
            'sql' => "SELECT CONCAT($name, ' (unit ', ra.room_name, ')') AS item FROM rent_applications ra
                      WHERE $tenant AND NOT EXISTS (SELECT 1 FROM rooms r WHERE $in_room AND r.status = 'occupied')
                      ORDER BY ra.id",
        ],
        [
            'key' => 'unit_two_tenants',
            'title' => 'Units with more than one tenant',
            'meaning' => 'Move one tenant to another unit or record their move-out.',
            'path' => '/admin-tenants',
            'sql' => "SELECT CONCAT('Unit ', r.id) AS item FROM rooms r
                      JOIN rent_applications ra ON $in_room AND $tenant
                      GROUP BY r.id HAVING COUNT(*) > 1 ORDER BY r.id",
        ],
        [
            'key' => 'unit_reserved_no_claim',
            'title' => 'Reserved units that nothing is holding',
            'meaning' => 'No open application or hold claims the unit, so it stays off the market. Open it on the Units page to mark it vacant.',
            'path' => '/admin-units',
            'sql' => "SELECT CONCAT('Unit ', r.id) AS item FROM rooms r
                      WHERE r.status = 'reserved' AND r.archived_at IS NULL
                        AND NOT EXISTS (SELECT 1 FROM rent_applications ra WHERE $in_room AND ra.status IN $claiming)
                        AND NOT EXISTS (SELECT 1 FROM unit_reservations u WHERE u.room_name = r.id
                                        AND (u.status = 'Active' OR (u.status = 'Converted' AND u.hold_expires_at >= CURDATE())))
                      ORDER BY r.id",
        ],
        [
            'key' => 'tenant_no_contract',
            'title' => 'Tenants with no current contract',
            'meaning' => 'Create or renew the contract, or record the move-out.',
            'path' => '/admin-contracts',
            'sql' => "SELECT CONCAT($name, ' (unit ', ra.room_name, ')') AS item FROM rent_applications ra
                      WHERE $tenant AND NOT EXISTS (SELECT 1 FROM lease_contracts c
                            WHERE c.rent_application_id = ra.id AND c.status IN ('draft', 'active', 'eviction-pending'))
                      ORDER BY ra.id",
        ],
        [
            // Before 2026-11-28 a renewal with a new rent saved the per-person
            // charge into the unit's rate. It reads as: more people than the rate
            // covers, yet the tenant pays exactly the unit's rate. An agreed
            // discount can look the same, so this asks the admin to check.
            'key' => 'unit_rate_may_hold_charge',
            'title' => 'Unit rents that may include the extra-person charge',
            'meaning' => 'The tenant has more people than the rate covers but pays exactly the unit rent. Open it on the Units page to check and correct the unit rent.',
            'path' => '/admin-units',
            'sql' => "SELECT CONCAT('Unit ', r.id, ' (', ra.occupants, ' people)') AS item FROM rooms r
                      JOIN rent_applications ra ON $in_room AND $tenant
                      WHERE ra.occupants > $charged_above AND ABS(r.monthly_rent - ra.monthly_rent) < 0.005
                      ORDER BY r.id",
        ],
        [
            'key' => 'bill_overpaid',
            'title' => 'Bills paid beyond their total',
            'meaning' => 'Void the wrong payment, or refund the excess.',
            'path' => '/admin-payments',
            'sql' => "SELECT i.id AS item FROM invoices i
                      WHERE i.status <> 'cancelled' AND $balance < -0.005 ORDER BY i.id",
        ],
        [
            'key' => 'bill_open_nothing_owed',
            'title' => 'Open bills with nothing left to pay',
            'meaning' => 'The tenant still sees the bill as unpaid.',
            'path' => '/admin-payments',
            'sql' => "SELECT i.id AS item FROM invoices i
                      WHERE i.status IN $open AND ABS($balance) <= 0.005 ORDER BY i.id",
        ],
        [
            'key' => 'bill_paid_short',
            'title' => 'Paid bills with money missing',
            'meaning' => 'The bill reads paid but the recorded payments do not cover it.',
            'path' => '/admin-payments',
            'sql' => "SELECT i.id AS item FROM invoices i
                      WHERE i.status = 'paid' AND $balance > 0.005 ORDER BY i.id",
        ],
        [
            'key' => 'checkout_stuck',
            'title' => 'Online payments never confirmed',
            'meaning' => 'Use Check with PayMongo. If this keeps appearing, the scheduled jobs are not running.',
            'path' => '/admin-payments',
            'sql' => "SELECT i.id AS item FROM invoices i
                      WHERE i.status = 'processing' AND i.processing_since < DATE_SUB(NOW(), INTERVAL $checkout_days DAY)
                      ORDER BY i.id",
        ],
        [
            'key' => 'refund_waiting',
            'title' => "Refunds waiting more than $refund_days days",
            'meaning' => 'Approve, reject or pay out the request.',
            'path' => '/admin-refunds',
            'sql' => "SELECT CONCAT('Refund #', f.id, ' (', f.status, ')') AS item FROM refund_requests f
                      WHERE f.status IN ('Pending Review', 'Info Requested', 'Approved')
                        AND f.created_at < DATE_SUB(NOW(), INTERVAL $refund_days DAY)
                      ORDER BY f.id",
        ],
    ];
}

// Runs every check. A check whose query fails is reported as failed (`error`),
// never as clean. Returns ['checks' => [...], 'problems' => int, 'failed' => int].
function run_data_health($conn) {
    $report = ['checks' => [], 'problems' => 0, 'failed' => 0];
    foreach (data_health_definitions($conn) as $def) {
        $sql = $def['sql'];
        unset($def['sql']);
        try {
            $rows = $conn->query($sql)->fetch_all(MYSQLI_ASSOC);
            $def['count'] = count($rows);
            $def['items'] = array_column(array_slice($rows, 0, DATA_HEALTH_ITEM_LIMIT), 'item');
            $def['error'] = false;
            $report['problems'] += $def['count'];
        } catch (Throwable $e) {
            error_log('[AMS] data health check ' . $def['key'] . ': ' . $e->getMessage());
            $def += ['count' => null, 'items' => [], 'error' => true];
            $report['failed']++;
        }
        $report['checks'][] = $def;
    }
    return $report;
}

// Keeps one admin queue notice in step with the report: raised when something is
// wrong, its text refreshed while it stays wrong, cleared once everything is
// clean. Returns the report.
function notify_data_health($conn) {
    $report = run_data_health($conn);
    if ($report['problems'] === 0) {
        // A failed check proves nothing, so the notice stays until all ran.
        if ($report['failed'] === 0) resolve_admin_queue($conn, 'data_health', 1);
        return $report;
    }
    $lines = [];
    foreach ($report['checks'] as $c) {
        if ($c['count']) $lines[] = "{$c['title']}: {$c['count']}";
    }
    $message = implode('; ', $lines) . '. Open the Dashboard for details.';

    $stmt = $conn->prepare("SELECT id, message FROM notifications WHERE type = 'data_health' AND metadata_value = 'data_health:1' AND status = 'Pending' LIMIT 1");
    $stmt->execute();
    $pending = $stmt->get_result()->fetch_assoc();
    $stmt->close();

    if (!$pending) {
        notify_admins_queue($conn, 'data_health', 1, 'Records Need Checking', $message);
    } elseif ($pending['message'] !== $message) {
        $upd = $conn->prepare("UPDATE notifications SET message = ?, is_read = 0 WHERE id = ?");
        $upd->bind_param('si', $message, $pending['id']);
        $upd->execute();
        $upd->close();
    }
    return $report;
}
