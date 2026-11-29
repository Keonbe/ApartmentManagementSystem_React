// Cancelling a wrong bill (void_invoice.php): only an unpaid bill with no deposit
// or advance on it, a reason is required, posted charges are released so they can
// be billed again, and the correct bill can then be created.
import { describe, it, expect, beforeAll } from 'vitest';
import { api, loginAs } from './lib/api.js';
import { q, one } from './lib/db.js';

let admin, maria;
let seq = 0;

// Maria: user 2, application 1.
async function addBill({ status = 'pending', rent = 1500, paid = 0, deposit = 0, advance = null, services = 0, maintenance = 0, parking = 0, water = 0 } = {}) {
  const id = `INV-TEST-VOID-${++seq}`;
  const total = rent + deposit + services + maintenance + parking + water;
  await q(
    `INSERT INTO invoices (id, user_id, rent_application_id, base_rent, security_deposit, advance_months, services, maintenance, parking, water, total_amount, amount_paid, billing_period, status, due_date)
     VALUES (?, 2, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURDATE() + INTERVAL 5 DAY)`,
    [id, rent, deposit, advance, services, maintenance, parking, water, total, paid, `Void test ${seq}`, status],
  );
  return id;
}
const cancel = (invoiceId, reason = 'Billed to the wrong month', token = admin) => api('void_invoice.php', { token, json: { invoiceId, reason } });
const bill = (id) => one('SELECT status, cancel_reason, total_amount FROM invoices WHERE id = ?', [id]);

beforeAll(async () => {
  [admin, maria] = await Promise.all([loginAs('admin'), loginAs('maria')]);
});

describe('who and how', () => {
  it('is admin only and POST only', async () => {
    const id = await addBill();
    expect((await api('void_invoice.php', { json: { invoiceId: id, reason: 'Wrong bill' } })).status).toBe(401);
    expect((await cancel(id, 'Wrong bill', maria)).status).toBe(403);
    expect((await api('void_invoice.php', { token: admin })).status).toBe(405);
    expect((await bill(id)).status).toBe('pending');
  });

  it.each([['missing', ''], ['too short', 'abcd'], ['too long', 'x'.repeat(256)], ['not text', 12345]])('a %s reason is refused', async (_l, reason) => {
    const id = await addBill();
    const res = await cancel(id, reason);
    expect(res.status).toBe(422);
    expect(res.body.errors.reason).toBeTruthy();
    expect((await bill(id)).status).toBe('pending');
  });

  it('an unknown bill is 404', async () => {
    expect((await cancel('INV-NOPE')).status).toBe(404);
  });
});

describe('bills that are refused', () => {
  it.each([
    ['part paid', { paid: 500 }, /paid on it/],
    ['paid', { status: 'paid', paid: 1500 }, /already paid/],
    ['being paid online', { status: 'processing' }, /in progress/],
    ['under verification', { status: 'pending-verification' }, /under verification/],
    ['already cancelled', { status: 'cancelled' }, /already cancelled/],
    ['a security deposit bill', { deposit: 1500 }, /security deposit/],
    ['an advance payment', { advance: 2 }, /advance payment/],
  ])('%s', async (_l, fields, message) => {
    const id = await addBill(fields);
    const before = await bill(id);
    const res = await cancel(id);
    expect(res.status, res.text).toBe(409);
    expect(res.body.message).toMatch(message);
    expect(await bill(id)).toEqual(before);
  });
});

