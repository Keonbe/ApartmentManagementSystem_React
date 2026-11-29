# Go-live runbook (SPRINT rows 84-89, 191, 200)

Every step here runs on the production host and needs the owner's access, so none of it is done yet. The steps were rehearsed on a scratch MariaDB on 2026-11-21 (results under each step); MySQL 8 on prod can still differ, which is why row 86 stays open.

Run in this order. Stop at the first failed check.

## A. Host with Adminer and file upload only (no command line)

Use this section instead of the numbered steps when you cannot run commands on the server. Rehearsed on a scratch database on 2026-11-29 (A2 fresh install and A3); the upload to a real host and MySQL 8 are not tested.

### A1. On your own computer

- [ ] CI is green for the commit you deploy.
- [ ] `ams-react/.env.selfhosted` holds the live site's addresses; run `npm run build:selfhosted` ([dual-deployment-environment-plan.md](dual-deployment-environment-plan.md) Step 5).
- [ ] In `backend/`, run `composer install --no-dev` so `vendor/` is complete.

### A2. Database

Choose one.

**Fresh start (recommended when there is no live data to keep).**

1. Create an empty database on the host.
2. In a copy of `backend/api/migrations/SetupDB.sql`, delete the `CREATE DATABASE` line and change `USE ams_db;` to your database name. **Never import it over a database that holds data: it drops tables.**
3. Import the copy in Adminer (UTF-8). Do not import any file from `seeds/`.
4. Run this once, so older migration files are never replayed:

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (id INT AUTO_INCREMENT PRIMARY KEY, migration_name VARCHAR(255) NOT NULL UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
INSERT IGNORE INTO schema_migrations (migration_name) VALUES
('2026_10_add_reference_norm_and_tables.sql'),
('2026_10_announcement_attachment.sql'),
('2026_10_chat_and_signature_columns.sql'),
('2026_10_checkout_payment_intent.sql'),
('2026_10_defense_gaps.sql'),
('2026_10_deployed_server_sync.sql'),
('2026_10_drop_legacy_document_columns.sql'),
('2026_10_fix_notification_encoding.sql'),
('2026_10_guest_chat_and_split_payment.sql'),
('2026_10_house_rules.sql'),
('2026_10_house_rules_translations.sql'),
('2026_10_missing_columns_sync.sql'),
('2026_10_panelist_gaps.sql'),
('2026_10_parking_slot_guards_orphan_cleanup.sql'),
('2026_10_password_resets_used.sql'),
('2026_10_payment_transactions_and_banks.sql'),
('2026_10_prod_schema_repair.sql'),
('2026_10_qrph_payment_settings.sql'),
('2026_10_rate_limits_and_rent_horizon.sql'),
('2026_10_rent_wording.sql'),
('2026_10_restore_application_requirements.sql'),
('2026_10_room_archiving.sql'),
('2026_10_server_database_update.sql'),
('2026_10_settings_key_cleanup.sql'),
('2026_11_workstream.sql');
```

**Keep existing live data.** Do not run migration files one by one in Adminer: some use syntax MySQL 8 rejects and some change data. Upgrade a copy on your computer instead:

1. Export the live database in Adminer. Keep that file untouched.
2. Import it into a new local database (for example `ams_upgrade`).
3. Set `DB_NAME` in your local `backend/config.env.php` to `ams_upgrade`, run `C:\xampp\php\php.exe backend\cron\migrate.php` (every line `[SUCCESS]` or `[SKIPPED]`), then set `DB_NAME` back.
4. Compare the number of invoices and payments with the live export (§1 warns that 7 payment rows can be lost).
5. Close the site, export `ams_upgrade`, and import it into an empty database on the host. Point `config.env.php` at it; the old database stays as the way back.

### A3. Admin account (before anyone can reach the site)

`admin@gmail.com` / `admin123` is public in the code. Use the admin recovery block of [operations_playbook.md](operations_playbook.md#the-admin-cannot-sign-in) to make a password hash, then run in Adminer:

```sql
SET @email = 'owner@example.com';
SET @hash  = '$2y$10$replace.with.the.whole.line.you.copied';
UPDATE users SET email_address = @email, password = @hash WHERE email_address = 'admin@gmail.com' AND role = 'admin';
DELETE FROM sessions;
```

Sign in, then add a second admin (Users) as your spare. In **Payment Options** set the mode to **Manual only** (playbook, Online payments).

### A4. Files

- [ ] Upload `backend/` (with `vendor/`) and the built `ams-react/dist/`, **and nothing else from the project folder**. Never upload database dumps (`*.sql` copies), `.db-snapshots/`, `.git/`, `docs/`, `tests/`, `TASK*.md`, `node_modules/`, `websocket-server/.env`, the contents of `backend/logs/` or your local `config.env.php`: a web server that can see them will serve them.
- [ ] Create `backend/config.env.php` on the host from `config.env.example.php`: real `DB_*`, `APP_ENV` = `production`, `DEPLOYMENT_TARGET` = `selfhosted`, a `DEPLOYMENT_ID`, `APP_URL`, `ALLOWED_ORIGINS`.
- [ ] `backend/uploads/` is writable and keeps its `.htaccess`; `backend/logs/` keeps its `.htaccess`.

### A5. Checks that replace `check_environment.php`

- [ ] `https://your-site/.../backend/logs/queue_drain.log` and `.../backend/config.env.php` show no content (403, 404 or an empty page). `.../.git/config`, `.../.db-snapshots/` and `.../TASK.md` give 404.
- [ ] In `backend/uploads/`, folders are 755 and files 644, owned by the web server's account.
- [ ] A wrong request shows no file paths or SQL (production mode).
- [ ] Upload a profile picture and see it again.
- [ ] Dashboard → **Data health** reports no problems.
- [ ] The site opens over `https`, from a phone on mobile data.

### A6. Without a scheduler

- Daily reminders, rent bills, expiry and the data check run on the first signed-in visit of each day.
- Email: set sending to immediate (playbook, "send-immediately"), then do §6 in Settings.
- Online payments: use **Check with PayMongo** when a bill stays open.
- Backups: nothing does them for you. Follow the monthly routine in the playbook, weekly while the system is new.
- Chat's live updates need the Node server; most file-upload hosts cannot run it. Messages still save and show on refresh.

Then do §6 (email), the §7 items that need no command line, and §8.

---

# Command-line host

The numbered steps below need command-line access.

## 0. Before touching prod
- [ ] Push `main` (CI green: lint, tests, build, API suite, schema job).
- [ ] Adminer export of the prod `ams_db` (full dump) and a copy of `uploads/`, `room_images/`, `config.env.php`. Keep it until step 8 passes.

## 1. Migrate (row 84)
Prod's `invoices` rows can be lost by an earlier migration, so confirm the dump from step 0 contains the 7 payment rows first.

```bash
php backend/cron/migrate.php
```

Pass: every line `[SUCCESS]` or `[SKIPPED] ... already applied`; no `[ERROR]`. Rehearsal (schema built from the commit before the workstream, 46 tables): all 24 files ran, 25 rows in `schema_migrations`, no errors.

## 2. MySQL 8 check of `reference_norm` (row 86)
```sql
SHOW CREATE TABLE invoices;                         -- reference_norm ... GENERATED ALWAYS AS (...) STORED, KEY idx_invoices_reference_norm
SELECT payment_reference, reference_norm FROM invoices WHERE payment_reference IS NOT NULL LIMIT 5;
```
Pass: the column exists, is STORED, and `reference_norm` equals the reference with spaces, dashes, tabs and line breaks removed. On MariaDB it reads `nullif(ucase(replace(...)),'')`; MySQL 8 prints `upper(...)`, which is the same thing.

## 3. Reset and demo seed (row 85)
Only if the manager wants the demo data on prod. Order (rehearsed on a seeded scratch DB):

1. `seed_prod_demo_reset.sql`: prints `Demo data removed.`
2. `prod_wipe_operational.sql` (local, gitignored; it has `USE ams_db`): prints `AFTER 1 0 0 0 0 0` (users kept, billing/tenancy empty, no room occupied).
3. `seed_demo_full.sql`: prints `demo data loaded 16 100 91` (16 demo accounts, 100 invoices, 91 payments). It needs one admin and 12 vacant unarchived rooms. Running it twice stops at the guard with `Duplicate entry '1' for key 'PRIMARY'` and writes nothing.

Always `mysql --default-character-set=utf8mb4` (or Adminer), never the Windows client default.

## 4. Config cleanup (row 88)
- [ ] `SELECT setting_value FROM system_settings WHERE setting_key='parking_monthly_fee';` is `301`.
- [ ] Rotate the SMTP (Gmail app) password, then put the new one in Settings → Notifications.
- [ ] Delete `test.txt` (it was in the prod dump).
- [ ] `config.env.php` on the host: `APP_ENV=production`, `APP_URL`, `ALLOWED_ORIGINS`, `DEPLOYMENT_TARGET`, `DEPLOYMENT_ID`, real `DB_USER`/`DB_PASS` (not root).

## 5. Backups (row 87)
Follow [backup_and_restore.md](backup_and_restore.md) §2-§4, then the drill in §5. Rehearsal on dev `ams_db` (52 tables, 18 users, 115 invoices): dump 0 s, 47 KB gzipped, restore 6 s, row counts and table count equal. Fill in the §7 checklist and the "Last restore drill tested" line with the prod result (date, by whom, result).

## 6. Email and SMS (rows 191, 89)
Code is done: `forgot_password.php` emails the reset link and never returns a token (the old `dev_token` text was removed from the docs on 2026-11-21). What is left is host configuration:
- [ ] Settings → Notifications: email driver `smtp`, host, port, username, app password, from address; email switch ON (this also lets guest chat links be emailed, row 89).
- [ ] Send the test notification from Settings; check `notification_log` shows `sent`, not `skipped`.
- [ ] Forgot password for a real inbox: the mail arrives, the link opens `/reset-password?token=...`, the response body has no token.
- [ ] Guest chat: from an inquiry with an email, request the resume link; it arrives.
- [ ] SMS: Semaphore key and credits, sender name `AMS` approved, `sms_sender_approved` set, one verified live send.
- [ ] Scheduled jobs (command-line hosts): "AMS Notification Queue" (`backend/cron/run_queue.bat`) every minute, `daily_sweep.php` daily, `reconcile_payments.php` every 15 minutes. The Dashboard Data health card warns when one stops.

## 7. Go-live checklist (row 200)
- [ ] `php backend/cron/check_environment.php --claim`: `OK`. In production it now also warns about: email driver `log`, empty SMTP fields, email switch off, SMS on without a key, `parking_monthly_fee` not 301, the seeded `admin@gmail.com` still present, a stray `test.txt`.
- [ ] Read the `error_log=` line of that check (SPRINT 235, panel audit R-07): a blank path in production means PHP errors go to the web server log, so confirm you can open it, or set `error_log` in php.ini. Set the chat server `DB_TIME_ZONE` equal to `APP_TIMEZONE` (D-07).
- [ ] PHP version on the host matches the docs (the host runs Apache PHP 8.5; docs say 8.0 locally, 8.2 in CI): update the docs to the real version, or confirm `phpinfo` and run the API suite there.
- [ ] Replace `admin@gmail.com` with the real owner account (Add admin, log in as it, archive the seed one). Admin currently skips the device login code: decide to keep or remove (SPRINT 145, security_audit A-1).
- [ ] PayMongo live keys and webhook secret in Settings; webhook URL registered in the PayMongo dashboard. The **Live** option in Settings → Payments is switched off in the code (`PaymentsPanel.jsx`): turning it on needs a developer change and PayMongo business verification. Until then use the receipt-upload channels.
- [ ] Outside-network test from a phone on mobile data: login, a room page, a chat message.
- [ ] ₱1 test payment end to end (checkout, webhook, invoice paid, receipt), then refund or record it.
- [ ] Watch `backend/logs/` and the PHP error log for a day.

## 8. After it passes
Move rows 84-89, 191 and 200 to Done in `SPRINT.md` with the date, tick the §7 boxes in `backup_and_restore.md`, and update `docs/planning/todo.md`.
