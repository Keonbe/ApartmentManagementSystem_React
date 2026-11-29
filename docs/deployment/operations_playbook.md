# AMS — Operations playbook: "this happened, do this"

For whoever runs AMS without a developer. Written for a host with **Adminer and file upload only** (no command line). Setting a server up for the first time is in [go_live_runbook.md](go_live_runbook.md); backups in [backup_and_restore.md](backup_and_restore.md).

## Before you change the database

1. Try the page first. Everything in a "In the app" row keeps the records, the notices and the activity log consistent. Editing the database does none of that.
2. **Export the database in Adminer before running any SQL here.**
3. Run one block at a time, with the values at the top changed. Each block only changes a row that is still in the expected state; if Adminer reports 0 affected rows, stop and find out why.
4. Afterwards open the Dashboard and check **Data health**.

## After updating the system

An update that changes sign-in signs everyone out once. They sign in again; a tenant may be asked for a new emailed code.

## Every month

- Dashboard → **Data health**: handle anything listed.
- Adminer → export the whole database; download `uploads/`, `room_images/` and `site_assets/`. Keep a copy away from the host.
- Keep `config.env.php` in a password manager.

## Sign-in and accounts

| What happened | In the app | What is refused, and why |
|---|---|---|
| A tenant forgot their password | **Forgot password** on the sign-in page, or Users → key icon | Needs working email for the link; the key icon always works |
| A tenant is locked after failed sign-ins | Users → unlock icon (or wait 15 minutes) | The icon shows only while the account is locked |
| A tenant gets no sign-in code or verification email | Settings → Sign-in & Verification: turn the code off for that account, or for everyone | Turning checks off makes accounts easier to take over; turn them back on when email works |
| The admin wants a different sign-in email | Account Settings → change the email and enter the current password | A wrong password counts toward the sign-in lock |
| Someone left and should not sign in | Users → archive | A tenant with an active rental is archived from Tenants first |
| A former tenant asks for their data to be erased | Users → archived → Anonymize | Irreversible; billing and contract records are kept |

### The admin cannot sign in

Try in this order.

1. **Forgot password.** The link goes to the admin's own inbox, lasts 30 minutes and works once. Needs email set up.
2. **The second admin account** (keep one): Users → key icon on the locked-out admin.
3. **Adminer.** On your own computer (XAMPP), run this, type the new password (8 characters or more, mixed) and press Enter:

   ```text
   C:\xampp\php\php.exe -r "echo password_hash(trim(fgets(STDIN)), PASSWORD_BCRYPT), PHP_EOL;"
   ```

   Copy the line starting `$2y$` and run in Adminer:

```sql
-- admin-recovery
SET @email = 'owner@example.com';
SET @hash  = '$2y$10$replace.with.the.whole.line.you.copied';
UPDATE users SET password = @hash WHERE email_address = @email AND role = 'admin' AND is_archived = 0;
DELETE s FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email_address = @email;
DELETE FROM login_attempts WHERE email = @email;
```

## Units and tenants

| What happened | In the app | What is refused, and why |
|---|---|---|
| A unit reads occupied or reserved but nobody is in it | Units → open it → **Mark Vacant** | Refused while an application, rent or hold uses it; the message names it |
| A unit's rent includes the extra-person charge | Units → open it → **Set Base Rent** | Only where Data health lists it. If that figure really is the base rate, leave it |
| A tenant is in the wrong unit | Tenants → Transfer | The new unit must be free |
| A tenant was moved out or archived by mistake | Tenants → Archived → **Restore Tenant** | Refused once the deposit was paid back (see below) |
| A move-out was cancelled but others had applied for the unit | Their applications stay pending and cannot be approved while the tenant is there: tell them, or reject with a reason | The unit is not free |
| An application was rejected or cancelled by mistake | The tenant applies again | A closed application is not reopened, so the history stays true |
| An application is stuck in a status with no button | Check its bills and deposit first; use the move-in, move-out or cancel action that matches | Do not edit `rent_applications.status`: billing, deposit and unit all hang on it |
| A tenant has no contract (Data health) | Contracts → create or renew, or record the move-out | |

