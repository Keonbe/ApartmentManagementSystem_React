// Changing an account's email needs the current password (profile.php): it is the
// sign-in name and where password resets go.
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { api, login } from './lib/api.js';
import { q, one } from './lib/db.js';

const HASH = '$2y$10$Wugs2.WmaaPIBSTUdQvnhOn4u96FyPIYjkEfQdKsXx.ioFYgwHSCy'; // tenant123
const ID = 96;
const EMAIL = 'ella.mail@demo.example';
const NEW = 'ella.new@demo.example';
let token;

const stored = async () => (await one('SELECT email_address, first_name FROM users WHERE id = ?', [ID]));
const save = (extra = {}) => api('profile.php', {
  token, json: { firstName: 'Ella', lastName: 'Mail', email: EMAIL, contactNo: '09171234596', gender: 'Female', ...extra },
});

beforeAll(async () => {
  await q(`INSERT INTO users (id, first_name, last_name, contact_no, gender, email_address, password, role, email_verified_at)
           VALUES (?, 'Ella', 'Mail', '+63 9171234596', 'Female', ?, ?, 'user', NOW())`, [ID, EMAIL, HASH]);
  token = await login(EMAIL, 'tenant123');
});
beforeEach(async () => {
  await q('DELETE FROM login_attempts');
  await q("UPDATE users SET email_address = ?, first_name = 'Ella' WHERE id = ?", [EMAIL, ID]);
});

describe('without changing the email', () => {
  it.each([EMAIL, EMAIL.toUpperCase()])('no password is asked for %s', async (email) => {
    const res = await save({ email, firstName: 'Elena' });
    expect(res.body.success, res.text).toBe(true);
    expect((await stored()).first_name).toBe('Elena');
  });
});

describe('changing the email', () => {
  it.each([['missing', {}], ['empty', { current_password: '' }], ['wrong', { current_password: 'not-it' }]])(
    'is refused when the password is %s, and nothing is saved', async (_label, extra) => {
      const res = await save({ email: NEW, firstName: 'Elena', ...extra });
      expect(res.status, res.text).toBe(422);
      expect(res.body.errors.current_password).toBeTruthy();
      expect(await stored()).toEqual({ email_address: EMAIL, first_name: 'Ella' });
    });

  it('works with the right password', async () => {
    const res = await save({ email: NEW, current_password: 'tenant123' });
    expect(res.body.success, res.text).toBe(true);
    expect((await stored()).email_address).toBe(NEW);
  });

  it('locks after repeated wrong passwords, even for the right one', async () => {
    for (let i = 0; i < 5; i++) await save({ email: NEW, current_password: 'not-it' });
    const res = await save({ email: NEW, current_password: 'tenant123' });
    expect(res.status).toBe(429);
    expect((await stored()).email_address).toBe(EMAIL);
  });

  it('does not say whether an address is taken before the password is right', async () => {
    const res = await save({ email: 'admin@gmail.com', current_password: 'not-it' });
    expect(res.status).toBe(422);
    expect(res.text).not.toMatch(/already used/);
    expect((await save({ email: 'admin@gmail.com', current_password: 'tenant123' })).status).toBe(409);
  });
});
