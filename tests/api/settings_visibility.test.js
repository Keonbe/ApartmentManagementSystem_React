// get_system_settings.php answers by caller, from allow lists: a logged-out visitor
// gets PUBLIC_SETTING_KEYS, a tenant also TENANT_SETTING_KEYS and the service
// switches, an admin gets all of it with the credentials masked. A key nobody
// classified reaches only the admin.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll } from 'vitest';
import { ROOT } from './lib/env.js';
import { api, loginAs } from './lib/api.js';
import { q } from './lib/db.js';

const QR = JSON.stringify([{ slot: 1, label: 'Slot 1', image_path: '', account_name: 'Test Owner', account_number: '0917-000-0000' }]);
const SEED = {
  smtp_host: 'smtp.example.test',
  email_driver: 'log',
  sms_provider: 'log',
  login_otp_enabled: '1',
  notification_sweep_last_run: '2026-01-01 00:00:00',
  smtp_password: 'secret-pass-1234',
  payment_window_days: '3',
  qrph_slots: QR,
  zz_unclassified_setting: 'x',
};

let admin, maria;
const read = async (opts = {}) => (await api('get_system_settings.php', opts)).body.settings;
const OPERATIONAL = ['smtp_host', 'smtp_from_email', 'email_driver', 'sms_provider', 'login_otp_enabled', 'notification_sweep_last_run'];

beforeAll(async () => {
  for (const [k, v] of Object.entries(SEED)) {
    await q('INSERT INTO system_settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)', [k, v]);
  }
  [admin, maria] = await Promise.all([loginAs('admin'), loginAs('maria')]);
});

describe('logged out', () => {
  it('gets the public allowlist: branding, home and preview content, theme, inquiry limits', async () => {
    const s = await read();
    for (const key of ['system_name', 'home_content', 'preview_hero', 'language_switch_enabled', 'glass_blur', 'floor_rates', 'age_categories', 'inquiry_move_in_max_months', 'included_occupants', 'move_in_min_days']) {
      expect(s, key).toHaveProperty(key);
    }
  });

  it('never gets mail, SMS or schedule settings', async () => {
    const s = await read();
    for (const key of OPERATIONAL) expect(s, key).not.toHaveProperty(key);
  });

  it('never gets payment details, services, parking or CCTV settings (tenant-only)', async () => {
    const s = await read();
    for (const key of ['payment_window_days', 'qrph_slots', 'qrph_active_slot', 'cctv_locations', 'cctv_footage_days', 'late_fee_value', 'parking_monthly_fee']) {
      expect(s, key).not.toHaveProperty(key);
    }
  });

  it('never gets credentials', async () => {
    const s = await read();
    for (const key of ['smtp_password', 'smtp_username', 'sms_api_key', 'paymongo_secret_key', 'paymongo_webhook_secret']) {
      expect(s, key).not.toHaveProperty(key);
    }
  });

  it('a setting nobody classified is hidden from a visitor', async () => {
    expect(await read()).not.toHaveProperty('zz_unclassified_setting');
  });

  it('a forged admin header or a garbage token does not widen it', async () => {
    for (const opts of [{ headers: { 'X-Admin-Id': '1', 'X-User-Id': '1' } }, { token: 'garbage' }, { token: 'a'.repeat(64) }]) {
      const s = await read(opts);
      for (const key of [...OPERATIONAL, 'qrph_slots', 'payment_window_days']) expect(s, key).not.toHaveProperty(key);
    }
  });

  it('every setting a public page reads is in the answer (no page loses its data)', async () => {
    const s = await read();
    expect(s.home_content).toBeTypeOf('object');
    expect(s.preview_hero).toBeTypeOf('object');
    expect(Number(s.inquiry_move_in_max_months)).toBeGreaterThan(0);
  });
});

describe('tenant', () => {
  it('gets payment, service, parking and CCTV settings, and the QR payment accounts', async () => {
    const s = await read({ token: maria });
    expect(s.payment_window_days).toBe(3);
    expect(s.qrph_slots[0].account_number).toBe('0917-000-0000');
    expect(s).toHaveProperty('cctv_locations');
    expect(s).toHaveProperty('system_name');
  });

  it('does not get mail, SMS or schedule settings, or credentials', async () => {
    const s = await read({ token: maria });
    for (const key of [...OPERATIONAL, 'smtp_password', 'sms_api_key', 'paymongo_secret_key', 'maintenance_monthly_budget', 'landlord_name']) {
      expect(s, key).not.toHaveProperty(key);
    }
  });

  it('does not get a setting nobody classified', async () => {
    expect(await read({ token: maria })).not.toHaveProperty('zz_unclassified_setting');
  });

  it('gets what its screens read', async () => {
    const s = await read({ token: maria });
    for (const key of ['min_lease_duration', 'move_out_min_notice_days', 'move_out_max_notice_days', 'deposit_refund_days', 'cancellation_fee', 'cctv_incident_types', 'cctv_min_reason_length', 'floor_rates', 'language_switch_enabled']) {
      expect(s, key).toHaveProperty(key);
    }
  });

  it('gets the switch of a service category added later', async () => {
    await q("INSERT INTO system_settings (setting_key, setting_value) VALUES ('service_pest_control_active', 'false') ON DUPLICATE KEY UPDATE setting_value = 'false'");
    expect((await read({ token: maria })).service_pest_control_active).toBe('false');
    expect(await read()).not.toHaveProperty('service_pest_control_active');
  });

  it('does not get the server-side billing and reminder rules', async () => {
    const s = await read({ token: maria });
    for (const key of ['late_fee_value', 'rent_cap_percent', 'visitor_overstay_hours', 'duplicate_reference_policy', 'parking_monthly_fee']) {
      expect(s, key).not.toHaveProperty(key);
    }
  });
});

describe('every seeded setting is classified', () => {
  const read_ = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
  const config = read_('backend/config.php');
  // The text between "const NAME = [" and the closing "];" in config.php.
  const list = (name) => {
    const start = config.indexOf(`const ${name} = [`);
    const body = config.slice(start, config.indexOf('];', start));
    return [...body.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]);
  };
  const lists = ['PUBLIC_SETTING_KEYS', 'TENANT_SETTING_KEYS', 'ADMIN_ONLY_SETTING_KEYS', 'SECRET_SETTING_KEYS'].map(list);
  const setup = read_('backend/api/migrations/SetupDB.sql');
  const seeded = [...new Set([...setup.matchAll(/INTO `?system_settings`?[^;]*?VALUES([\s\S]*?);\s*\n/g)]
    .flatMap((block) => [...block[1].matchAll(/\(\s*'([a-z0-9_]+)'\s*,/g)].map((m) => m[1])))];

  it('in exactly one list (or is a service switch)', () => {
    expect(seeded.length).toBeGreaterThan(50);
    const wrong = seeded.filter((key) => {
      const n = lists.filter((l) => l.includes(key)).length;
      return /^service_[a-z0-9_]+_active$/.test(key) ? n !== 0 : n !== 1;
    });
    expect(wrong).toEqual([]);
  });
});

describe('admin', () => {
  it('gets everything, with credentials masked to the last four characters', async () => {
    const s = await read({ token: admin });
    for (const key of ['smtp_host', 'email_driver', 'login_otp_enabled', 'notification_sweep_last_run', 'payment_window_days', 'qrph_slots', 'zz_unclassified_setting']) {
      expect(s, key).toHaveProperty(key);
    }
    expect(s.smtp_password).toBe('••••1234');
  });
});