### A contract that is not linked to its tenant

Only when the contract exists but Data health says the tenant has none. Find the pair:

```sql
-- unlinked-contracts
SELECT c.id AS contract_id, c.lease_start, c.lease_end, c.deposit_amount, c.status
FROM lease_contracts c WHERE c.rent_application_id IS NULL;
SELECT id AS application_id, first_name, last_name, room_name, monthly_rent, status
FROM rent_applications WHERE status IN ('Approved', 'active', 'pending-move-out')
  AND id NOT IN (SELECT rent_application_id FROM lease_contracts WHERE rent_application_id IS NOT NULL);
```

Link only when you are certain from the paper contract:

```sql
-- link-contract
SET @contract = 'replace-with-contract-id';
SET @application = 0;
UPDATE lease_contracts SET rent_application_id = @application
WHERE id = @contract AND rent_application_id IS NULL;
```

## Bills and payments

| What happened | In the app | What is refused, and why |
|---|---|---|
| A bill has a wrong amount or due date | Payments → tenant → **Adjust invoice** (reason required) | The new total must stay above what is already paid |
| A bill should not exist | Payments → tenant → **Cancel bill** | Only with nothing paid, no deposit, not an advance payment |
| A payment was recorded wrongly | Payments → payment history → void | Online, bundled, advance and deposit payments cannot be voided; use a refund |
| A late fee should be removed | Adjust invoice → late fee 0 | It stays off |
| A tenant paid online but the bill is still open | Payments → **Check with PayMongo** | Never record it by hand first: that counts the money twice if the check then finds it |
| A service, repair, parking or utility charge was not billed | Post it from that page (repair: switch *Tenant Responsible* off and on) | Needs an active rental |
| A cancelled rent bill came back | A month that has not started is billed again at the current rent. Fix the rent, or create the correct bill first | |

### Writing off the rest of a part-paid bill

No button exists. This closes the bill at what was received and records why. It works only when the rent line is at least as large as the amount written off.

```sql
-- write-off
SET @bill   = 'INV-000000-REPLACE';
SET @reason = 'Written off: agreed with the owner';
SET @admin  = (SELECT id FROM users WHERE role = 'admin' AND is_archived = 0 ORDER BY id LIMIT 1);
START TRANSACTION;
INSERT INTO invoice_adjustments (invoice_id, admin_id, reason, old_total, new_total, changes)
SELECT id, @admin, @reason, total_amount, amount_paid, JSON_OBJECT('base_rent', JSON_ARRAY(base_rent, base_rent - (total_amount - amount_paid)))
FROM invoices WHERE id = @bill AND status IN ('pending', 'overdue') AND amount_paid > 0 AND base_rent >= total_amount - amount_paid;
-- base_rent first: it needs the old total.
UPDATE invoices SET base_rent = base_rent - (total_amount - amount_paid), total_amount = amount_paid, status = 'paid', paid_at = NOW()
WHERE id = @bill AND status IN ('pending', 'overdue') AND amount_paid > 0 AND base_rent >= total_amount - amount_paid;
COMMIT;
```

## Deposits and refunds

| What happened | In the app | What is refused, and why |
|---|---|---|
| A refund is waiting | Refunds → approve, reject, ask for details, or record the payout | A payout needs the method, reference and proof (cash excepted) |
| A deposit deduction was wrong before payout | Reject the request and settle again, or adjust the approved amount | |
| A refund was marked paid but **the money was never sent** | No button | See below |
| The money was sent and the figure was wrong | Settle the difference with the tenant and note it; leave the record | The record shows what was actually paid |

### Reopening a deposit refund that was never actually paid

Only for a hand payout (not a PayMongo one).

