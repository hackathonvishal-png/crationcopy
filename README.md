# Leadflow CRM 2.0

An original admissions and sales workspace for administrators and employees. Runs on Node.js 24 with MongoDB. No subscription, cloud dialler, or third-party service is required for core lead management.

## Start locally

Install Node.js 24+ and MongoDB Community Server. Run `npm ci`, then keep `npm run mongo` open in a separate terminal. This starts a loopback-only single-node replica set with persistent storage in data/mongodb. Set MONGOD_PATH if mongod is outside PATH. Use this unauthenticated setup only on a private development computer. For Atlas, set MONGODB_URI with your database name and skip the local launcher. Transactions require a replica set.

For a fresh database, run the following in the application terminal. For an existing installation, complete the upgrade first.

```bash
npm ci
export ADMIN_EMAIL="admin@example.com"
export ADMIN_PASSWORD="your-long-unique-password"
npm start
```

PowerShell:

```powershell
npm ci
$env:ADMIN_EMAIL="admin@example.com"
$env:ADMIN_PASSWORD="your-long-unique-password"
npm start
```

Open http://localhost:3000. Initial credentials are used only to create the first admin. Set `ADMIN_NAME` optionally. Never commit credentials or the database.

## Upgrade an existing instance

1. Stop the old server and back up SQLite including the WAL.
2. Start MongoDB and run `npm run migrate` once before starting the application. Use `npm run migrate -- path/to/crm.sqlite` for a custom source. The importer opens SQLite read-only, requires empty CRM collections and skips sessions. Users must sign in again.
3. Check the reported counts and run `npm start`.
4. Review old `Converted` records in Review queue. An admin may verify a legacy conversion as Enrolled with a course, date, reference and review note. Old date-only callbacks retain the original date and are labelled time unspecified. Legacy `worked` events are visible separately from real logged calls.
5. Verify user and lead counts, sample histories and permissions before admitting users. Rollback requires a **verified pre-upgrade backup**, and a plan for any activity after the upgrade.

## How to use the CRM

- **Overview:** live pipeline, untouched, enrolled, callbacks due, retry and review work, actual calls today.
- **Lead directory:** search and combined filters (status, owner, source, course, temperature, reason, attempt outcome/count, age, date ranges, origin, repeated enquiry and handoff). Admin can export filtered CSV.
- **Import:** CSV or XLSX first sheet, up to 20,000 rows/10 MB. Required Name and Phone (recognized aliases); optional Email, Course, Source and Campaign. Map spreadsheet columns (recognized aliases are preselected), preview valid/invalid/duplicate rows, then confirm. Duplicates never silently overwrite current ownership or identity. Import may use an enabled routing rule.
- **Team:** create admin/agent accounts, manage availability, teams and workload capacity. Team management shows current non-archived lead counts per employee (including Interested, callbacks, untouched and enrolled), the latest recorded lead activity with IST timestamp, and clickable filtered lead counts. Click an employee to inspect their current portfolio, interest breakdown and date-filtered, paginated historical work with remarks. The Performance report distinguishes historical Interested outcomes from live Interested ownership. Transfers change live counts but do not reattribute historical employee work; automated campaign dispatches and assignment events are excluded from last recorded work. Deactivation revokes sessions; the handoff filter shows leads requiring transfer.
- **Assignment:** select records; assign or reassign with reason. Current assignment begins Untouched, with zero current attempts and no active callback; lifetime attempts and historical remarks remain intact. Same-owner transfer is a no-op. Automatic routing picks successive eligible agents in matching team/course/source pools and leaves records unassigned if none are eligible. Manual assignment is an administrative workload override; closed, archived and opted-out records are excluded.
- **Call management:** device dialer shortcut; manually log outcome, direction, duration, remarks, lifecycle, callback date/time, interest/loss/eligibility reason or verified enrollment. Call logging is optimistic-lock protected and idempotent. Call attempts are distinct from lifecycle state. Default retry review after three unsuccessful current-assignment calls; change in Settings. No call recording or automated dialling.
- **Follow-ups:** today, tomorrow, overdue and upcoming views. Time input is interpreted as IST and stored in UTC. Callback and assignment events remain in history.
- **Review queue:** retry/eligibility exceptions, repeat enquiries and legacy conversions. Review clears the flag with an audit event. Archive/Dump is admin-only, recoverable and suppressed from live work and campaign sends.
- **Inbound:** authenticated admin form or optional token-protected webhook. Same phone links a repeat enquiry; external IDs are deduplicated. Opt-out is enforced; an existing contact is not silently reopened or opted in.
- **Reports:** historical date-based employee credit, distinct worked leads, logged calls, legacy updates, interest/enrollment events, assignments and transfers; inclusive IST dates. Organization unique counts are not the sum of employee counts.
- **Communication:** click-to-chat and manual email/WhatsApp logging; no verified read or delivery claim from a manual entry. Explicit consent and evidence are required for automated campaign sends. Opt-out suppresses queued outreach and blocks new outbound logs.
- **Notifications:** per-user durable assignment and due callback notifications; administrator alerts for unassigned, retry and ageing/handoff exceptions. Optional internal email queue.
- **Campaigns:** draft audience by course/source/status/temperature and date range, preview eligible unique recipients, set channel/template/schedule/recipient cap, approve or cancel. Student welcome, prospect follow-up and reminder campaign types are supported as scheduled journeys with an optional second message 24–720 hours after provider-confirmed submission. Queued delivery revalidates consent, current contact identity and lifecycle. Manually linked replies and conversions use a 30-day window after confirmed send. Dashboard separates queued, sent, delivered, failed, suppressed, opted-out, manual reply and conversion counts. The second step exits on an attributed manual inbound reply, applicable enrollment goal, opt-out, archive or cancellation. More than two steps and provider-specific receipt webhooks are not included yet. Dashboard recipient counts may overlap when a second message is queued after a confirmed first message.

