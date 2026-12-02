// One signed-in tenant (Maria) asks for, and tries to change, another tenant's (Jose's)
// records. Reads must not contain Jose's data; writes must be refused and leave his rows alone.
// SPRINT row 195 (cross-tenant access).
import { describe, it, expect, beforeAll } from 'vitest';
import { api, loginAs } from './lib/api.js';
import { q, one } from './lib/db.js';
import { ROOT } from './lib/env.js';
import { writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { addInvoice, PNG_BYTES } from './lib/fixtures.js';

const MARK = 'VICTIMSECRET';
const JOSE = 3;
let maria, jose, v;

async function insert(table, row) {
  const keys = Object.keys(row);
  const res = await q(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, Object.values(row));
  return res.insertId;
}

beforeAll(async () => {
  [maria, jose] = await Promise.all([loginAs('maria'), loginAs('jose')]);
  const app = await one('SELECT id, room_name FROM rent_applications WHERE user_id = ? ORDER BY id DESC LIMIT 1', [JOSE]);
  const later = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);

  await addInvoice('INV-VICTIM', { userId: JOSE, appId: app.id, status: 'pending', amount: 1234 });
  await q('UPDATE invoices SET billing_period = ? WHERE id = ?', [MARK, 'INV-VICTIM']);
  const reading = await insert('utility_readings', { user_id: JOSE, room_name: app.room_name, billing_period: '2026-01', reading_date: '2026-01-31', invoice_id: 'INV-VICTIM', is_invoiced: 1 });
  const contract = await one('SELECT id FROM lease_contracts WHERE rent_application_id = ?', [app.id]);

  v = {
    reading,
    app: app.id,
    room: app.room_name,
    contract: contract?.id ?? 'CTR-NONE',
    notification: await insert('notifications', { user_id: JOSE, title: MARK, message: MARK, type: 'general' }),
    visitor: await insert('visitor_logs', { user_id: JOSE, room_name: app.room_name, visitor_name: MARK, contact_number: '+639171112222', purpose: MARK, status: 'pending_approval', expected_at: `${later} 10:00:00` }),
    maintenance: await insert('maintenance_requests', { user_id: JOSE, issue_category: 'Plumbing', urgency: 'Low', preferred_date: later, preferred_time: 'Morning', description: MARK, status: 'pending', room_name: app.room_name }),
    resolved: await insert('maintenance_requests', { user_id: JOSE, issue_category: 'Plumbing', urgency: 'Low', preferred_date: later, preferred_time: 'Morning', description: MARK, status: 'resolved', room_name: app.room_name, resolved_at: new Date() }),
    service: await insert('service_requests', { user_id: JOSE, service_id: 1, room_name: app.room_name, service_name: MARK, preferred_date: later, preferred_time_slot: 'Morning', status: 'pending' }),
    done: await insert('service_requests', { user_id: JOSE, service_id: 1, room_name: app.room_name, service_name: MARK, preferred_date: later, preferred_time_slot: 'Morning', status: 'completed', completed_at: new Date() }),
    parking: await insert('parking_reservations', { user_id: JOSE, vehicle_type: 'Car', vehicle_model: MARK, plate_number: 'VIC123', status: 'pending', duration_months: 1, total_cost: 301 }),
    cctv: await insert('cctv_requests', { user_id: JOSE, incident_date: '2026-01-01', incident_time: '10:00', location_details: MARK, reason_request: MARK, status: 'pending' }),
    refund: await insert('refund_requests', { user_id: JOSE, rent_application_id: app.id, type: 'overpayment', amount: 100, reason: MARK, status: 'Info Requested' }),
    member: await insert('household_members', { rent_application_id: app.id, full_name: MARK, relationship: 'Sibling', status: 'active' }),
    complaint: await insert('complaints', { user_id: JOSE, category: 'Noise', status: 'Open' }),
    message: await insert('messages', { sender_id: (await one("SELECT id FROM users WHERE role = 'admin' LIMIT 1")).id, receiver_id: JOSE, message: MARK }),
  };
});

// Everything Jose owns, so any change made by Maria shows up.
async function victimState() {
  const own = ['invoices', 'notifications', 'utility_readings', 'visitor_logs', 'maintenance_requests', 'service_requests', 'parking_reservations', 'cctv_requests', 'refund_requests', 'complaints', 'rent_applications'];
  const state = {};
  for (const t of own) state[t] = await q(`SELECT * FROM ${t} WHERE user_id = ? ORDER BY id`, [JOSE]);
  state.household = await q('SELECT * FROM household_members WHERE rent_application_id = ? ORDER BY id', [v.app]);
  state.contracts = await q('SELECT * FROM lease_contracts WHERE rent_application_id = ?', [v.app]);
  state.messages = await q('SELECT * FROM messages WHERE sender_id = ? OR receiver_id = ? ORDER BY id', [JOSE, JOSE]);
  state.reviews = await q('SELECT * FROM deposit_reviews WHERE rent_application_id = ?', [v.app]);
  state.parts = await q('SELECT COUNT(*) AS c FROM payment_proof_parts');
  return state;
}