```sql
-- reopen-refund
SET @refund = 0;
SET @admin  = (SELECT id FROM users WHERE role = 'admin' AND is_archived = 0 ORDER BY id LIMIT 1);
START TRANSACTION;
INSERT INTO refund_request_events (refund_request_id, actor_id, actor_role, action, message)
SELECT id, @admin, 'admin', 'approve', 'Correction: marked paid by mistake, no money was sent'
FROM refund_requests WHERE id = @refund AND type = 'deposit' AND status = 'Refunded' AND gateway_refund_id IS NULL;
UPDATE refund_requests SET status = 'Approved', payout_method = NULL, payout_reference = NULL, payout_proof_path = NULL, refunded_at = NULL
WHERE id = @refund AND type = 'deposit' AND status = 'Refunded' AND gateway_refund_id IS NULL;
UPDATE lease_contracts c JOIN refund_requests r ON r.rent_application_id = c.rent_application_id
SET c.deposit_status = 'Refund Pending'
WHERE r.id = @refund AND r.status = 'Approved' AND c.deposit_status = 'Refunded';
COMMIT;
```

Then pay it from Refunds as usual.

## Messages

| What happened | In the app | What is refused, and why |
|---|---|---|
| You need to write to a tenant who never wrote | Messages → **New message** | Archived accounts cannot receive messages |
| A form says a value is too long or invalid | Shorten or correct it | The database refuses values that do not fit instead of cutting them |

## Online payments

AMS goes live with **receipt uploads and desk payments**. In **Payment Options**, keep the mode on **Manual only**; tenants then see no "Sandbox" channel.

### Turning on PayMongo Live later

Nothing has ever run against the real PayMongo service, and the **Live** option is locked in the code. It needs, in order:

1. PayMongo's business verification, and the live secret key and webhook secret.
2. A developer: unlock Live in `PaymentsPanel.jsx`, replace the "Sandbox" labels (channels, `payment_method`, receipts), register the webhook, and check the refund fields and event names against PayMongo's current documentation.
3. A real small payment and its refund, checked in both AMS and PayMongo, before tenants are told.

Do not just paste a live key into the sandbox fields: payments would be real while every screen says "Sandbox".

## Dates to watch

| When | What |
|---|---|
| Before 2027-01-01, and at every new NHSB resolution | Other Settings → Rental: under rent control, update the percentage, the rent limit and the end date. After the end date the old cap keeps applying until you do. Then open the contract template editor and save it again, so contracts carry the current clauses |
| Yearly | Renew the domain and hosting; check the Gmail app password still sends |

## Email, SMS and scheduled work

| What happened | Do this |
|---|---|
| No email arrives | Settings → Notifications: driver `smtp`, correct app password, email switch on; send the test message and read the notification log |
| Gmail stopped working | Create a new app password in the Google account and save it in Settings |
| SMS stopped | Check Semaphore credits and the sender name approval |
| Dashboard says **Daily clean-up** is not running | It runs on the first signed-in visit of each day. Press *Check again*. If it stays, read the PHP error log on the host |
| Dashboard says **Email and SMS sending** is not running | The host has no scheduler, so switch sending to immediate (below). Pages that send a message then take a little longer |

```sql
-- send-immediately
INSERT INTO system_settings (setting_key, setting_value) VALUES ('notifications_dispatch_mode', 'sync')
ON DUPLICATE KEY UPDATE setting_value = 'sync';
```

Messages already waiting in the queue are not sent by this. To see them: `SELECT COUNT(*) FROM notification_queue WHERE status = 'pending';`

## The server

| What happened | Do this |
|---|---|
| The whole site shows errors | Check the host is up and the database password in `config.env.php` is right; read the PHP error log |
| Something was deleted or broken badly | Restore the last export, following [backup_and_restore.md](backup_and_restore.md) §4; re-enter what happened since |
| The disk is filling | Look at `backend/logs/` and the host's own PHP error log; delete old `*.log.1` files |
| Chat is not live | The chat server (Node) is a separate process; without it messages still save and appear on refresh |
