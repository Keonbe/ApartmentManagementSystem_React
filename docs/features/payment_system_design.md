# Modular Payment System — Design Document

> **Stack context:** React 19 + Vite 8 → PHP 8 (XAMPP) → MySQL/MariaDB  
> **Core Principle:** Admin-controlled channel activation. One toggle decides whether the tenant sees sandbox (PayMongo) options, manual options, or both.  
> **Last Updated:** 2026-11-23

---

## 1. Overview

The payment system is **modular** — each payment channel is an independent unit that can be enabled or disabled by the admin without code changes. Channels are grouped into two families:

The Pay Bills advance-rent preview keeps a detailed date-range row for one month. When multiple months are selected, it consolidates them into one row showing the covered range and total; an equal monthly rent is additionally expressed as a per-month multiplier.

| Family | Provider | Requires Internet Gateway? | Status |
|---|---|---|---|
| **Sandbox (Experimental)** | PayMongo Test Mode | Yes — PayMongo API | 🔧 New |
| **Manual** | Self-service upload | No | ✅ Exists |
| **In-Person** | Walk-in / office visit | No | 📋 New |

The admin picks which family is active (or enables both). Within each family, individual channels can be toggled.

---

## 2. Channel Inventory

### 2.1 Sandbox Channels (PayMongo Test Mode)

