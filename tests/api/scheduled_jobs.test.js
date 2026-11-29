// Scheduled jobs (scheduled_jobs.php): each cron script stamps its run, the admin
// report and check_environment.php say when a needed one is overdue, and the daily
// sweep rotates large log files.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { api, loginAs } from './lib/api.js';
import { q, setting, setSetting } from './lib/db.js';
import { ROOT, PHP_BIN } from './lib/env.js';

let admin;
const KEYS = { sweep: 'cron_sweep_last_run', queue: 'notification_queue_last_run', reconcile: 'cron_reconcile_last_run' };
const cron = (script) => spawnSync(PHP_BIN, [path.join(ROOT, 'backend/cron', script)], {
  cwd: ROOT, encoding: 'utf8', env: { ...process.env, AMS_TEST_MODE: '1', DB_NAME: 'ams_test' },
});
const jobs = async () => {
  const res = await api('admin/data_health.php', { token: admin });
  expect(res.status, res.text).toBe(200);
  return Object.fromEntries(res.body.jobs.map((j) => [j.key, j]));
};
const ranMinutesAgo = (job, minutes) => q(
  'INSERT INTO system_settings (setting_key, setting_value) VALUES (?, NOW() - INTERVAL ? MINUTE) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
  [KEYS[job], minutes],
);
const features = async ({ email = '0', sms = '0', mode = 'queue', paymongo = '' } = {}) => {
  await setSetting('notifications_email_enabled', email);
  await setSetting('notifications_sms_enabled', sms);
  await setSetting('notifications_dispatch_mode', mode);
  await setSetting('paymongo_secret_key', paymongo);
};

beforeAll(async () => { admin = await loginAs('admin'); });
beforeEach(async () => {
  await features();
  await q('DELETE FROM system_settings WHERE setting_key IN (?, ?)', [KEYS.sweep, KEYS.reconcile]);
  await setSetting(KEYS.queue, '2000-01-01 00:00:00');
});
afterAll(() => features());

describe('what is needed', () => {
  it('with email, SMS and online payment off, only the daily clean-up is expected', async () => {
    const j = await jobs();
    expect(j.sweep).toMatchObject({ needed: true, overdue: true, last_run: null });
    expect(j.queue).toMatchObject({ needed: false, overdue: false, last_run: null });
    expect(j.reconcile).toMatchObject({ needed: false, overdue: false, last_run: null });
  });

  it.each([[{ email: '1' }, true], [{ sms: '1' }, true], [{ email: '1', mode: 'sync' }, false]])('queue with %o → needed %s', async (on, needed) => {
    await features(on);
    expect((await jobs()).queue).toMatchObject({ needed, overdue: needed });
  });

  it('the payment check is expected only after it has been scheduled once and a key is set', async () => {
    await features({ paymongo: 'sk_test_example' });
    expect((await jobs()).reconcile).toMatchObject({ needed: false, overdue: false });
    await ranMinutesAgo('reconcile', 120);
    expect((await jobs()).reconcile).toMatchObject({ needed: true, overdue: true });
    await features();
    expect((await jobs()).reconcile).toMatchObject({ needed: false, overdue: false });
  });
});

describe('when a job is late', () => {
  it.each([['sweep', 47 * 60, false], ['sweep', 49 * 60, true], ['queue', 14, false], ['queue', 16, true], ['reconcile', 59, false], ['reconcile', 61, true]])(
    '%s run %i minutes ago → overdue %s', async (job, minutes, overdue) => {
      await features({ email: '1', paymongo: 'sk_test_example' });
      await ranMinutesAgo(job, minutes);
      expect((await jobs())[job].overdue).toBe(overdue);
    });
});

describe('the scripts', () => {
  it.each([['daily_sweep.php', 'sweep'], ['process_queue.php', 'queue'], ['reconcile_payments.php', 'reconcile']])('%s stamps its run', async (script, job) => {
    await features({ email: '1', paymongo: '' });
    const run = cron(script);
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const j = (await jobs())[job];
    expect(j.last_run).toMatch(/^\d{4}-\d{2}-\d{2} /);
    expect(j.overdue).toBe(false);
  });

  const visit = async () => {
    await setSetting('poll_checks_last_run', 0);
    expect((await api('get_notifications.php', { token: admin })).status).toBe(200);
    // The checks run after the response; the next request waits for them (one PHP worker).
    await api('get_system_settings.php');
  };

  it('the first page visit of the day does the whole clean-up and stamps it, without a scheduler', async () => {
    await q("UPDATE rooms SET status = 'occupied' WHERE id = 'J'");
    await q("DELETE FROM notifications WHERE type = 'data_health'");
    try {
      await setSetting('notification_sweep_last_run', '2000-01-01');
      await visit();
      expect((await jobs()).sweep).toMatchObject({ overdue: false });
      expect((await q("SELECT COUNT(*) AS c FROM notifications WHERE type = 'data_health' AND status = 'Pending'"))[0].c).toBe(1);
    } finally {
      await q("UPDATE rooms SET status = 'vacant' WHERE id = 'J'");
    }
  });

  it('later visits the same day do not run it again', async () => {
    await q('INSERT INTO system_settings (setting_key, setting_value) VALUES (\'notification_sweep_last_run\', CURDATE()) ON DUPLICATE KEY UPDATE setting_value = CURDATE()');
    await visit();
    expect(await setting(KEYS.sweep)).toBeNull();
  });

  it('check_environment.php warns about an overdue job and stays quiet about a current one', async () => {
    const late = cron('check_environment.php').stdout;
    expect(late).toMatch(/WARN {2}Daily clean-up \(backend\/cron\/daily_sweep\.php\) has never run/);
    expect(late).not.toMatch(/Email and SMS sending/);
    await ranMinutesAgo('sweep', 5);
    expect(cron('check_environment.php').stdout).not.toMatch(/Daily clean-up/);
  });

  it('the run stamps are not in the public settings', async () => {
    await ranMinutesAgo('sweep', 5);
    const res = await api('get_system_settings.php');
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/cron_sweep_last_run|cron_reconcile_last_run/);
  });
});

describe('log files', () => {
  const dir = path.join(ROOT, 'backend/logs');
  const big = path.join(dir, 'zz_test_big.log');
  const small = path.join(dir, 'zz_test_small.log');
  const cleanup = () => [big, `${big}.1`, small, `${small}.1`].forEach((f) => fs.rmSync(f, { force: true }));
  afterAll(cleanup);

  it('the daily sweep moves a log over 5 MB aside and leaves a small one', () => {
    cleanup();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${big}.1`, 'old');
    fs.writeFileSync(big, Buffer.alloc(5 * 1024 * 1024 + 1, 'x'));
    fs.writeFileSync(small, 'small');
    const run = cron('daily_sweep.php');
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(fs.existsSync(big)).toBe(false);
    expect(fs.statSync(`${big}.1`).size).toBe(5 * 1024 * 1024 + 1);
    expect(fs.readFileSync(small, 'utf8')).toBe('small');
    expect(fs.existsSync(`${small}.1`)).toBe(false);
  });
});
