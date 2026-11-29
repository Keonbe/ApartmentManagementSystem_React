// Field checks across every endpoint: whatever is posted (wrong types, huge text,
// impossible dates, absurd or negative numbers), no endpoint answers 500, prints a
// PHP warning, or stores the oversized text. The field names are read from each
// endpoint's own source, so a new endpoint or field is covered without editing this.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { api, loginAs } from './lib/api.js';
import { q } from './lib/db.js';
import { ROOT, DB } from './lib/env.js';

const API_DIR = path.join(ROOT, 'backend/api');
// Command-line scripts, helpers and the one endpoint that runs migrations.
const SKIP = new Set(['apply_live_schema_fix', 'audit_live_schema', 'final_schema_patch', 'sync_live', 'auth_email', 'logout', 'admin/run_migrations']);
// Longer than any form allows, short enough for the request itself.
const HUGE = 'x'.repeat(70000);
const MARK = 'ZZBAD';

const endpoints = [
  ...fs.readdirSync(API_DIR).filter((f) => f.endsWith('.php')).map((f) => f.slice(0, -4)),
  ...fs.readdirSync(path.join(API_DIR, 'admin')).filter((f) => f.endsWith('.php')).map((f) => `admin/${f.slice(0, -4)}`),
].filter((name) => !SKIP.has(name));

// Body keys the source reads: $input['x'], $data["x"], $_POST['x'], $_GET['x'].
function fieldsOf(name) {
  const source = fs.readFileSync(path.join(API_DIR, `${name}.php`), 'utf8');
  const found = [...source.matchAll(/\$(?:input|data|body|_POST|_GET|payload|json)\[['"]([A-Za-z0-9_]+)['"]\]/g)].map((m) => m[1]);
  return [...new Set(found)];
}

const looksLikeId = (key) => /(^id$|Id$|_id$)/.test(key);
const ACTIONS = ['create', 'add', 'update', 'delete', 'approve', 'reject'];

function bodiesFor(name) {
  const fields = fieldsOf(name);
  if (!fields.length) return [{}, { id: [1] }];
  const all = (value) => Object.fromEntries(fields.map((f) => [f, typeof value === 'function' ? value(f) : value]));
  const text = `${MARK}_${name}_${HUGE}`;
  const withIds = (value) => all((f) => (looksLikeId(f) ? 1 : f === 'action' ? 'update' : value));
  const bodies = [
    all([['a']]), all({ a: 1 }), all(text), all(-1), all('999999999999999999999'), all('1e400'), all(true), all(null),
    withIds(text), withIds('2031-02-30'), withIds(-1), withIds(''),
  ];
  if (fields.includes('action')) for (const action of ACTIONS) bodies.push({ ...withIds(text), action });
  return bodies;
}

let tokens;
const signIn = async () => { tokens = { admin: await loginAs('admin'), tenant: await loginAs('maria') }; };
const problems = [];

// Some endpoints really act on id 1 (archive, reset, delete): put the two accounts
// back before each endpoint, so one cannot hide the next one's answers.
let accounts;
beforeAll(async () => {
  accounts = await q("SELECT id, email_address, password, role, is_archived FROM users WHERE email_address IN ('admin@gmail.com', 'maria.santos@demo.example')");
});
beforeEach(async () => {
  for (const a of accounts) {
    await q('UPDATE users SET email_address = ?, password = ?, role = ?, is_archived = ? WHERE id = ?', [a.email_address, a.password, a.role, a.is_archived, a.id]);
  }
  await q('DELETE FROM login_attempts');
  await q('DELETE FROM rate_limit_events');
  await signIn();
});

describe('bad input', () => {
  it.each(endpoints)('%s answers without a server error', async (name) => {
    const found = [];
    for (const who of ['admin', 'tenant', null]) {
      for (const body of bodiesFor(name)) {
        const res = await api(`${name}.php`, { token: who ? tokens[who] : undefined, json: body });
        if (res.status === 500 || /<b>(Warning|Fatal error|Notice|Deprecated)<\/b>|(Warning|Fatal error): /.test(res.text)) {
          found.push(`${who ?? 'guest'} ${res.status} ${JSON.stringify(body).slice(0, 160)} -> ${res.text.slice(0, 200)}`);
          break;
        }
        if (who && res.status === 401) await signIn();
      }
    }
    expect(found).toEqual([]);
  }, 60000);

  it('stored none of the oversized text', async () => {
    const columns = await q(
      "SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = ? AND data_type IN ('char','varchar','text','mediumtext','longtext')",
      [DB.database]);
    for (const { t, c } of columns) {
      const rows = await q(`SELECT LEFT(\`${c}\`, 80) AS v FROM \`${t}\` WHERE \`${c}\` LIKE ? AND CHAR_LENGTH(\`${c}\`) > 5000 LIMIT 3`, [`%${MARK}%`]);
      for (const row of rows) problems.push(`${t}.${c}: ${row.v}`);
    }
    expect(problems).toEqual([]);
  }, 120000);
});
