// Sign-in hardening (SPRINT 172): session tokens and emailed codes are stored only
// as SHA-256, a password change or reset forgets trusted devices, and trust ends
// after 90 days.
import { createHash, randomBytes } from 'node:crypto';
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { api, login, loginAs } from './lib/api.js';
import { q, one } from './lib/db.js';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const HASH = '$2y$10$Wugs2.WmaaPIBSTUdQvnhOn4u96FyPIYjkEfQdKsXx.ioFYgwHSCy'; // tenant123
const ID = 95;
const EMAIL = 'hana.harden@code-test.example'; // outside the demo bypass domain
const DEVICE = randomBytes(32).toString('hex');
let admin;

const signIn = (cookie = '') => api('login.php', { headers: { Cookie: cookie }, json: { email_address: EMAIL, password: 'tenant123' } });
const trusted = () => signIn(`ams_trusted_device=${DEVICE}`);
const devices = async () => Number((await one('SELECT COUNT(*) AS c FROM trusted_devices WHERE user_id = ?', [ID])).c);
const trust = (daysAgo = 0) => q(
  'INSERT INTO trusted_devices (user_id, device_token, created_at) VALUES (?, ?, NOW() - INTERVAL ? DAY)', [ID, sha256(DEVICE), daysAgo]);
const me = (token) => api('profile.php', { token });

beforeAll(async () => {
  await q(`INSERT INTO users (id, first_name, last_name, contact_no, gender, email_address, password, role, email_verified_at, login_otp_mode)
           VALUES (?, 'Hana', 'Harden', '+63 9171234595', 'Female', ?, ?, 'user', NOW(), 'on')`, [ID, EMAIL, HASH]);
  admin = await loginAs('admin');
});
beforeEach(async () => {
  await q('DELETE FROM trusted_devices WHERE user_id = ?', [ID]);
  await q('DELETE FROM sessions WHERE user_id = ?', [ID]);
  await q('DELETE FROM login_attempts');
  await q('UPDATE users SET password = ? WHERE id = ?', [HASH, ID]);
});

describe('session tokens', () => {
  it('are stored only as their SHA-256', async () => {
    await trust();
    const token = (await trusted()).body.sessionToken;
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    const rows = await q('SELECT token FROM sessions WHERE user_id = ?', [ID]);
    expect(rows.map((r) => r.token)).toEqual([sha256(token)]);
    expect((await me(token)).status).toBe(200);
  });

  it('the stored value does not sign anyone in', async () => {
    await trust();
    const token = (await trusted()).body.sessionToken;
    expect((await me(sha256(token))).status).toBe(401);
  });

  it('a row holding a plain token, as before the change, is refused', async () => {
    const plain = 'c'.repeat(64);
    await q("INSERT INTO sessions (token, user_id, role, expires_at) VALUES (?, ?, 'user', NOW() + INTERVAL 1 DAY)", [plain, ID]);
    expect((await me(plain)).status).toBe(401);
  });

  it('signing out removes the session', async () => {
    await trust();
    const token = (await trusted()).body.sessionToken;
    expect((await api('logout.php', { token, method: 'POST' })).status).toBe(200);
    expect((await me(token)).status).toBe(401);
    expect((await one('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?', [ID])).c).toBe(0);
  });
});

describe('emailed codes', () => {
  it('are stored only as a hash, and the stored value is not accepted as the code', async () => {
    expect((await signIn()).body.status).toBe('device_verification_required');
    const { login_otp: stored } = await one('SELECT login_otp FROM users WHERE id = ?', [ID]);
    expect(stored).toMatch(/^[a-f0-9]{64}$/);
    expect((await api('verify_device.php', { json: { email_address: EMAIL, otp: stored } })).status).toBe(400);
  });

  it('each request issues a different one', async () => {
    const seen = new Set();
    for (let i = 0; i < 4; i++) {
      await signIn();
      seen.add((await one('SELECT login_otp FROM users WHERE id = ?', [ID])).login_otp);
    }
    expect(seen.size).toBeGreaterThan(1);
  });

  it('the cookie a verified device gets lasts 90 days', async () => {
    await signIn();
    await q('UPDATE users SET login_otp = SHA2(?, 256) WHERE id = ?', ['246802', ID]);
    const res = await fetchRaw('246802');
    const expires = /ams_trusted_device=[a-f0-9]{64};\s*expires=([^;]+);/i.exec(res)[1];
    const days = (Date.parse(expires) - Date.now()) / 86400000;
    expect(days).toBeGreaterThan(89);
    expect(days).toBeLessThanOrEqual(90.01);
  });
});

// The Set-Cookie header, which lib/api.js does not return.
async function fetchRaw(otp) {
  const { BASE } = await import('./lib/env.js');
  const res = await fetch(`${BASE}/verify_device.php`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email_address: EMAIL, otp }),
  });
  expect((await res.clone().json()).valid).toBe(true);
  return res.headers.get('set-cookie');
}

describe('trusted devices', () => {
  it.each([[89, true], [91, false]])('a device trusted %i days ago skips the code: %s', async (daysAgo, skips) => {
    await trust(daysAgo);
    const res = await trusted();
    expect(!!res.body.sessionToken).toBe(skips);
  });

  it('a password change forgets them and keeps only the current session', async () => {
    await trust();
    const first = (await trusted()).body.sessionToken;
    const second = (await trusted()).body.sessionToken;
    const res = await api('change_password.php', { token: second, json: { current_password: 'tenant123', new_password: 'Changed-Pass-2027!', confirm_password: 'Changed-Pass-2027!' } });
    expect(res.body.success, res.text).toBe(true);
    expect(await devices()).toBe(0);
    expect((await me(first)).status).toBe(401);
    expect((await me(second)).status).toBe(200);
    expect((await api('login.php', { headers: { Cookie: `ams_trusted_device=${DEVICE}` }, json: { email_address: EMAIL, password: 'Changed-Pass-2027!' } })).body.status).toBe('device_verification_required');
  });

  it("an admin's password reset forgets them", async () => {
    await trust();
    const res = await api('manage_users.php', { token: admin, json: { action: 'reset_password', user_id: ID, new_password: 'Reset-Pass-2027!' } });
    expect(res.status, res.text).toBe(200);
    expect(await devices()).toBe(0);
  });

  it('the daily clean-up removes expired ones', async () => {
    await trust(91);
    const run = await api('check_due_date_reminders.php', { token: admin, method: 'POST', json: {} });
    expect(run.status, run.text).toBe(200);
    expect(await devices()).toBe(0);
  });
});

// login() is used by the other suites; kept here so a broken sign-in fails this file too.
describe('a normal sign-in', () => {
  it('still works', async () => {
    expect(await login('maria.santos@demo.example', 'tenant123')).toMatch(/^[a-f0-9]{64}$/);
  });
});
