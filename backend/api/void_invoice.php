<?php
// Cancels a bill that was issued wrongly, so the correct one can be created.
// Only a bill nothing has been paid on: money already received is voided first
// (void_payment.php). Charges posted from a service, maintenance ticket, parking
// permit or utility reading are released so they can be billed again. The
// cancelled bill keeps its amounts, and the reason goes to invoice_adjustments.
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

function void_fail($code, $message, array $errors = []) {
    http_response_code($code);
    echo json_encode(['success' => false, 'message' => $message] + ($errors ? ['errors' => $errors] : []));
    exit;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') void_fail(405, 'Method Not Allowed');

$input = read_json_input();
$invoice_id = is_string($input['invoiceId'] ?? null) ? trim($input['invoiceId']) : '';
if ($invoice_id === '') void_fail(400, 'invoiceId is required.');

$reason = is_string($input['reason'] ?? null) ? trim(preg_replace('/\s+/u', ' ', $input['reason'])) : '';
$reason_len = mb_strlen($reason);
if ($reason_len < 5 || $reason_len > 255) {
    $msg = $reason_len === 0 ? 'Enter the reason for cancelling this bill.' : 'The reason must be 5 to 255 characters.';
    void_fail(422, $msg, ['reason' => $msg]);
}

$released = ['service' => 0, 'maintenance' => 0, 'parking' => 0, 'utility' => 0];
try {
    $conn->begin_transaction();

    $stmt = $conn->prepare("SELECT user_id, status, total_amount, amount_paid, security_deposit, advance_months, payment_group, billing_period, rent_period_start, base_rent FROM invoices WHERE id = ? FOR UPDATE");
    $stmt->bind_param('s', $invoice_id);
    $stmt->execute();
    $invoice = $stmt->get_result()->fetch_assoc();
    $stmt->close();

    $refuse = null;
    if (!$invoice) {
        $conn->rollback();
        void_fail(404, 'Invoice not found.');
    } elseif (!empty($invoice['advance_months']) || !empty($invoice['payment_group'])) {
        $refuse = 'is an advance payment. The tenant can cancel it and prepay again instead.';
    } elseif ((float)$invoice['security_deposit'] > 0) {
        $refuse = 'carries a security deposit, so it belongs to the move-in or the deposit. Cancel the application or settle the deposit instead.';
    } elseif (!in_array($invoice['status'], INVOICE_ADJUSTABLE_STATUSES, true)) {
        $refuse = match ($invoice['status']) {
            'processing' => 'has an online payment in progress.',
            'pending-verification' => 'has a payment under verification. Approve or reject it first.',
            'paid' => 'is already paid. Void the payment first (Payments, payment history) or open a refund request.',
            'cancelled' => 'is already cancelled.',
            default => 'can no longer be cancelled.',
        };
    } elseif ((int)round((float)$invoice['amount_paid'] * 100) !== 0) {
        $refuse = 'has ₱' . number_format((float)$invoice['amount_paid'], 2) . ' paid on it. Void the payments first (Payments, payment history).';
    }
    if ($refuse !== null) {
        $conn->rollback();
        void_fail(409, "Invoice {$invoice_id} {$refuse}");
    }

    $cancel = $conn->prepare("UPDATE invoices SET status = 'cancelled', cancel_reason = 'Cancelled by admin' WHERE id = ?");
    $cancel->bind_param('s', $invoice_id);
    $cancel->execute();
    $cancel->close();

    foreach (['service' => 'service_requests', 'maintenance' => 'maintenance_requests'] as $kind => $table) {
        $free = $conn->prepare("UPDATE $table SET is_invoiced = 0, invoice_id = NULL, billing_period = NULL, invoiced_amount = NULL WHERE invoice_id = ?");
        $free->bind_param('s', $invoice_id);
        $free->execute();
        $released[$kind] = $free->affected_rows;
        $free->close();
    }
    $free = $conn->prepare("DELETE FROM parking_charges WHERE invoice_id = ?");
    $free->bind_param('s', $invoice_id);
    $free->execute();
    $released['parking'] = $free->affected_rows;
    $free->close();
    $free = $conn->prepare("UPDATE utility_readings SET is_invoiced = 0, invoice_id = NULL WHERE invoice_id = ?");
    $free->bind_param('s', $invoice_id);
    $free->execute();
    $released['utility'] = $free->affected_rows;
    $free->close();

    $changes = json_encode(['status' => [$invoice['status'], 'cancelled']]);
    $total = money_str((float)$invoice['total_amount']);
    $zero = money_str(0);
    $admin_ref = (int)$admin_id;
    $hist = $conn->prepare("INSERT INTO invoice_adjustments (invoice_id, admin_id, reason, old_total, new_total, changes) VALUES (?, ?, ?, ?, ?, ?)");
    $hist->bind_param('sissss', $invoice_id, $admin_ref, $reason, $total, $zero, $changes);
    $hist->execute();
    $hist->close();

    $conn->commit();
} catch (Throwable $e) {
    $conn->rollback();
    server_error_response($e, 'Could not cancel the bill. Nothing was changed.');
    exit;
}

// The bill is cancelled from here on: a failure below must not report otherwise.
$total_text = '₱' . number_format((float)$invoice['total_amount'], 2);
try {
    resolve_admin_queue($conn, 'cash_payment_declared', $invoice_id);
    resolve_admin_queue($conn, 'payment_verification', $invoice_id);
    log_activity($conn, $admin_id, 'billing', 'Cancelled Invoice',
        "Invoice {$invoice_id} ({$invoice['billing_period']}, {$total_text}) cancelled. Reason: {$reason}");
    if (!empty($invoice['user_id'])) {
        create_notification($conn, (int)$invoice['user_id'], 'billing', 'Bill Cancelled',
            "Invoice {$invoice_id} for {$invoice['billing_period']} ({$total_text}) was cancelled: " . rtrim($reason, '.') . '. You do not need to pay it.');
    }
} catch (Throwable $e) {
    error_log('[AMS] void_invoice follow-up: ' . $e->getMessage());
}

// What the admin has to do next.
$notes = [];
$how = [
    'service' => 'service charge(s): post again from Services',
    'maintenance' => 'maintenance charge(s): open the ticket and switch Tenant Responsible off and on',
    'parking' => 'parking charge(s): post again from Parking',
    'utility' => 'utility reading(s): sync again from Utilities',
];
foreach ($how as $kind => $text) {
    if ($released[$kind] > 0) $notes[] = "{$released[$kind]} $text.";
}
// generate_due_rent_invoices() re-issues a month that has not started yet.
if ((float)$invoice['base_rent'] > 0 && $invoice['rent_period_start'] !== null && $invoice['rent_period_start'] >= date('Y-m-d')) {
    $notes[] = "The daily clean-up will bill {$invoice['billing_period']} rent again at the tenant's current rent unless you create that bill first.";
}

echo json_encode([
    'success' => true,
    'message' => trim("Invoice {$invoice_id} cancelled. " . implode(' ', $notes)),
    'invoice_id' => $invoice_id,
    'released' => $released,
]);

$conn->close();
