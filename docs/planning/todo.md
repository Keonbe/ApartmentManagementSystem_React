# AMS — Open work

> **Rewritten 2026-11-29** for the hand-over. Earlier versions of this backlog are in git history. [SPRINT.md](../../SPRINT.md) is the tracker; where the two differ, SPRINT.md wins.

## On the live server (owner)

Steps: [go_live_runbook.md](../deployment/go_live_runbook.md). Problems later: [operations_playbook.md](../deployment/operations_playbook.md).

| Task | SPRINT |
|---|---|
| Replace `admin@gmail.com` / `admin123` before the site is reachable; keep a second admin | 200 |
| Update the live database (fresh install or upgrade through a local copy) | 84-86 |
| A database user other than `root`, HTTPS, PHP error settings, upload folder permissions | 171, 176 |
| Email and SMS accounts, then a test send | 89, 191, 229, 74 |
| Nightly backups and one test restore | 87 |
| Config cleanup, outside-network test, one small real payment | 88, 200 |
| Link any contract still without its tenant | 249 |

## Dates

| When | Task |
|---|---|
| Before 2027-01-01 and at each new NHSB resolution | Update the rent-control settings and save the contract template again |

## Security risks accepted for now

| Risk | SPRINT |
|---|---|
| Administrators skip the device code; the seeded password is not force-changed | 145 |
| An account can still be locked by someone guessing from many addresses | 172 note |

## Not planned

The list with reasons is the *Not planned* table in SPRINT.md. The larger ones: PayMongo live mode (locked in the code, never run against the real service), rent proration, paging of long lists, utility quick entry, frontend component tests.
