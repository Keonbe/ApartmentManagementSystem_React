// Unlocking a sign-in after too many failed attempts: the admin's Unlock action
// and the password reset on the Users page (manage_users.php).
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { api, loginAs, ACCOUNTS } from './lib/api.js';
import { q, one } from './lib/db.js';

let admin, maria;
const [email, password] = ACCOUNTS.jose;
const JOSE = 3;

const signIn = (pw = password) => api('login.php', { json: { email_address: email, password: pw } });
const manage = (json, token = admin) => api('manage_users.php', { token, json });
const listedLocked = async () => (await api('manage_users.php', { token: admin })).body.users.find((u) => u.id === JOSE).is_locked;
const attempts = async () => Number((await one('SELECT COUNT(*) AS c FROM login_attempts WHERE email = ?', [email])).c);
const failTimes = async (n) => { for (let i = 0; i < n; i++) await signIn('wrong-password'); };

beforeAll(async () => {
  [admin, maria] = await Promise.all([loginAs('admin'), loginAs('maria')]);
});
beforeEach(() => q('DELETE FROM login_attempts'));

describe('the Users list', () => {
  it('marks an account only once the sign-in is refused', async () => {
    await failTimes(4);
    expect(await listedLocked()).toBe(false);
    await failTimes(1);
    expect(await listedLocked()).toBe(true);
    expect((await signIn()).body.valid).toBe(false);
  });

  it('marks failures spread across addresses at the account limit', async () => {
    for (let i = 0; i < 25; i++) await q('INSERT INTO login_attempts (ip_address, email, attempt_time) VALUES (?, ?, NOW())', [`10.0.0.${i}`, email]);
    expect(await listedLocked()).toBe(true);
  });

  it('forgets attempts older than the wait', async () => {
    for (let i = 0; i < 6; i++) await q("INSERT INTO login_attempts (ip_address, email, attempt_time) VALUES ('127.0.0.1', ?, NOW() - INTERVAL 16 MINUTE)", [email]);
    expect(await listedLocked()).toBe(false);
  });
});

describe('unlock', () => {
  it('is admin only', async () => {
    await failTimes(5);
    expect((await manage({ action: 'unlock', user_id: JOSE }, maria)).status).toBe(403);
    expect(await attempts()).toBe(5);
  });

  it('lets the right password in again without changing it', async () => {
    await failTimes(5);
    const before = (await one('SELECT password FROM users WHERE id = ?', [JOSE])).password;
    const res = await manage({ action: 'unlock', user_id: JOSE });
    expect(res.status, res.text).toBe(200);
    expect(await attempts()).toBe(0);
    expect(await listedLocked()).toBe(false);
    expect((await one('SELECT password FROM users WHERE id = ?', [JOSE])).password).toBe(before);
    expect((await signIn()).body.valid).not.toBe(false);
    expect((await one("SELECT COUNT(*) AS c FROM activity_logs WHERE action = 'Unlocked Sign-in' AND details LIKE ?", [`%${email}%`])).c).toBe(1);
  });

  it('is refused when the account is not locked', async () => {
    await failTimes(2);
    expect((await manage({ action: 'unlock', user_id: JOSE })).status).toBe(409);
    expect(await attempts()).toBe(2);
  });
});

describe('a password reset by the admin', () => {
  it('also ends the wait, so the new password works at once', async () => {
    await failTimes(5);
    const next = 'Reset-Pass-2026!';
    const res = await manage({ action: 'reset_password', user_id: JOSE, new_password: next });
    expect(res.status, res.text).toBe(200);
    expect(await attempts()).toBe(0);
    expect((await signIn(next)).body.valid).not.toBe(false);
  });
});