These channels use [PayMongo's Checkout / Payment Intent API](https://developers.paymongo.com/reference) in **test/sandbox mode**. No real money moves. The tenant is redirected to PayMongo's hosted checkout page, and a webhook confirms the result.

| Channel | PayMongo Source Type | Payment Flow | Notes |
|---|---|---|---|
| **Bank Transfer** | `bank_transfer` | Redirect → PayMongo checkout → webhook callback | Supported banks: BPI, UnionBank, etc. |
| **GCash** | `gcash` | Redirect → GCash authorization → webhook callback | Mobile wallet |
| **QR Ph** | `qrph` | Redirect → QR code display → scan & pay → webhook callback | InstaPay / PESONet QR standard |
| **Maya** | `paymaya` | Redirect → Maya authorization → webhook callback | Formerly PayMaya |

All four follow the same integration pattern (see §4).

### 2.2 Manual Channels (Existing)

These are already implemented and working.

| Channel | Tenant Action | Admin Action | Key Files |
|---|---|---|---|
| **Manual GCash** | Upload proof screenshot + 13-digit reference number (Pay Bills continues to the upload page for QR Ph, GCash and bank, 2026-11-07) | Verify proof → approve payment | `upload_payment_proof.php`, `PayBills.jsx` → `PaymentUpload.jsx` |
| **Manual Bank Transfer** | Upload deposit slip/screenshot + reference number | Verify proof → approve payment | Same files as above |

Bank transfer references accept numeric, alphabetic or mixed alphanumeric trace/transaction IDs up to 55 characters; unlike GCash, they are not required to contain letters. The upload form's originating-bank dropdown uses explicit light/dark colors for both the select and its options.

Current flow:

```mermaid
flowchart TD
    A[Tenant selects method] --> B[Upload proof image + reference]
    B --> C[Status: pending-verification]
    C --> D[Admin reviews in AdminPayments]
    D -->|Approve| E[Status: paid]
    D -->|Reject| F[Status: pending - retry]
```

### 2.3 In-Person Channel (New)

| Channel | Tenant Action | Admin Action |
|---|---|---|
| **In-Person Payment** | Request a payment schedule (date + time slot) | Accept/reject schedule → record cash payment on visit |

This channel is for tenants who pay at the admin office with cash. It adds a **scheduling step** so the admin knows when to expect the tenant.

If cash has already been physically received at the desk, an admin may record a single cash payment against an open `pending`, `unpaid`, or `overdue` invoice without a tenant schedule or reference number. Online payments continue to require tenant submission/proof or an online payment attempt; the admin cannot clear a `processing` checkout.

In Admin Payments, the tenant sidebar defaults to Latest Bill, sorting tenants by the newest active invoice's creation timestamp first. Tenants without an active invoice sort last; Due ↑ and Due ↓ remain available as separate options.

The billing-details column stays empty until the admin explicitly selects a tenant. On first load it shows an instructional placeholder instead of opening the first tenant's account; an explicit selection is preserved during refreshes when that tenant is still present.
The no-selection placeholder is scoped to the right billing column; summary metrics, the reminder alert, tenant sidebar and payment dashboard stay visible.
The payment confirmation modal also requires a current tenant selection, so stale modal state cannot dereference a missing tenant.
For a QR Ph proof under review, Admin Payments offers the supported GCash and Bank Transfer recording methods and prompts the admin to choose the route the funds arrived through; the API does not store a distinct QR Ph transaction method. Non-cash desk payments require a transaction reference, while cash at the desk does not.

Admin Payments' summary cards and Collections tab share date presets and a custom range (up to three years). The range is based on invoice issue dates: collected and billed totals use the income summary, while open-bill, overdue and verification rows show the current state of invoices issued in that range. The security deposit ledger keeps its own all-time view; each deduction's label, reason and amount is shown in the same tenant row under a dedicated Deductions column.

---

## 3. Admin Configuration

### 3.0 Late fee (2026-11-14)

Settings → Payment Options → Overdue & Eviction Policy has a **Charge a late fee** switch (`late_fee_enabled`, off by default: the manager charges none), a type (`late_fee_type`: `flat` amount or `percent` of the unpaid bill) and an amount (`late_fee_value`; a percentage is capped at 5%, `LATE_FEE_MAX_PERCENT`). `promote_overdue_invoices()` adds one fee per invoice when it becomes overdue and never to advance-rent invoices. The new-contract preview in Admin → Contracts quotes the fee in force, or says no late fee is charged; the contract template itself has no late-fee clause.

### 3.1 Settings Model

Payment channel settings live in the existing `system_settings` table (same pattern as service toggles in `AdminServicePage.jsx`).

```sql
-- No new table needed. Uses existing system_settings key-value store.
-- Keys follow the pattern: payment_channel_<channel_id>

-- Example rows:
-- ('payment_mode',             'manual')        -- 'manual' | 'sandbox' | 'both'
-- ('payment_sandbox_enabled',  '0')             -- master sandbox kill switch
-- ('payment_ch_gcash_sandbox', '1')             -- individual channel toggles
-- ('payment_ch_bank_sandbox',  '1')
-- ('payment_ch_qrph',         '1')
-- ('payment_ch_maya',         '1')
-- ('payment_ch_gcash_manual', '1')
-- ('payment_ch_bank_manual',  '1')
-- ('payment_ch_in_person',    '1')
-- ('paymongo_secret_key',     'sk_test_...')    -- sandbox API key (encrypted)
-- ('paymongo_public_key',     'pk_test_...')    -- sandbox public key
```

### 3.2 Admin UI — Payment Settings Panel

A new section inside the existing admin settings page (or a dedicated tab):

```
┌─────────────────────────────────────────────────────┐
│  💳 Payment Channels                                │
│                                                     │
│  Mode: ○ Manual Only  ○ Sandbox Only  ● Both        │
│                                                     │
│  ── Sandbox (PayMongo Test Mode) ──────────────── │
│  [✓] Bank Transfer (sandbox)                        │
│  [✓] GCash (sandbox)                                │
│  [✓] QR Ph (sandbox)                                │
│  [ ] Maya (sandbox)                  ← disabled     │
│                                                     │
│  ── Manual ─────────────────────────────────────── │
│  [✓] GCash (proof upload)           ← already done  │
│  [✓] Bank Transfer (proof upload)   ← already done  │
│                                                     │
│  ── In-Person ─────────────────────────────────── │
│  [✓] In-Person Payment (scheduled)                  │
│                                                     │
│  PayMongo API Keys (sandbox):                       │
│  Secret Key: [sk_test_•••••••••••••]                │
│  Public Key: [pk_test_•••••••••••••]                │
│                                                     │
│  [Save Changes]                                     │
└─────────────────────────────────────────────────────┘
```

### 3.3 Tenant-Side Channel Resolution

When `PayBills.jsx` loads, it fetches active channels:

```
GET /get_payment_channels.php → returns only enabled channels for the current mode

Response:
{
  "success": true,
  "channels": [
    { "id": "gcash_sandbox",  "label": "GCash",          "family": "sandbox", "icon": "gcash" },
    { "id": "bank_sandbox",   "label": "Bank Transfer",   "family": "sandbox", "icon": "bank" },
    { "id": "qrph",           "label": "QR Ph",           "family": "sandbox", "icon": "qr" },
    { "id": "gcash_manual",   "label": "GCash (Manual)",   "family": "manual",  "icon": "gcash" },
    { "id": "bank_manual",    "label": "Bank Transfer (Manual)", "family": "manual", "icon": "bank" },
    { "id": "in_person",      "label": "In-Person Payment", "family": "in_person", "icon": "cash" }
  ]
}
```

The `paymentMethods` array in `PayBills.jsx` (line 60-64) currently hardcodes three options. This will be replaced with the dynamic list from the API.

---

## 4. PayMongo Sandbox Integration

### 4.1 Flow (All Sandbox Channels)

All four sandbox channels follow the same PayMongo Checkout Session pattern:

```mermaid
sequenceDiagram
    autonumber
    actor Tenant
    participant Backend as PHP Backend
    participant PayMongo as PayMongo (Sandbox)

    Tenant->>Backend: Select "GCash / Bank / QR Ph / Maya (sandbox)"
    Backend->>PayMongo: POST /v1/checkout_sessions
    PayMongo-->>Backend: Return { checkout_url, id }
    Backend-->>Tenant: Redirect to checkout_url
    Tenant->>PayMongo: Completes test payment on PayMongo checkout page
    PayMongo-->>Backend: Webhook: checkout_session.payment.paid
    Backend->>Backend: Update invoice status = 'paid' & log_activity
    PayMongo-->>Tenant: Redirect back to /pay-bills (success_url)
```

### 4.2 Backend Endpoints

| Endpoint | Method | Purpose |
|---|---|---|
| `create_checkout_session.php` | POST | Create PayMongo checkout session; return `checkout_url` |
| `paymongo_webhook.php` | POST | Receive PayMongo webhook events; update invoice status |
| `get_payment_channels.php` | GET | Return enabled channels based on `system_settings` |

#### `create_checkout_session.php` — Pseudocode

```php
// Input: invoice_id, channel (gcash|bank_transfer|qrph|paymaya)
// 1. Fetch invoice from DB (amount, description, tenant info) and JOIN users table (using email_address)
// 2. Build PayMongo Checkout Session request:
//    - line_items: [{ amount: invoice_total * 100, currency: 'PHP', name: 'Invoice #INV-xxx' }]
//    - payment_method_types: map frontend channel to valid PayMongo types (e.g. 'gcash', 'paymaya', 'qrph', 'dob', 'card')
//    - success_url: passed dynamically from frontend (e.g. /pay-bills?status=success&invoice_id=…)
//    - cancel_url: passed dynamically from frontend (e.g. /pay-bills?status=cancelled&invoice_id=…)
//    - metadata: { invoice_id, user_id }
// 3. cURL POST to https://api.paymongo.com/v1/checkout_sessions (SSL verify disabled for localhost)
// 4. Store checkout_session_id in invoices table (new column)
// 5. Return checkout_url to frontend
```

#### `paymongo_webhook.php` — Pseudocode

```php
// 1. Read raw POST body
// 2. Verify webhook signature (paymongo-signature header)
// 3. Parse event type:
//    - 'checkout_session.payment.paid' → mark invoice as 'paid', set paid_at = NOW()
//    - 'payment.failed' → mark invoice as 'payment-failed'
// 4. Extract invoice_id from metadata
// 5. Update invoices table
// 6. log_activity()
```

**Settlement rules (2026-11-18).** The paid event passes the amount PayMongo collected into `settle_payment_key()`; `settle_invoice()` re-checks it against the balance under the invoice row lock, so a late fee or part-payment that landed after the webhook's first check is refused and the money becomes a refund request, not a `paid` bill for less than it costs. `settle_invoice()` returns `ok: true` as soon as the payment is committed: the tenant notice, queue updates and the follow-up rent invoices run afterwards and a failure there is only logged (it used to return `ok: false`, and the webhook then opened a refund for money that was applied). A group payment (`ADV-` / `BND-`) settles in **one transaction** (`settle_invoice_apply()` per month inside `settle_payment_key()`, 2026-11-19): all months are paid or none, so a failing month leaves nothing applied and the webhook's refund request covers the whole collected amount; the receipts, queue updates and notices run per month after the commit. A bill with an open checkout (`processing`) takes no proof upload (409).

### 4.3 PayMongo API Keys

- **Test Secret Key:** `sk_test_...` — used server-side in PHP (never exposed to frontend)
- **Test Public Key:** `pk_test_...` — used if client-side PayMongo.js is needed (optional)
- Stored in `system_settings` table, only readable by admin endpoints
- In production: swap to live keys (`sk_live_...`) — **no code changes needed**

### 4.4a Reconciliation with PayMongo (2026-11-20)

A paid checkout whose webhook never arrived would leave the bill open and let the overdue or unpaid-window sweep void or fine a tenant who did pay. `paymongo_process_checkout_event()` (`paymongo_gateway.php`) is the one place a checkout event is applied; `paymongo_webhook.php` calls it, and so does `reconcile_gateway_payments()`, which retrieves the checkout sessions of open online payments from PayMongo and applies the paid ones. It runs before the overdue sweep and the unpaid-window sweep (`reconcile_lapsing_checkouts()` in `config.php`), from `backend/cron/reconcile_payments.php`, and on demand from Admin → Payments → "Check with PayMongo" (`reconcile_gateway_payments.php`). Reports → Collections has a "By channel (pesos)" table that splits each method into Online and Front desk.

### 4.4 Database Changes

```sql
-- Add to invoices table (migration pattern: ADD COLUMN IF NOT EXISTS)
ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS checkout_session_id VARCHAR(100) DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS payment_gateway VARCHAR(50) DEFAULT NULL;

-- checkout_session_id: PayMongo session ID for tracking
-- payment_gateway: 'paymongo_sandbox' | 'manual' | 'in_person' | NULL (legacy)
```

---

## 5. In-Person Payment Flow

### 5.1 Tenant Flow

```
1. Tenant selects "In-Person Payment" on /pay-bills
2. Tenant picks a preferred date + time slot:
   ┌──────────────────────────────────┐
   │  Schedule In-Person Payment      │
   │                                  │
   │  Date:  [Aug 28, 2026      ▾]   │
   │  Time:  ○ Morning (9am–12pm)    │
   │         ● Afternoon (1pm–5pm)   │
   │                                  │
   │  [Request Schedule]              │
   └──────────────────────────────────┘
3. Invoice status → 'scheduled'
4. Admin sees scheduled visit in AdminPayments
```

### 5.2 Admin Flow

```
1. Admin sees "Scheduled Payments" tab/section in AdminPayments
2. On the scheduled date, tenant visits office
3. Admin opens invoice → clicks "Record Cash Payment"
4. Existing record_payment_admin.php flow handles the rest
5. Invoice status → 'paid', payment_method → 'In-Person Cash'
```

### 5.3 Database Changes

```sql
ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS scheduled_date DATE DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS scheduled_time_slot VARCHAR(20) DEFAULT NULL;

-- scheduled_time_slot values: 'morning' | 'afternoon'
-- Only populated when payment channel is 'in_person'
```

---

## 6. File Map — New & Modified

### New Files

| File | Purpose |
|---|---|
| `backend/api/create_checkout_session.php` | Create PayMongo checkout session |
| `backend/api/paymongo_webhook.php` | Handle PayMongo webhook callbacks |
| `backend/api/get_payment_channels.php` | Return enabled payment channels |
| `backend/api/schedule_payment.php` | Schedule in-person payment visit |
| `backend/api/migrations/payment_channels.sql` | New columns for `invoices` |

### Modified Files

| File | Changes |
|---|---|
| `PayBills.jsx` | Replace hardcoded `paymentMethods` array with dynamic fetch; add sandbox redirect flow + in-person scheduling UI |
| `AdminPayments.jsx` | Add "Scheduled Payments" section; show payment gateway info on receipts |
| `pay_bill.php` | Add `payment_gateway` field on update |
| `AdminServicePage.jsx` or Settings | New "Payment Channels" configuration panel |

### Unchanged Files (No Touch)

| File | Reason |
|---|---|
| `upload_payment_proof.php` | Manual flow works as-is |
| `record_payment_admin.php` | In-person reuses this endpoint |
| `axiosConfig.js` | No changes needed |

---

## 7. Invoice Status Lifecycle (Updated)

```mermaid
flowchart LR
    A([Invoice Created]) --> B[pending]
    
    B -->|Manual proof uploaded| C[pending-verification]
    C -->|Admin verifies| D[paid]
    
    B -->|In-person date set| E[scheduled]
    E -->|Admin records cash| D
    
    B -->|PayMongo checkout started| F[processing]
    F -->|Webhook payment.paid| D
    F -->|Payment failed| G[payment-failed]
    G -->|Retry payment| B
    
    B -->|Past due date| H[overdue]
    H -->|Tenant initiates payment| B
```

| Status | Meaning | Set By |
|---|---|---|
| `pending` | Invoice created, no action yet | System |
| `pending-verification` | Tenant uploaded proof (manual) | `pay_bill.php` / `upload_payment_proof.php` |
| `scheduled` | Tenant booked in-person visit | `schedule_payment.php` |
| `processing` | PayMongo checkout started | `create_checkout_session.php` |
| `paid` | Payment confirmed | Admin or PayMongo webhook |
| `payment-failed` | PayMongo payment failed | `paymongo_webhook.php` |
| `overdue` | Past due date, unpaid | `promote_overdue_invoices()` (daily sweep, and when a billing page or report is opened) |

---

## 8. Security Considerations

| Concern | Mitigation |
|---|---|
| PayMongo secret key exposure | Stored server-side only; never sent to frontend |
| Webhook spoofing | Verify `paymongo-signature` header using webhook secret |
| Double payment | The bill is claimed (`processing`) before a checkout session opens; the webhook handler is idempotent. A paid event for a bill that is already paid, including one paid at the desk after its checkout was released (no stored PayMongo payment id), opens one `online_payment` refund request per payment id instead of being dropped (2026-11-13, `paymongo_webhook.php`, test M3-74) |
| Sandbox → Production confusion | `payment_gateway` column tracks environment; admin UI clearly labels "TEST MODE" |
| API key storage | Keys in `system_settings` table, accessible only via admin-guarded endpoints |

---

## 9. Implementation Priority

| Phase | Scope | Depends On | Status |
|---|---|---|---|
| **Phase 1** | `get_payment_channels.php` + admin settings UI + dynamic `PayBills.jsx` | Existing `system_settings` infrastructure | ✅ Completed |
| **Phase 2** | In-person scheduling flow (new column + `schedule_payment.php` + UI) | Phase 1 | ✅ Completed |
| **Phase 3** | PayMongo sandbox integration (checkout session + webhook + all 4 channels) | Phase 1 + PayMongo test account | ✅ Completed |
| **Phase 4** | Production readiness (signature verification, error handling, locked live keys) | Phase 3 + PayMongo live approval | ✅ Completed (Live locked) |

---

## 10. PayMongo Quick Reference

| Item | Value |
|---|---|
| API Base URL | `https://api.paymongo.com/v1` |
| Auth | HTTP Basic Auth (secret key as username, empty password) |
| Checkout Session | `POST /v1/checkout_sessions` |
| Webhook Registration | PayMongo Dashboard → Webhooks → Add endpoint |
| Test Cards | `4343 4343 4343 4345` (Visa, always succeeds) |
| Test GCash | Auto-approved in sandbox |
| PHP HTTP Client | `cURL` (already available in XAMPP) |
| SDK | None needed — raw cURL is sufficient for this scale |

## Move-out settlement records (2026-11-14, SPRINT 73)

At a move-out clearance or a contract termination `settle_deposit()` works out deposit + interest − unpaid invoices − deductions, as before. `apply_deposit_to_invoices()` (`backend/config.php`) now writes that result to the ledger in the same transaction. No amount changed.

| Case | Before | Now |
|---|---|---|
| The deposit covers an unpaid invoice | Invoice `cancelled`, reason "Settled from deposit" | Invoice `paid`, `payment_method` `Security deposit`, with a `payment_transactions` row of that method (no reference, so it never reads as a reused reference) |
| The deposit covers part of an invoice | Invoice left open at its full amount, or cancelled when it was still `pending` | `amount_paid` raised by the part; the invoice stays open with the balance |
| Deductions (damage, utilities, notice rent) the deposit does not reach | Only in `balance_due`, a notification and the activity log | One invoice, `billing_period` `Move-out balance`, due `deposit_refund_days` after the clearance |
| Prepaid months not reached | Credits `refund-due`, one admin notified | Credits `refund-due` and held on an `advance` refund request that `end_tenancy()` opens |

- Order: the pool pays invoices oldest due date first, then deductions as notice rent, electricity, water, damage, other.
- Invariant (tested): after a clearance the open invoice balances add up to the reported `balance_due`.
- Reports: revenue is paid invoices' `total_amount − security_deposit`, so a bill paid from the deposit is counted once, when it is settled (the same pattern as `Advance credit`).
- Undo: `restore_tenant.php` → `reverse_deposit_application()` reopens those invoices, cancels the balance invoice and the automatic advance refund request; refused once the balance invoice has a payment.
- Limits: a former tenant cannot open Pay Bills, so the balance invoice is paid at the office and recorded by the admin (cash on a `pending` or `overdue` bill is allowed). Move-outs before this change keep their "Settled from deposit" rows.
- **Final-period proration (2026-11, SPRINT 73):** When Settings → Payments "Prorate the final rent period" (`prorate_final_period`) is enabled (off by default), the final rent period containing the actual move-out date (`rent_applications.moved_out_date`) is prorated at `base_rent ÷ 30 × days occupied` via `prorate_final_rent_period()`. Any untouched invoices issued for periods starting after the move-out date are cancelled. Unused rent days already paid are credited to the tenant's refund pool. Tests: `tests/api/proration.test.js`.
- Tests: `tests/api/move_out_settlement.test.js`.

## Void a paid desk payment, and refund payout proof (2026-11-18, SPRINT 182)

**Void.** `void_payment.php` (admin) takes `invoiceId` and a `reason` (5 to 220 characters). The bill is locked and must be `paid`; its payment rows are deleted and it goes back to `pending`, or `overdue` when its due date has passed (so the usual late-fee rules apply again; waive it with *Adjust invoice* if the tenant is not at fault). `amount_paid`, `payment_method`, reference, bank and `paid_at` are cleared. The record is the bill's adjustment history (`invoice_adjustments`: reason "Payment voided: …", admin, `changes {amount_paid: [x, 0]}`, shown in *Adjustment history*) and an activity-log line that names the method, reference and amount. The tenant gets a "Payment Voided" notice with the reason. A second void, or two at once, change nothing (409).

**Cancel a bill.** A bill issued wrongly is cancelled with *Cancel bill* in Payments (`void_invoice.php`, admin, reason 5-255) while nothing is paid on it; void the payments first otherwise. Security-deposit and advance-rent bills are refused. Charges posted from services, maintenance, parking and utilities are released to be billed again, the tenant is told, and the correct bill can then be created.

| Refused (409) | Why |
|---|---|
| Not `paid` | Nothing to void |
| Paid online (`payment_gateway`, PayMongo ids) | The money went through the gateway: refund it with a refund request |
| `payment_group` (advance `ADV-` or combined `BND-` payment), `advance_months` | One bill of a group cannot be undone alone |
| `Advance credit` / `Security deposit` method | Undone by the flow that did it (prepaid rent, move-out; restore the tenancy) |
| A refund request exists for the bill (open or refunded) | The money would go back twice |
| Move-in bill (`security_deposit` > 0) once the application is no longer `Approved` | The tenant has moved in: the deposit is part of the running tenancy. Before that, the contract's `deposit_status` goes back from `Held` to `Pending` |

Reports and the dashboard read `status = 'paid'`, so a voided payment drops out of revenue for the day it was counted. Admin UI: *Void* beside the receipt button in a tenant's payment history (`AdminPayments.jsx`, shown only for payments the server can void). *Not built:* a write-off for the unpaid rest of a part-paid bill (audit P-06); it needs a decision on how the revenue lines are reduced.

**Refund payout (audit P-13).** A refund paid out by hand (`update_refund_request.php`, `mark_refunded` without `gateway`) is sent as a form: `payout_method` from GCash, Maya, Bank transfer, Cash, Other (case-insensitive; anything else is 400), `payout_reference` and `payout_proof` (JPG, PNG, WEBP or PDF up to 10 MB). Anything but Cash needs the reference and the proof (400 / 422); Cash needs neither. A GCash reference is exactly 13 digits (2026-11-28). The tenant sees the proof on My Refunds (image thumbnail, or a link for a PDF). The file is checked before anything is written and saved only after the status change has won, as `uploads/refunds/payout_<hex>.<ext>` (`refund_requests.payout_proof_path`, in `2026_11_workstream.sql`); a rolled-back or stale request leaves no file. `download_file.php` opens it for an admin and for the tenant it was paid to. PayMongo refunds are unchanged (no proof). The JSON shape still works for Cash.

Admin → Refunds shows a preview action for a newly selected payout proof and for a proof already recorded on a refunded request. Images render in the preview; PDF receipts open in an embedded viewer, with a link to open either file in a new tab.

Tests: `tests/api/void_payment.test.js`, `tests/api/refund_payout.test.js`.

## Tenant payment screens (2026-11)
Every GCash reference input (payment proof, split portion, Utilities proof, admin desk, refund payout) keeps digits only, 13 at most, and `upload_payment_proof.php` checks the same rule (2026-11-28). The Utilities proof form asks for the sending bank on bank methods, offers only the management channels that are switched on (`get_payment_channels.php`), and a tenant's own provider receipt is accepted whatever those switches say. The desk drops spaces and dashes from a GCash reference, and a one-portion full payment puts the confirmed reference on the bill.

Details in [tenant_pages.md](tenant_pages.md) §4. Pay Bills lays out the statement and the "how to pay" column side by side and offers: manual (GCash / bank with reference and proof), in person (scheduled date, morning / afternoon), online PayMongo checkout, **split payment** (portions kept in `payment_proof_parts` until the admin confirms; each confirmed portion becomes a `payment_transactions` row), partial amounts capped at the balance, **pay all together** (bundle, `BND-` key, one combined receipt) and **pay in advance** (`advance_payment.php`, `advance_credits`). Payment History groups open, paid (by year) and cancelled bills with printable receipts; an open bill with recorded instalments also offers one receipt per portion (`RCT-<invoice>-<payment_transactions.id>`, built client-side from the ledger rows `get_invoices.php` returns, so no extra column). Online payments can be refunded through PayMongo (My Refunds, `refund_requests`).

Admin Payments treats proof paths, sender names and references as invoice-scoped data. The selected invoice supplies those values (including nulls), so a previous invoice cannot populate the current bill's verification panel. The e-receipt verification panel is hidden for cash and shown for digital payment proofs only.

Paid applicants can submit a cancellation-review request with their payout destination from Track Application. It creates a tenant-origin refund ticket with total paid and deposit snapshots; the ticket explicitly identifies applicant cancellation and shows payout routing and the review amount. The full paid move-in amount, including the security-deposit portion, is eligible for review before move-in; admin approval may lower the requested amount but is bounded by verified paid funds. The request does not cancel the application or free the room; management must decide separately. When management cancels at the tenant's request instead (the box in the Revoke dialog on Admin → Applications), the application is cancelled in one step and the same cancellation refund request is opened for the move-in payment, with the `cancellation_fee` setting kept out of the amount (`open_cancellation_refund()`, shared with the tenant's request) and the origin shown as "cancelled by management at the tenant's request"; without the box the application is rejected and refunded in full.