## Configuration

| Environment variable | Purpose |
| --- | --- |
| `PORT` / `HOST` | HTTP bind port/address (default 3000 / 0.0.0.0) |
| `MONGODB_URI` | Defaults to mongodb://127.0.0.1:27017/leadflow_crm |
| `MONGODB_DB` | Optional database name override |
| `COOKIE_SECURE=true` | HTTPS-only cookies; enable in production |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME` | First startup bootstrap only |
| `INBOUND_TOKEN` | Optional random secret for inbound webhook |
| `MESSAGE_PROVIDER_URL` | Optional HTTPS endpoint for external delivery |
| `MESSAGE_PROVIDER_TOKEN` | Optional provider authorization token, stored server-side |

### Inbound integration

POST `/api/inbound/webhook` with `Authorization: Bearer <INBOUND_TOKEN>`, JSON content type, and fields: `externalId` (required unique event ID), `name`, `phone`, optional `email`, `course`, `source`, `campaign`, `at` (ISO date/time), `consent` (unknown / opt-in / opt-out), `evidence` (required for opt-in/out), `autoAssign` (default true). Use verified form consent evidence. Disable by leaving token unset. Never expose token in browser code.

### Messaging integration (optional, not a live service)

With no provider configured, outbound queue entries stay queued; **no emails or WhatsApp messages are sent**. Configure a trusted provider adapter implementing this POST contract:

- Header `Authorization: Bearer <MESSAGE_PROVIDER_TOKEN>`; `Idempotency-Key` is stable per message.
- JSON body: `{ channel, to, message, idempotencyKey }`. The adapter must safely handle retries using that key, enforce provider policies and only send approved templates where required.
- Response for accepted submission: `{"status":"Sent","reference":"unique-provider-id"}`. Return `Delivered` only if the provider has verified actual delivery; do not fabricate it.
- Worker checks one queued message every five seconds, with a bounded three-attempt retry schedule. Interrupted sends are marked Failed for manual reconciliation instead of resending blindly. Cancellation and opt-out suppress unsent items; already in-flight requests cannot be recalled.
- Real costs, WhatsApp templates, email deliverability, consent/retention, and provider policies depend on your chosen service. Core CRM has no provider charge; automated messaging may not be free.

## Engineering, safety and limitations

- Role/owner checks on server, scrypt password hashes, hashed opaque sessions, SameSite/HttpOnly cookies, CSRF custom header, MongoDB query filters, CSP, bounded imports including archive expansion preflight, immutable activity history, deduplication, transactions and stale-write protection.
- Use one application process for the delivery worker. Use authenticated MongoDB with TLS, restricted access, backups and monitoring in production. Serve the application over HTTPS.
- The eligibility reason labels are configurable business-policy decisions (not automatic rejections). Review approved criteria, outreach consent and actual student enrollment proof before production rollout.
- XLSX dependency is inherited from v1. No external provider or real customer data is required for tests.
- Security controls are implemented but this is not a certification, load test, penetration test, or production-readiness guarantee.

## Test

```bash
npm test
```

Tests use temporary databases on localhost:27017 or TEST_MONGODB_URI. Use a dedicated development replica set. Tests cover CSV/XLSX HTTP integration, login, ownership, historical attribution, optimistic concurrency, import preview, retry counters, round robin, deactivation, archives, consent and campaign gating, provider result attribution, notifications and v1 migration. All test contacts and credentials are synthetic.