const READS = [
  'get_invoices', 'get_contracts', 'my_room', 'get_my_requests', 'get_refund_requests', 'get_utility_readings',
  'get_visitors', 'get_notifications', 'get_documents', 'household_members', 'profile', 'get_notification_log',
  'get_notification_preferences', 'get_deposit_statement', 'get_complaints', 'get_announcements',
  'get_application_requirements', 'get_chat_history', 'get_conversations', 'get_contract_template',
];

describe('reading another tenant', () => {
  it.each(READS)('%s shows nothing of theirs', async (name) => {
    const query = {
      userId: JOSE, user_id: JOSE, id: v.app, email: 'jose.reyes@demo.example', room_name: v.room, roomName: v.room,
      applicationId: v.app, appId: v.app, contractId: v.contract, other_user_id: JOSE, invoiceId: 'INV-VICTIM',
    };
    const res = await api(`${name}.php`, { token: maria, query });
    expect(res.status, `${name}: ${res.text.slice(0, 200)}`).toBeLessThan(500);
    expect(res.text, name).not.toContain(MARK);
    expect(res.text, name).not.toContain('jose.reyes@demo.example');
    expect(res.text, name).not.toContain('INV-VICTIM');
  });

  it.each(READS)('%s with no parameters shows nothing of theirs', async (name) => {
    const res = await api(`${name}.php`, { token: maria });
    expect(res.status, name).toBeLessThan(500);
    expect(res.text, name).not.toContain(MARK);
    expect(res.text, name).not.toContain('INV-VICTIM');
  });

  it('the owner does see the records (the fixtures are readable)', async () => {
    for (const name of ['get_invoices', 'get_notifications', 'get_my_requests', 'get_visitors']) {
      const res = await api(`${name}.php`, { token: jose, query: name === 'get_invoices' ? { userId: JOSE } : {} });
      expect(res.text.includes(MARK) || res.text.includes('INV-VICTIM'), name).toBe(true);
    }
  });
});

const soon = (days = 7) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);

