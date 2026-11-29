// The two unit repairs on the Units page: release_unit.php (a unit that reads as
// taken with nothing using it) and reset_unit_rate.php (a unit rate holding the
// extra-person charge).
import { describe, it, expect, beforeAll } from 'vitest';
import { api, loginAs } from './lib/api.js';
import { q, one, setSetting } from './lib/db.js';

let admin, maria;

const room = (id) => one('SELECT status, tenant_name, last_tenant, occupants, monthly_rent, rent_is_custom FROM rooms WHERE id = ?', [id]);
const listed = async (id) => (await api('get_rooms.php', { token: admin })).body.rooms.find((r) => r.id === id);
const release = (roomId, token = admin) => api('release_unit.php', { token, json: { roomId } });
const reset = (roomId, rent, token = admin) => api('reset_unit_rate.php', { token, json: { roomId, rent } });

async function addRoom(id, status, { rent = 4000, tenant = null, occupants = 0 } = {}) {
  await q("INSERT INTO rooms (id, type, floor, monthly_rent, status, tenant_name, occupants) VALUES (?, 'Studio', '1', ?, ?, ?, ?)", [id, rent, status, tenant, occupants]);
}
async function addApp(roomName, status, { rent = 4000, occupants = 1 } = {}) {
  return (await q(
    "INSERT INTO rent_applications (user_id, first_name, last_name, contact_no, email, gender, occupants, months_of_rent, room_name, monthly_rent, status) VALUES (2, 'Test', 'Person', '+639170000000', 'test@demo.example', 'Female', ?, 6, ?, ?, ?)",
    [occupants, roomName, rent, status])).insertId;
}

beforeAll(async () => {
  [admin, maria] = await Promise.all([loginAs('admin'), loginAs('maria')]);
  await setSetting('included_occupants', 4);
  await setSetting('occupant_surcharge_per_person', 1000);
});

describe('releasing a unit', () => {
  it('is admin only and POST only', async () => {
    await addRoom('T-AUTH', 'occupied');
    expect((await api('release_unit.php', { json: { roomId: 'T-AUTH' } })).status).toBe(401);
    expect((await release('T-AUTH', maria)).status).toBe(403);
    expect((await api('release_unit.php', { token: admin })).status).toBe(405);
    expect((await room('T-AUTH')).status).toBe('occupied');
  });

  it.each(['occupied', 'reserved'])('frees an %s unit nothing is using', async (status) => {
    const id = `T-FREE-${status}`;
    await addRoom(id, status, { tenant: 'Gone Tenant', occupants: 2 });
    expect((await listed(id)).canRelease).toBe(true);

    const res = await release(id);
    expect(res.status, res.text).toBe(200);
    expect(await room(id)).toMatchObject({ status: 'vacant', tenant_name: null, last_tenant: 'Gone Tenant', occupants: 0 });
    expect((await listed(id)).canRelease).toBe(false);
    expect((await one("SELECT COUNT(*) AS c FROM activity_logs WHERE action = 'Released Unit' AND details LIKE ?", [`Unit ${id} %`])).c).toBe(1);
    expect((await release(id)).status).toBe(409);
  });

  it.each(['Pending Review', 'Pending', 'Approved', 'Action Required', 'active', 'pending-move-out'])('refuses while a %s application holds it', async (status) => {
    const id = `T-APP-${status.replace(/ /g, '')}`;
    await addRoom(id, 'reserved');
    await addApp(id, status);
    expect((await listed(id)).canRelease).toBe(false);
    const res = await release(id);
    expect(res.status).toBe(409);
    expect(res.body.message).toContain(status);
    expect((await room(id)).status).toBe('reserved');
  });

  it.each([['Active', 3, 409], ['Converted', 3, 409], ['Converted', -3, 200], ['Cancelled', 3, 200]])('a %s hold expiring in %i days → %i', async (status, days, code) => {
    const id = `T-HOLD-${status}-${days}`;
    await addRoom(id, 'reserved');
    await q('INSERT INTO unit_reservations (room_name, reserved_for_name, status, hold_expires_at) VALUES (?, ?, ?, CURDATE() + INTERVAL ? DAY)', [id, 'Holder', status, days]);
    expect((await release(id)).status).toBe(code);
  });

  it('an ended or archived application does not hold the unit', async () => {
    await addRoom('T-ENDED', 'occupied');
    await addApp('T-ENDED', 'moved-out');
    const archived = await addApp('T-ENDED', 'active');
    await q('UPDATE rent_applications SET archive_date = NOW() WHERE id = ?', [archived]);
    expect((await release('T-ENDED')).status).toBe(200);
  });

  it('refuses a vacant or unknown unit', async () => {
    expect((await release('J')).status).toBe(409);
    expect((await release('NOPE')).status).toBe(404);
    expect((await release('')).status).toBe(422);
  });
});