describe('cancelling', () => {
  it('cancels, records the reason, clears the desk notice and tells the tenant', async () => {
    const id = await addBill({ status: 'scheduled' });
    await q("INSERT INTO notifications (user_id, type, title, message, status, metadata_value) VALUES ((SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1), 'cash_payment_declared', 'Visit', 'Visit', 'Pending', ?)", [`cash_payment_declared:${id}`]);

    const res = await cancel(id, '  Billed   to the wrong tenant. ');
    expect(res.status, res.text).toBe(200);
    expect(await bill(id)).toMatchObject({ status: 'cancelled', cancel_reason: 'Cancelled by admin', total_amount: '1500.00' });
    const history = await one('SELECT reason, old_total, new_total, changes FROM invoice_adjustments WHERE invoice_id = ?', [id]);
    expect(history).toMatchObject({ reason: 'Billed to the wrong tenant.', old_total: '1500.00', new_total: '0.00' });
    expect(JSON.parse(history.changes)).toEqual({ status: ['scheduled', 'cancelled'] });
    expect((await one('SELECT status FROM notifications WHERE metadata_value = ?', [`cash_payment_declared:${id}`])).status).toBe('Resolved');
    const notice = await one("SELECT message FROM notifications WHERE user_id = 2 AND title = 'Bill Cancelled' AND message LIKE ?", [`%${id}%`]);
    expect(notice.message).toContain('Billed to the wrong tenant. You do not need to pay it.');
    expect((await one("SELECT COUNT(*) AS c FROM activity_logs WHERE action = 'Cancelled Invoice' AND details LIKE ?", [`%${id}%`])).c).toBe(1);
  });

  it('a second cancel is refused and writes nothing more', async () => {
    const id = await addBill();
    expect((await cancel(id)).status).toBe(200);
    expect((await cancel(id)).status).toBe(409);
    expect((await one('SELECT COUNT(*) AS c FROM invoice_adjustments WHERE invoice_id = ?', [id])).c).toBe(1);
  });

  it('two admins at once: exactly one cancels', async () => {
    const id = await addBill();
    const results = await Promise.all([cancel(id), cancel(id)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('releases posted charges so they can be billed again', async () => {
    const id = await addBill({ rent: 0, services: 200, maintenance: 300, parking: 500, water: 100 });
    const service = (await q(
      `INSERT INTO service_requests (user_id, service_name, preferred_date, preferred_time_slot, status, total_cost, is_invoiced, invoice_id, billing_period, invoiced_amount)
       VALUES (2, 'Cleaning', CURDATE(), 'AM', 'Completed', 200, 1, ?, 'x', 200)`, [id])).insertId;
    const ticket = (await q(
      `INSERT INTO maintenance_requests (user_id, issue_category, urgency, preferred_date, preferred_time, description, status, tenant_responsible, actual_cost, is_invoiced, invoice_id, billing_period, invoiced_amount)
       VALUES (2, 'Plumbing', 'Low', CURDATE(), 'AM', 'Leak', 'Completed', 1, 300, 1, ?, 'x', 300)`, [id])).insertId;
    const permit = (await q("INSERT INTO parking_reservations (user_id, status, vehicle_type, vehicle_model, duration_months, total_cost) VALUES (2, 'Assigned', 'Car', 'Test', 1, 500)")).insertId;
    await q("INSERT INTO parking_charges (reservation_id, billing_period, amount, invoice_id) VALUES (?, '2030-01', 500, ?)", [permit, id]);
    const reading = (await q(
      "INSERT INTO utility_readings (room_name, user_id, billing_period, reading_date, total_amount, is_invoiced, invoice_id) VALUES ('A', 2, '2030-01', CURDATE(), 100, 1, ?)", [id])).insertId;

    const res = await cancel(id);
    expect(res.status, res.text).toBe(200);
    expect(res.body.released).toEqual({ service: 1, maintenance: 1, parking: 1, utility: 1 });
    expect(res.body.message).toMatch(/sync again from Utilities/);
    for (const [table, row] of [['service_requests', service], ['maintenance_requests', ticket]]) {
      expect(await one(`SELECT is_invoiced, invoice_id, invoiced_amount FROM ${table} WHERE id = ?`, [row])).toEqual({ is_invoiced: 0, invoice_id: null, invoiced_amount: null });
    }
    expect(await one('SELECT COUNT(*) AS c FROM parking_charges WHERE reservation_id = ?', [permit])).toEqual({ c: 0 });
    expect(await one('SELECT is_invoiced, invoice_id FROM utility_readings WHERE id = ?', [reading])).toEqual({ is_invoiced: 0, invoice_id: null });

    // The released ticket really can be billed again, onto a new bill.
    const again = await api('sync_maintenance_to_invoice.php', { token: admin, json: { id: ticket } });
    expect(again.body.success, again.text).toBe(true);
    expect(again.body.invoiceId).not.toBe(id);
  });

  it('then lets the correct rent bill be created for the same month', async () => {
    const wrong = { userId: 2, baseRent: 9999, billingPeriod: 'March 2031', dueDate: '2031-03-05' };
    const first = await api('create_invoice.php', { token: admin, json: wrong });
    expect(first.status, first.text).toBe(200);
    expect((await api('create_invoice.php', { token: admin, json: wrong })).status).toBe(409);
    expect((await cancel(first.body.invoice_id)).status).toBe(200);
    const fixed = await api('create_invoice.php', { token: admin, json: { ...wrong, baseRent: 4500 } });
    expect(fixed.status, fixed.text).toBe(200);
  });
});