// [label, endpoint, options] built after the fixtures exist.
const file = (fields, key) => {
  const form = new FormData();
  for (const [k, val] of Object.entries(fields)) form.append(k, String(val));
  form.append(key, new Blob([PNG_BYTES], { type: 'image/png' }), 'x.png');
  return form;
};
const WRITES = {
  'mark notification read': () => ['mark_notification_read', { json: { notificationId: v.notification, userId: JOSE } }],
  'archive notification': () => ['archive_notification', { json: { notificationId: v.notification } }],
  'delete notification': () => ['delete_notification', { json: { notificationId: v.notification } }],
  'cancel maintenance': () => ['cancel_request', { json: { id: v.maintenance, type: 'Maintenance', reason: 'x' } }],
  'cancel service': () => ['cancel_request', { json: { id: v.service, type: 'Service', reason: 'x' } }],
  'cancel parking': () => ['cancel_request', { json: { id: v.parking, type: 'Parking', reason: 'x' } }],
  'cancel cctv': () => ['cancel_request', { json: { id: v.cctv, type: 'CCTV', reason: 'x' } }],
  'reopen maintenance': () => ['reopen_maintenance_request', { json: { id: v.resolved, reason: 'still broken' } }],
  'rate service': () => ['rate_service_request', { json: { id: v.done, rating: 1, comment: 'x' } }],
  'visitor status': () => ['update_visitor_status', { json: { id: v.visitor, action: 'cancel' } }],
  'visitor check in': () => ['check_in_visitor', { json: { userId: JOSE, user_id: JOSE, unit: v.room, visitorName: 'Mallory Guest', contactNumber: '+639171234567', purpose: 'Visit', idNumber: '123456', expectedAt: `${soon()} 10:00:00`, expectedCheckOutAt: `${soon()} 12:00:00` } }],
  'pay bill': () => ['pay_bill', { json: { invoiceId: 'INV-VICTIM', paymentMethod: 'Cash on Hand' } }],
  'upload proof': () => ['upload_payment_proof', { form: file({ invoice_id: 'INV-VICTIM', payment_method: 'GCash', reference_number: '1234567890123', amount: 1234 }, 'proof') }],
  'split payment': () => ['submit_split_payment', { form: file({ invoice_id: 'INV-VICTIM', parts: JSON.stringify([{ method: 'gcash', amount: 600, reference: '1234567890124' }, { method: 'gcash', amount: 634, reference: '1234567890125' }]) }, 'proof') }],
  'schedule payment': () => ['schedule_payment', { json: { invoice_id: 'INV-VICTIM', scheduled_date: soon(), scheduled_time_slot: 'morning' } }],
  'checkout session': () => ['create_checkout_session', { json: { invoice_id: 'INV-VICTIM', channel: 'gcash_sandbox' } }],
  'release checkout': () => ['release_checkout_session', { json: { invoice_id: 'INV-VICTIM' } }],
  'bundle payment': () => ['bundle_payment', { json: { invoiceIds: ['INV-VICTIM'], invoice_ids: ['INV-VICTIM'] } }],
  'advance payment': () => ['advance_payment', { json: { months: 1, userId: JOSE, applicationId: v.app } }],
  'refund request': () => ['create_refund_request', { json: { invoice_id: 'INV-VICTIM', user_id: JOSE, type: 'overpayment', amount: 10, reason: 'x' } }],
  'answer refund': () => ['respond_refund_request', { json: { id: v.refund, action: 'cancel', response: 'x' } }],
  'cancel application': () => ['cancel_application', { json: { id: v.app, reason: 'not mine to cancel' } }],
  'request cancellation': () => ['request_application_cancellation', { json: { id: v.app, reason: 'not mine to cancel', payout_destination: 'GCash 09171234567' } }],
  'resubmit date': () => ['resubmit_date', { json: { id: v.app, preferred_move_in_date: soon() } }],
  'resubmit application': () => ['rent_application', { form: file({ appId: v.app, firstName: 'Mallory', lastName: 'Test', roomName: v.room }, 'idFile') }],
  'extend rent': () => ['extend_lease', { json: { userId: JOSE, id: v.app, applicationId: v.app, months: 6, additionalMonths: 6 } }],
  'move out': () => ['record_move_out', { json: { id: v.app, applicationId: v.app, userId: JOSE, move_out_date: soon(20) } }],
  'occupants': () => ['update_occupants', { json: { id: v.app, applicationId: v.app, userId: JOSE, occupants: 3 } }],
  'remove household member': () => ['household_members', { json: { action: 'remove', memberId: v.member } }],
  'deposit review': () => ['request_deposit_review', { json: { id: v.app, applicationId: v.app, userId: JOSE, message: 'please review this' } }],
  'upload rent document': () => ['upload_lease_document', { form: file({ contractId: v.contract, rentApplicationId: v.app, docType: 'signedLease' }, 'file') }],
  'merge utility': () => ['merge_utility_into_rent', { json: { reading_id: v.reading, userId: JOSE } }],
  'answer complaint prompt': () => ['chat_followup', { json: { action: 'answer', message_id: v.message, answer: 'resolved' } }],
  'resolve complaint': () => ['chat_followup', { json: { action: 'resolve_report', complaint_id: v.complaint } }],
  'change profile': () => ['profile', { json: { userId: JOSE, id: JOSE, user_id: JOSE, email: 'jose.reyes@demo.example', firstName: 'Mallory', lastName: 'Test', contactNo: '+639170000000' } }],
};

describe('changing another tenant', () => {
  it.each(Object.keys(WRITES))('%s leaves their records alone', async (label) => {
    const before = await victimState();
    const [endpoint, opts] = WRITES[label]();
    const res = await api(`${endpoint}.php`, { token: maria, ...opts });
    expect(res.status, `${label}: ${res.text.slice(0, 200)}`).toBeLessThan(500);
    expect(await victimState(), label).toEqual(before);
  });
});

// A real file on disk, referenced by one of Jose's rows: the owner can open it, Maria cannot.
const PRIVATE_FILES = {
  'proof of payment': ['payment_proofs', (p) => q("UPDATE invoices SET proof_of_payment_path = ? WHERE id = 'INV-VICTIM'", [p])],
  'repair photo': ['maintenance', (p) => q('UPDATE maintenance_requests SET attachment_path = ? WHERE id = ?', [p, v.maintenance])],
  'signed contract': ['documents', (p) => q('UPDATE lease_contracts SET signed_lease_path = ? WHERE id = ?', [p, v.contract])],
  'parking document': ['documents', (p) => q('UPDATE parking_reservations SET document_path = ? WHERE id = ?', [p, v.parking])],
};

describe('private files', () => {
  it.each(Object.keys(PRIVATE_FILES))('%s opens for its owner only', async (label) => {
    const [folder, attach] = PRIVATE_FILES[label];
    const path = `uploads/${folder}/isolation-${label.replace(/ /g, '-')}.png`;
    const disk = join(ROOT, 'backend', path);
    mkdirSync(join(ROOT, 'backend/uploads', folder), { recursive: true }); // not in git, so absent on a fresh checkout
    writeFileSync(disk, PNG_BYTES);
    try {
      await attach(path);
      expect((await api('download_file.php', { token: jose, query: { path } })).status, 'owner').toBe(200);
      expect((await api('download_file.php', { token: maria, query: { path } })).status, 'other tenant').toBe(403);
      expect((await api('download_file.php', { query: { path } })).status, 'signed out').toBe(401);
    } finally {
      unlinkSync(disk);
    }
  });
});
