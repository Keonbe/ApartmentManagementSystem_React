// Data health check (data_health.php): the admin report, the command-line script
// and the daily sweep's admin notice. Each check is proved with one bad row that
// is put back afterwards, starting from a clean report.
import { describe, it, expect, beforeAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { api, loginAs } from './lib/api.js';
import { q, one, setSetting } from './lib/db.js';
import { ROOT, PHP_BIN } from './lib/env.js';

let admin, maria;

const report = async () => {
  const res = await api('admin/data_health.php', { token: admin });
  expect(res.status, res.text).toBe(200);
  return res.body;
};
const flagged = async () => (await report()).checks.filter((c) => c.error || c.count > 0);
const cron = (script) => spawnSync(PHP_BIN, [path.join(ROOT, 'backend/cron', script)], {
  cwd: ROOT, encoding: 'utf8', env: { ...process.env, AMS_TEST_MODE: '1', DB_NAME: 'ams_test' },
});

// Breaks one thing, expects exactly `keys` to report it, then repairs it.
async function expectFlag(keys, breakIt, repair) {
  await breakIt();
  try {
    const found = await flagged();
    expect(found.map((c) => c.key).sort()).toEqual([...keys].sort());
    return found;
  } finally {
    await repair();
  }
}

// Maria: application 1, unit A.
const tenantApp = () => one('SELECT * FROM rent_applications WHERE id = 1');

beforeAll(async () => {
  [admin, maria] = await Promise.all([loginAs('admin'), loginAs('maria')]);
});

describe('who may read it', () => {
  it('is admin only and GET only', async () => {
    expect((await api('admin/data_health.php')).status).toBe(401);
    expect((await api('admin/data_health.php', { token: maria })).status).toBe(403);
    expect((await api('admin/data_health.php', { token: admin, method: 'POST' })).status).toBe(405);
  });
});

describe('on the seed data', () => {
  it('runs every check and finds nothing', async () => {
    const body = await report();
    expect(body.checks.filter((c) => c.error || c.count > 0)).toEqual([]);
    expect(body).toMatchObject({ problems: 0, failed: 0 });
    expect(body.checks.length).toBe(11);
  });
});

describe('units and tenants', () => {
  it('an occupied unit with no tenant', async () => {
    const room = await one("SELECT id FROM rooms WHERE status = 'vacant' AND archived_at IS NULL ORDER BY id LIMIT 1");
    const [check] = await expectFlag(['unit_occupied_no_tenant'],
      () => q("UPDATE rooms SET status = 'occupied' WHERE id = ?", [room.id]),
      () => q("UPDATE rooms SET status = 'vacant' WHERE id = ?", [room.id]));
    expect(check).toMatchObject({ count: 1, items: [`Unit ${room.id}`], path: '/admin-units' });
  });

  it('a reserved unit that nothing holds, but not one with a live hold', async () => {
    const room = await one(`SELECT id FROM rooms r WHERE status = 'vacant' AND archived_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM rent_applications a WHERE a.room_name = r.id)
      AND NOT EXISTS (SELECT 1 FROM unit_reservations u WHERE u.room_name = r.id) ORDER BY id LIMIT 1`);
    await expectFlag(['unit_reserved_no_claim'],
      () => q("UPDATE rooms SET status = 'reserved' WHERE id = ?", [room.id]),
      async () => {
        await q("INSERT INTO unit_reservations (room_name, reserved_for_name, hold_expires_at, status) VALUES (?, 'Held Person', CURDATE() + INTERVAL 3 DAY, 'Active')", [room.id]);
        expect(await flagged()).toEqual([]);
        await q('DELETE FROM unit_reservations WHERE room_name = ?', [room.id]);
        await q("UPDATE rooms SET status = 'vacant' WHERE id = ?", [room.id]);
      });
  });

  it('a tenant whose unit is not marked occupied', async () => {
    const app = await tenantApp();
    const [check] = await expectFlag(['tenant_unit_not_occupied'],
      () => q("UPDATE rooms SET status = 'vacant' WHERE id = ?", [app.room_name]),
      () => q("UPDATE rooms SET status = 'occupied' WHERE id = ?", [app.room_name]));
    expect(check.items[0]).toContain(`unit ${app.room_name}`);
  });

  it('two tenants in one unit', async () => {
    const app = await tenantApp();
    const other = await one("SELECT id, room_name FROM rent_applications WHERE status = 'active' AND id <> 1 ORDER BY id LIMIT 1");
    // The other tenant's own unit is then occupied with nobody in it.
    await expectFlag(['unit_two_tenants', 'unit_occupied_no_tenant'],
      () => q('UPDATE rent_applications SET room_name = ? WHERE id = ?', [app.room_name, other.id]),
      () => q('UPDATE rent_applications SET room_name = ? WHERE id = ?', [other.room_name, other.id]));
  });

  it('a tenant with no current contract', async () => {
    const contract = await one("SELECT id, status FROM lease_contracts WHERE rent_application_id = 1");
    await expectFlag(['tenant_no_contract'],
      () => q("UPDATE lease_contracts SET status = 'expired' WHERE id = ?", [contract.id]),
      () => q('UPDATE lease_contracts SET status = ? WHERE id = ?', [contract.status, contract.id]));
  });

  it('a unit rent that equals the rent of a tenant who pays the extra-person charge', async () => {
    const app = await tenantApp();
    const room = await one('SELECT monthly_rent FROM rooms WHERE id = ?', [app.room_name]);
    await setSetting('included_occupants', 4);
    await setSetting('occupant_surcharge_per_person', 1000);
    const repair = async () => {
      await q('UPDATE rooms SET monthly_rent = ? WHERE id = ?', [room.monthly_rent, app.room_name]);
      await q('UPDATE rent_applications SET occupants = ?, monthly_rent = ? WHERE id = 1', [app.occupants, app.monthly_rent]);
    };
    await expectFlag(['unit_rate_may_hold_charge'], async () => {
      await q('UPDATE rooms SET monthly_rent = 6000 WHERE id = ?', [app.room_name]);
      await q('UPDATE rent_applications SET occupants = 5, monthly_rent = 6000 WHERE id = 1');
    }, repair);
    // The normal case (base rate + charge) and the included number are not reported.
    await q('UPDATE rooms SET monthly_rent = 5000 WHERE id = ?', [app.room_name]);
    await q('UPDATE rent_applications SET occupants = 5, monthly_rent = 6000 WHERE id = 1');
    expect(await flagged()).toEqual([]);
    await q('UPDATE rooms SET monthly_rent = 6000 WHERE id = ?', [app.room_name]);
    await q('UPDATE rent_applications SET occupants = 4 WHERE id = 1');
    expect(await flagged()).toEqual([]);
    // With no charge set there is nothing to mix up.
    await q('UPDATE rent_applications SET occupants = 5 WHERE id = 1');
    await setSetting('occupant_surcharge_per_person', 0);
    expect(await flagged()).toEqual([]);
    await setSetting('occupant_surcharge_per_person', 1000);
    await repair();
  });
});

describe('money', () => {
  const addBill = (id, status, total, paid, extra = {}) => q(
    `INSERT INTO invoices (id, user_id, rent_application_id, base_rent, total_amount, amount_paid, billing_period, status, due_date, processing_since)
     VALUES (?, 2, 1, ?, ?, ?, 'Health test', ?, CURDATE() + INTERVAL 5 DAY, ${extra.processingDaysAgo === undefined ? 'NULL' : `NOW() - INTERVAL ${Number(extra.processingDaysAgo)} DAY`})`,
    [id, total, total, paid, status]);
  const drop = (id) => () => q('DELETE FROM invoices WHERE id = ?', [id]);

  it.each([
    ['bill_overpaid', 'paid', 500, 600],
    ['bill_open_nothing_owed', 'pending', 500, 500],
    ['bill_paid_short', 'paid', 500, 499.99],
  ])('%s', async (key, status, total, paid) => {
    const [check] = await expectFlag([key], () => addBill('INV-HEALTH', status, total, paid), drop('INV-HEALTH'));
    expect(check.items).toEqual(['INV-HEALTH']);
  });

  it('leaves a part-paid open bill and a cancelled bill alone', async () => {
    await addBill('INV-HEALTH-PART', 'pending', 500, 100);
    await addBill('INV-HEALTH-VOID', 'cancelled', 500, 600);
    expect(await flagged()).toEqual([]);
    await q("DELETE FROM invoices WHERE id IN ('INV-HEALTH-PART', 'INV-HEALTH-VOID')");
  });

  it('an online checkout older than the payment window, not a fresh one', async () => {
    await addBill('INV-HEALTH-FRESH', 'processing', 500, 0, { processingDaysAgo: 0 });
    expect(await flagged()).toEqual([]);
    await expectFlag(['checkout_stuck'], () => addBill('INV-HEALTH-OLD', 'processing', 500, 0, { processingDaysAgo: 60 }), drop('INV-HEALTH-OLD'));
    await drop('INV-HEALTH-FRESH')();
  });

  it('a refund left undecided for more than 14 days, with the first 10 named', async () => {
    const add = (days, status) => q(
      `INSERT INTO refund_requests (user_id, rent_application_id, type, amount, reason, status, raised_by, raised_by_role, created_at)
       VALUES (2, 1, 'overpayment', 100, 'Health test', ?, 1, 'admin', NOW() - INTERVAL ? DAY)`, [status, days]);
    await add(13, 'Pending Review');
    await add(40, 'Refunded');
    expect(await flagged()).toEqual([]);
    const [check] = await expectFlag(['refund_waiting'],
      async () => { for (let i = 0; i < 12; i++) await add(20, 'Approved'); },
      () => q("DELETE FROM refund_requests WHERE reason = 'Health test'"));
    expect(check.count).toBe(12);
    expect(check.items.length).toBe(10);
  });
});

describe('command line and daily sweep', () => {
  const notices = () => q("SELECT message, status FROM notifications WHERE type = 'data_health' ORDER BY id");

  it('exits 0 when clean and 1 with the problem named', async () => {
    const clean = cron('check_data_integrity.php');
    expect(clean.status, clean.stdout + clean.stderr).toBe(0);
    expect(clean.stdout).toContain('Problems: 0, checks that could not run: 0');
    await q("INSERT INTO invoices (id, user_id, base_rent, total_amount, amount_paid, billing_period, status, due_date) VALUES ('INV-HEALTH-CLI', 2, 500, 500, 600, 'Health test', 'paid', CURDATE())");
    const bad = cron('check_data_integrity.php');
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain('Bills paid beyond their total: 1');
    expect(bad.stdout).toContain('INV-HEALTH-CLI');
    await q("DELETE FROM invoices WHERE id = 'INV-HEALTH-CLI'");
  });

  it('raises one admin notice, refreshes it and clears it once fixed', async () => {
    // The sweep expires lapsed contracts first, which would add its own problem.
    await q("UPDATE lease_contracts SET lease_end = CURDATE() + INTERVAL 1 YEAR WHERE status = 'active'");
    await q("INSERT INTO invoices (id, user_id, base_rent, total_amount, amount_paid, billing_period, status, due_date) VALUES ('INV-HEALTH-S1', 2, 500, 500, 600, 'Health test', 'paid', CURDATE())");
    const first = cron('daily_sweep.php');
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(await notices()).toEqual([{ status: 'Pending', message: 'Bills paid beyond their total: 1. Open the Dashboard for details.' }]);

    await q("INSERT INTO invoices (id, user_id, base_rent, total_amount, amount_paid, billing_period, status, due_date) VALUES ('INV-HEALTH-S2', 2, 500, 500, 700, 'Health test', 'paid', CURDATE())");
    cron('daily_sweep.php');
    expect(await notices()).toEqual([{ status: 'Pending', message: 'Bills paid beyond their total: 2. Open the Dashboard for details.' }]);

    // It is part of the admin queue, so the bell shows it.
    const feed = await api('get_notifications.php', { token: admin });
    expect(feed.body.notifications.some((n) => n.type === 'data_health')).toBe(true);

    await q("DELETE FROM invoices WHERE id IN ('INV-HEALTH-S1', 'INV-HEALTH-S2')");
    cron('daily_sweep.php');
    expect((await notices()).map((n) => n.status)).toEqual(['Resolved']);
  });
});