describe('correcting a unit rate', () => {
  // 6 people, 4 included, ₱1,000 each: a ₱6,000 rate should be ₱4,000.
  const setup = async (id, { rent = 6000, tenantRent = 6000, occupants = 6 } = {}) => {
    await addRoom(id, 'occupied', { rent, occupants });
    return addApp(id, 'active', { rent: tenantRent, occupants });
  };

  it('lists the unit with the base rate, and changes only the unit', async () => {
    const app = await setup('T-RATE');
    expect((await listed('T-RATE')).rateCheck).toEqual({ rate: 6000, surcharge: 2000, base: 4000, occupants: 6 });

    const res = await reset('T-RATE', 4000);
    expect(res.status, res.text).toBe(200);
    expect(Number((await room('T-RATE')).monthly_rent)).toBe(4000);
    expect(Number((await one('SELECT monthly_rent FROM rent_applications WHERE id = ?', [app])).monthly_rent)).toBe(6000);
    expect((await listed('T-RATE')).rateCheck).toBeNull();
    expect((await reset('T-RATE', 4000)).status).toBe(409);
  });

  it('is admin only', async () => {
    await setup('T-RATE-AUTH');
    expect((await reset('T-RATE-AUTH', 4000, maria)).status).toBe(403);
    expect(Number((await room('T-RATE-AUTH')).monthly_rent)).toBe(6000);
  });

  it('refuses an amount other than the one shown', async () => {
    await setup('T-RATE-AMT');
    for (const amount of [3000, 6000]) expect((await reset('T-RATE-AMT', amount)).status).toBe(409);
    for (const amount of [0, -1, 'abc', undefined]) expect((await reset('T-RATE-AMT', amount)).status).toBe(422);
    expect(Number((await room('T-RATE-AMT')).monthly_rent)).toBe(6000);
  });

  it.each([
    ['the people are covered by the rate', { occupants: 4 }],
    ['the tenant already pays more than the unit rate', { rent: 4000, tenantRent: 6000 }],
    ['the charge is as large as the rate', { rent: 2000, tenantRent: 2000 }],
  ])('does not list a unit when %s', async (_l, fields) => {
    const id = `T-OK-${fields.occupants ?? fields.rent}`;
    await setup(id, fields);
    expect((await listed(id)).rateCheck).toBeNull();
    expect((await reset(id, 1000)).status).toBe(409);
  });

  it('lists nothing when no extra-person charge is set', async () => {
    await setup('T-NOFEE');
    await setSetting('occupant_surcharge_per_person', 0);
    try {
      expect((await listed('T-NOFEE')).rateCheck).toBeNull();
    } finally {
      await setSetting('occupant_surcharge_per_person', 1000);
    }
  });

  it('is not shown to the public room list', async () => {
    const res = await api('get_rooms.php');
    expect(res.body.rooms.every((r) => !('rateCheck' in r) && !('canRelease' in r))).toBe(true);
  });
});
