# مدى — طبقة ذكية بجانب نظام العيادة

Full-stack conversion of `reference/mada-clinic-system.html` into a working
Next.js 16 app: one shared workspace (every therapist sees every patient; each
session records who ran it), one seeded clinic, everything the prototype
presents actually works — voice documentation with real Arabic
transcription, a suggested (never imposed) clinical impression, Claude-drafted
reports, a printable handout with QR codes, a patient page on the phone that
logs adherence and pain, and a follow-up screen driven by those logs.

## Run it

The app needs Postgres 18 (the major version Railway provisions). On macOS:

```bash
brew install postgresql@18
brew services start postgresql@18
createdb mada
psql -d mada -c "CREATE ROLE mada_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE"
# then DATABASE_URL=postgres://mada_app@localhost:5432/mada
#  and DATABASE_OWNER_URL=postgres://<you>@localhost:5432/mada
```

The app runs as two roles (#10). Requests use `DATABASE_URL`, the app role
`mada_app`, which row-level security applies to: each transaction says which
clinic it acts for, and sees and writes only that clinic's rows. Migrations
and the seed use `DATABASE_OWNER_URL`, the role that owns the tables, on one
connection that is closed after startup. The server refuses to serve if
`DATABASE_URL` is a superuser, has `BYPASSRLS`, or owns tables. Create
`mada_app` once per Postgres cluster (with a `PASSWORD` anywhere that isn't
trust auth); `migrations/0003_rls.sql` only grants to it, and fails if it is
missing.

```bash
npm install
cp .env.example .env         # then set DATABASE_URL and the keys (see below)
npm run dev -- -p 3210       # or: npm run build && npm start -- -p 3210
```

Open <http://localhost:3210>; the clinic pages need sign-in (see "Creating a
clinic and its owner" and "Sign-in and sign-out" below). Signed-out traffic
never reaches the database, so the first request that does (a code request or
check, or one carrying a well-formed `mada_session` cookie) migrates it (the
SQL files in `migrations/`, recorded in `schema_migrations`) and seeds the
prototype's demo patients into an empty one. Uploaded audio goes to
`data/recordings/` and is deleted again: once a piece has been processed, or
else by the scheduled cleanup 7 days after upload. To reset, stop the server, then
`dropdb mada && createdb mada` (and delete `data/recordings/` if you want the
audio gone too; the role survives a drop). Without `DATABASE_URL` every request fails with a 500; there
is no fallback store. The app is a plain Node server — not serverless —
because sessions upload audio for 40+ minutes and transcription calls are
slow.

The patient page must be reachable from the patient's phone, so run the server
on the clinic's LAN (or a VPS/container) and open the app by that host name;
the handout's portal link/QR is built from whatever origin the therapist's
browser used. Microphone capture requires HTTPS or `localhost` — put a TLS
proxy (Caddy, nginx) in front when demoing over the LAN.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | yes | Report drafting, assessment/impression suggestion, exercise search (`claude-opus-5`, low effort). Server-only. |
| `MADA_STT` | no | Default transcription provider: `openai`, `groq`, `local`, or `auto` (default — every configured one in that order, with failover). A therapist's choice in the recorder's picker overrides it per device. |
| `OPENAI_API_KEY` | one of | OpenAI `gpt-4o-transcribe` (recommended hosted option for Arabic quality). |
| `GROQ_API_KEY` | one of | Groq-hosted `whisper-large-v3` (cheap/fast alternative, OpenAI-compatible). |
| `MADA_STT_MODEL` | no | Override the hosted model name. |
| `WHISPER_SERVER`, `WHISPER_MODEL`, `WHISPER_PORT`, `FFMPEG_PATH` | no | Paths for the local whisper.cpp provider (defaults under `vendor/whisper-cpp/`, `ffmpeg` on PATH). |
| `MADA_CLAUDE_MODEL` | no | Override the Claude model id. |
| `DATABASE_URL` | yes | Postgres connection string as the app role `mada_app`. All data except audio lives here. Unset or empty → every request that needs the database fails. A superuser, a `BYPASSRLS` role or a table owner here → the server refuses to serve. Put `sslmode` in the URL if the server needs it. |
| `DATABASE_OWNER_URL` | yes | The same database as the role that owns the tables. The server uses it only at startup, to migrate and seed. `scripts/founder.mjs` also reads it, to create a clinic and its owner, to change a clinic's subscription, to create or retire plan versions, and to issue Enterprise invoices and record bank transfers (see "Creating a clinic and its owner" below). `scripts/subscription-job.mjs` reads only this (see "Scheduled subscription job"), with no fallback to `DATABASE_URL`. |
| `MADA_DATA_DIR` | no | Recordings only, under `recordings/` (default `./data`). |
| `MADA_PAYMENTS` | no | Payment provider. Empty (default) means no provider. `fake` is the fake provider for tests and staging; the server refuses to start with it unless `RAILWAY_ENVIRONMENT_NAME` is empty or `staging`. Any other value also refuses to start. With `fake`, `POST /api/payments/simulate` (owner session) stands in for the provider's page and webhook delivery: staging only, one replica. The webhook path is `/api/payments/webhook`. `charge_outcomes` (`outcomes`: 1 to 20 of `succeed`, `decline`, `timeout`) queues the answers of the next renewal charges. |
| `MADA_RENEWALS_SECRET` | no | At least 32 characters after trimming. Empty or shorter: `POST /api/payments/renewals` answers 404. The caller sends `Authorization: Bearer <secret>`. A cron calls it before `scripts/subscription-job.mjs` once a real provider runs (#183). The pass also deletes the saved card of each clinic whose cancellation has taken effect, so it must run before that job. |
| `MADA_AUDIO_CLEANUP_SECRET` | no | At least 32 characters after trimming. Empty or shorter: `POST /api/audio/cleanup` answers 404. Set it on the app service and on the `audio-cleanup` cron service (see "Scheduled audio cleanup"). |
| `MADA_APP_URL` | no | Read only by `scripts/audio-cleanup.mjs`: the app's public URL, starting with `http://` or `https://`. |
| `SENTRY_DSN` | no | Server error tracking. Empty → the SDK is never initialised. The subscription job's cron service also reads it, to report its failures (tag `job: subscription-transitions`). |
| `NEXT_PUBLIC_SENTRY_DSN` | no | Browser error tracking, same DSN. Inlined at **build** time. The only `NEXT_PUBLIC_` variable: a DSN can only submit events, so it is public by design. |
| `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT` | no | Source-map upload during `next build`, so stack traces are readable. Without the token nothing is generated or uploaded (CI and local builds need no secrets); after upload the maps are deleted so they are never served. |
| `SENTRY_DEBUG_ROUTE` | no | `1` enables `/api/debug/sentry` and `/debug/sentry` (deliberate throws for `verify/sentry.mjs`). Remove it after verifying. |

### Error tracking (Sentry)

Errors only — `tracesSampleRate: 0`, no Session Replay, `sendDefaultPii: false`.
Events are tagged with `RAILWAY_GIT_COMMIT_SHA` (release) and
`RAILWAY_ENVIRONMENT_NAME` (environment). Because the app holds patient health
data, `lib/sentry.ts` scrubs every event before it leaves the process: the
request keeps only its method and URL, with the query string removed and the
patient-page token in `/h/…` and `/api/handout/…` masked; cookies, headers,
bodies and the user are dropped, and so are fetch/xhr/http and console
breadcrumbs. An exception *message* is still sent as written, so never put
patient details in a thrown error's message.

On Railway, set `SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_DSN`, `SENTRY_AUTH_TOKEN`,
`SENTRY_ORG` and `SENTRY_PROJECT`. To prove it end to end, add
`SENTRY_DEBUG_ROUTE=1`, deploy, run `node verify/sentry.mjs https://<app>`,
check both issues in Sentry, then remove the variable.

No key ever reaches the browser: transcription and model calls all run in
route handlers. If report generation, the suggestion button or exercise search
answer with a 502, look at the server log: `[claude] 401 … API key is invalid`
means the Anthropic key needs replacing; `[claude] 429` means rate limiting.

### Transcription provider — evaluation and recommendation

The provider sits behind one module, `lib/server/transcribe/`, whose only
contract is *file path in, Arabic text out*. Nothing else in the codebase knows
which provider is active, so it can later be lifted into its own service
untouched.

| Option | Arabic quality | Latency | Data path | Verdict |
|---|---|---|---|---|
| **OpenAI `gpt-4o-transcribe`** | best of the hosted options for Gulf dialect | ~2–4s per 15s segment | audio leaves the app server to OpenAI | **Recommended for the pilot** when a key is available |
| Groq `whisper-large-v3` | good MSA, weaker on dialect | ~1s per segment | audio leaves the app server to Groq | cheapest; fine for the demo |
| **Local whisper.cpp** (`large-v3-turbo`, Metal on Apple Silicon) | good; near-identical to Groq's model | ~1.5–3s per segment once warm | **audio is not sent to any outside service** | what this demo was verified with; the PDPL-friendly path and the fallback for flaky clinic wifi |

Both hosted options are the same code path (OpenAI-compatible multipart
endpoint). The consent text shown to the therapist names every provider the
audio may reach under the current choice. It calls the app server *خادم
مدى*, and says each piece's audio is deleted from it once converted, or after
7 days at most if it can't be.

**Choosing and switching the provider.** Under the recorder there is a
picker, *مزوّد التفريغ*, listing every provider the server knows with its
availability (a missing key or binary shows as *غير متاح* with the reason;
the browser only ever sees names and availability, never keys). The choice is
stored in the `mada_stt` cookie — per device, for a year — and the server
reads it on every segment upload, so a switch made while a recording is
running applies from the next 15-second segment. Precedence is: the device's
choice → `MADA_STT` → `auto`. The two modes behave differently on failure:

- **`تلقائي` (auto)** tries the configured providers in order (OpenAI → Groq
  → local). When one fails for a reason another might not share — out of
  credit, invalid key, rate limit, unreachable, server error — the same
  segment is sent to the next one, and the recorder shows *تحوّل تلقائياً
  إلى …* naming the provider that actually produced the text. Only an
  unreadable audio file stops the chain.
- **A named provider** is pinned: it is used alone and never silently
  replaced, so a therapist who picked the local server for privacy never has
  audio sent elsewhere. When it fails, the segment fails with the message
  below and the picker is the way out (switch, then *إعادة المحاولة* — a
  retry always uses the device's *current* choice).

**What the error messages mean.** A failed segment shows a red line under the
recorder (the same text is stored on the segment); none of them carry a
status code. Every one ends with *تواصل مع المطوّر* because the fix is on the
server, not in the clinic:

| Message starts with | Cause | What to do |
|---|---|---|
| `انتهى رصيد <provider> (الحصة المدفوعة مستنفدة)` | The provider answered "insufficient quota" — the account is out of credit. | Top up or switch provider in the picker and retry. |
| `مفتاح <provider> غير صالح أو مرفوض` | 401/403 — the API key is wrong, revoked, or lacks permission. | Fix the key in `.env`, restart; or switch provider. |
| `<provider> يرفض الطلبات مؤقتاً لتجاوز حدّ الاستخدام` | 429 rate limit (not quota). Retried once automatically. | Wait, retry; if it persists, raise the limit or switch. |
| `تعذّر الوصول إلى <provider>` | DNS/TLS/connection failure or timeout; for the local server, it did not start. | Check the server's internet (or the whisper binary/model); the local provider needs no internet. |
| `عطل مؤقت لدى <provider>` | 5xx from the provider. Retried once automatically. | Wait, retry, or switch. |
| `<provider> لم يستطع قراءة هذا المقطع الصوتي` | The audio itself was rejected (corrupt or unsupported). Not sent elsewhere. | Re-record that part or type it. |
| `رفض <provider> طلب التفريغ (…)` | A 4xx that is neither audio nor auth — typically a wrong `MADA_STT_MODEL`. | Fix the configuration. |
| `<provider> غير متاح: …` | The pinned provider has no key / binary. | Pick another one; the picker marks it unavailable. |
| `لا يوجد مزوّد تفريغ صوتي مهيّأ على الخادم` | Nothing configured at all. Shown before recording; the mic is disabled. | Set a key or install whisper.cpp. |

**Silence and hallucination guard.** Whisper-family models fed a segment with
no speech do not return nothing — they invent fluent text, usually in the
wrong language and often one phrase repeated. Three things stop that:
segments with no detectable speech (ffmpeg decode → per-frame level against
the segment's own noise floor, < 0.5s above it) are skipped without being
sent, shown as *تم تجاوز N مقطع صامت*; every request runs at temperature 0
with an Arabic physiotherapy prompt (plus the transcript tail) so the first
words land in Arabic; and output that is still degenerate — heavy
repetition, or a script other than Arabic/Latin, or more Latin than Arabic —
is dropped and counted as *أُهمل N مقطع غير مفهوم* instead of entering the
dialogue. Stock subtitle-corpus phrases ("اشتركوا في القناة", "ترجمة نانسي
قنقر") are stripped. English exercise names inside Arabic pass.

**Setting up the local provider** (what the verified demo runs):

```bash
# native arm64 build with Metal; cmake from cmake.org if brew's is x86
git clone --depth 1 https://github.com/ggml-org/whisper.cpp /tmp/whisper.cpp
cmake -S /tmp/whisper.cpp -B /tmp/whisper.cpp/build -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_BUILD_TYPE=Release
cmake --build /tmp/whisper.cpp/build -j8
mkdir -p vendor/whisper-cpp/models
cp /tmp/whisper.cpp/build/bin/whisper-server vendor/whisper-cpp/
curl -L -o vendor/whisper-cpp/models/ggml-large-v3-turbo-q5_0.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
brew install ffmpeg   # converts browser audio to 16 kHz wav
```

`whisper-server` is spawned by the app on first use and kept warm (a cold CLI
run pays ~15s of model load per segment; the warm server answers in ~1.5s).

## Deploying: production and staging

Both run in the Railway project **Mada**, as two environments of the same
service. Railway builds each one from GitHub on every push to its branch.

| Environment | Branch | URL | Data |
|---|---|---|---|
| `production` (the demo) | `main` | <https://mada-app-production.up.railway.app> | its own volume |
| `staging` | `staging` | <https://mada-app-staging.up.railway.app> | its own volume, seeded fresh |

To try a branch on staging before merging it:

```bash
git push -f origin <branch>:staging
```

`staging` is a pointer, not a line of history — force-push whatever needs
trying. A staging deploy never builds, restarts or reads production.

**What keeps them apart.** Railway scopes variables, volumes and domains per
environment, so staging has its own `MADA_DATA_DIR` volume (mounted at
`/data`) and its own keys. Nothing copies data between them in either
direction; staging started from the demo seed. Railway sets
`RAILWAY_ENVIRONMENT_NAME=staging`, so its Sentry events land in the same
Sentry project tagged `environment: staging`.

**Staging setup checklist** (to rebuild it, or to add another environment):

1. In the Mada project: environment picker → **+ New Environment** →
   `staging`, **Duplicate** from `production`. This copies the service, its
   build/start settings and its variables — not volume data.
2. Check the service has its own volume and that `MADA_DATA_DIR` equals its
   mount path.
3. Service **Settings → Source**: branch `staging` (create it first, e.g.
   `git push origin origin/main:refs/heads/staging`).
4. Variables — duplicating copied production's values, so replace:
   `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY` with staging's own
   keys (spend shows separately; a staging key can be revoked without touching
   the demo). Keep `SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_DSN`, `SENTRY_AUTH_TOKEN`,
   `SENTRY_ORG`, `SENTRY_PROJECT`, `MADA_STT` and `MADA_DATA_DIR`. Make sure
   `SENTRY_DEBUG_ROUTE` is absent.
5. **Settings → Networking → Generate Domain**, then **Deploy** the staged
   changes — with the picker on `staging`.

Staging requires sign-in (#47). Create its accounts with `founder.mjs` (next
section). Its codes go to the staging log, so anyone who can read that log can
sign in as anyone there.

### Creating a clinic and its owner

A clinic is created by a person signing up (see "Sign-up" below) or by
`scripts/founder.mjs`, which a person runs as the database owner. In one transaction it
creates a clinic with its owner account, gives an existing clinic (such as
`c1`) an owner, or changes an existing clinic's subscription by hand: its
seats, comped with or without an end, a price override per seat (#130, see
"Subscription" below). Two more forms create a plan version with its price per
seat, or retire one (see "Plans" below). Two further forms issue an Enterprise
clinic's invoice and record the bank transfer that paid it (#143, see
"Bank-transfer invoices (Enterprise)" below).

```bash
node scripts/founder.mjs --clinic-name <name> --owner-name <name> [--phone <phone>] [--email <email>]
node scripts/founder.mjs --clinic-id <id>     --owner-name <name> [--phone <phone>] [--email <email>]
node scripts/founder.mjs --clinic-id <id> --reason <text> --by <name> [--seats <n>] [--comped [--comp-end <YYYY-MM-DD>]] [--price-override-halalas <n|none>]
node scripts/founder.mjs --plan-code <individual|clinic|enterprise> --name-ar <name> --name-en <name> --price-halalas <halalas> --min-seats <n> --max-seats <n> --report-allowance <n|unlimited> --features <list|none> --public <yes|no>
node scripts/founder.mjs --retire-plan <code> --plan-version <n>
node scripts/founder.mjs --issue-enterprise-invoice --clinic-id <id> --seats <n> --price-per-seat-halalas <halalas> --by <name>
node scripts/founder.mjs --record-bank-transfer --clinic-id <id> --invoice <n> --amount-halalas <halalas> --received-on <YYYY-MM-DD> --bank-reference <text> --by <name>
```

A new clinic starts on a 30-day trial with 3 seats and no plan. The trial ends
at 00:00 Riyadh time, 30 days after the day the clinic was created; the
scheduled job then makes the clinic read-only. To comp a clinic instead, run
the subscription mode with `--comped`.

Give at least one of `--phone` and `--email`. The phone is used exactly as
typed and must be in full international form (`+9665XXXXXXXX`). The email must
be plain ASCII and is stored lower-cased. A phone or an email that is already
stored is refused.

`--owner-name` is the name on the account's sidebar and on its sessions'
reports and handouts, which patients see; use the clinical display name (for
example `د. …`).

| Exit | Meaning |
|---|---|
| 0 | Committed. stdout is one line of JSON with the clinic, the owner and their ids (in the subscription mode, the clinic, the subscription before and after, and the old and new seat limit; in the two bank-transfer modes, the invoice, and for a recorded transfer the payment and the subscription before and after). |
| 1 | The database could not be reached, refused, or failed. The last stderr line says why and ends `Nothing was written.` |
| 2 | Invalid arguments, or a `DATABASE_OWNER_URL` that can't be used. No connection was opened. |

One exit 1 is different: if the connection drops during `COMMIT`, the last
line says the outcome is not known. (A `COMMIT` that comes back as a rollback
also exits 1, and then the line ends `Nothing was written.`) Look before running again, as the owner:
`SELECT s.id, m.clinic_id, m.role FROM staff s JOIN memberships m ON m.staff_id = s.id WHERE s.phone = '<phone>' OR s.email = '<email>';`
One row means it was written. No row means nothing was, and the command can
be run again.
In the subscription mode, look at the clinic's subscription and its last
`subscription_events` row instead; with `--seats`, also its `seat_limit` and
its last `seat_limit_events` row (see below).

**Subscription.** The third form changes one existing clinic's subscription
(`0018_subscriptions.sql`) in one transaction, and nothing else: never its
plan, and no status other than `comped`. It can't be combined with
`--clinic-name`, `--owner-name`, `--phone`, `--email` or the plan options.
`--clinic-id`, `--reason` and `--by` are required, and at least one of
`--seats`, `--comped` and `--price-override-halalas`. `--reason` and `--by`
follow the rules of `--owner-name`; the reason is stored on the subscription
and in its `subscription_events` row.

- `--seats <n>`: a whole number from 0 to 9999, in ASCII digits with no sign,
  spaces or leading zeros.
- `--comped`: a flag with no value (`--comped=yes` is refused: "has no value").
  Sets the status to `comped`, with no end unless `--comp-end` is given. The
  period start is kept when the subscription already was comped, otherwise it
  is now.
- `--comp-end <YYYY-MM-DD>`: only with `--comped`. A real date from the year
  2000 on. It is the last comped day, inclusive, in Asia/Riyadh, stored as the
  start of the next day there (21:00 UTC of the typed day). A day that has
  already passed is refused (exit 1).
- `--price-override-halalas <n|none>`: a whole number of halalas (1 to 9
  digits, no leading zeros) or `none` to clear it. A run with a number prints
  `founder: price per seat override: <sar> SAR per month (<halalas> halalas).`
  on stderr first; check it against the price you meant. An enterprise
  subscription must keep an override.
- `--by` is recorded as the actor of the `seat_limit_events` row only when the
  seats change.

On exit 0 stdout is one line:
`{"clinic":{"id":"c1","name":"…","created":false},"subscription":{"old":{…},"new":{…}},"seatLimit":{"old":5,"new":8}}`.
Setting the current seats leaves the limit and records no `seat_limit_events`
row. `--seat-limit` is gone: it exits 2 with a pointer to `--seats`, because
since `0019_seat_limit_follows_subscription.sql` (#130) `clinics.seat_limit`
follows the subscription's `seats`, and the database refuses any other writer
(55000), the owner role included. Against a database that has 0018 but not
0019, a run that changes seats rolls back and exits 1.

**Bank-transfer invoices (Enterprise).** The last two forms (`0031_bank_transfers.sql`,
#143) are how an Enterprise clinic pays: it never pays by card. Each runs one
database function in one transaction and writes nothing else.
`--issue-enterprise-invoice` calls `bank_invoice_issue`; `--record-bank-transfer`
calls `bank_transfer_record`. Every option of a form is required, each is given
once, and no option of another form is allowed (exit 2, before anything
connects). A bank-transfer option without one of the two flags is refused too.

- `--clinic-id <id>`: not empty.
- `--seats <n>` (issue): 1 to 9999, in ASCII digits with no sign, spaces or
  leading zeros.
- `--price-per-seat-halalas <halalas>` (issue), `--invoice <n>` and
  `--amount-halalas <halalas>` (record): 1 to 9 ASCII digits, no leading zeros.
- `--received-on <YYYY-MM-DD>` (record): a real date from the year 2000 on, not
  later than today in Asia/Riyadh.
- `--bank-reference <text>` and `--by <name>`: follow the rules of
  `--owner-name`; the stored value is the cleaned one. A bank reference is
  unique across all clinics. `--by` is recorded as the actor of the clinic's
  `subscription_events` row.

Before the target line, the issue form prints
`founder: price per seat: <sar> SAR per month (<halalas> halalas), for <n> seats.`
and the record form prints `founder: amount: <sar> SAR (<halalas> halalas).`
Check it against what you meant. On exit 0 stdout is one line of JSON. Issue:
`clinic`, `invoice` (number, kind, status, period, seats, unit price and total
in halalas and SAR), `plan`, `voided` (the invoices it voided) and `issuedBy`.
Record: `clinic`, `invoice` (number, status, `paidAt`, total), `payment`
(attempt id, method, reference, amount, `receivedOn`, `recordedBy`) and
`subscription` with `old` and `new`.

Issuing voids every other open invoice of the clinic. Recording is refused
unless the amount equals the invoice's total: a partial payment is not
recorded. Exit 1 says why, in one line ending `Nothing was written.`: no such
clinic, a status that can't be given an Enterprise invoice, no active
Enterprise plan version, seats outside the plan's range, a card payment in
progress, no such invoice for the clinic, an invoice already paid or void, a
partial amount, a bank reference already recorded, a date in the future, an
invoice whose period has ended, a subscription that has moved on, a retired
plan version, the app role's URL (permission denied), or a database not
migrated to 0031. None of them writes anything. The founder voids and
reissues; nothing here repairs an invoice.

If the connection drops during `COMMIT`, the outcome is not known. As the
owner, look at `subscription_invoices` and `subscription_bank_invoices`; for a
recorded transfer also `subscription_invoice_attempts`,
`subscription_bank_transfers` and the clinic's last `subscription_events` row.
Do not run it again before you have looked.

**Seat limit.** Every clinic has a seat limit, `clinics.seat_limit`, equal to
its subscription's `seats`. A seat is an active membership of the clinic,
owners included; a deactivated membership doesn't count. A new clinic gets 5.
A clinic that existed before `0012_seat_limit.sql` got the larger of 5 and its
active memberships. `0019` moved any clinic whose seats had drifted from its
limit so that its seats equal the limit. The limit is enforced where an owner
adds or reactivates a therapist (`0013_seat_enforce.sql`, #110): both are
refused once the clinic's seats in use reach its limit. Nothing else is
limited, and lowering the limit deactivates no one (see "Adding, deactivating
and reactivating therapists" below). By hand in psql, in one transaction, as
the owner: `SELECT set_config('mada.subscription_cause', 'founder', true);`
then `UPDATE subscriptions SET seats = <n>, reason = '<why>' WHERE clinic_id = '<id>';`

**Plans.** Each plan version (`0017_plans.sql`, #128) is one row of `plans`:
a code (`individual`, `clinic` or `enterprise`), a version number, the
Arabic and English names, the price per seat, the least and most seats, the
report allowance per seat (`unlimited` is stored as null), the features, and
whether it is active and public. The price is a whole number of halalas
(1 SAR = 100 halalas), typed as ASCII digits: no point, no sign. The two plan
forms above can't be combined with any option of the other forms. Giving
`--plan-code` creates the next version of that code, and in the same
transaction retires the code's current active version, so one version of each
code is active. A version's price, seats, allowance, features and key can't be
changed afterwards; to change one, create a new version. Only the names,
`public` and `active` can change. `--retire-plan` with `--plan-version`
retires one version and nothing else; one that is already retired exits 0 and
changes nothing. A tier has rules the command checks before it connects: an
individual version has exactly 1 seat and a numeric allowance; a clinic
version has at least 2 seats, an unlimited allowance and the
`impact_dashboard` feature; an enterprise version is never public.
`--features` is `none` or a comma-separated list of known names.

Before connecting, a create run prints the price in SAR as its first stderr
line, for example `founder: price per seat: <sar> SAR per month (<halalas>
halalas). …`. On exit 0, stdout is one line of JSON with the stored version
(`plan`, including `pricePerSeatSar`) and `retiredVersion` (null when none
was active); a retire run prints `{"plan":{"code":"…","version":n},"active":{"old":true,"new":false}}`.
**Check the SAR line and `pricePerSeatSar` against the price you meant before
you announce the version.** If the connection drops during `COMMIT`, the last
line says the outcome is not known; look at the `plans` table as the owner
before running again. Nothing seeds a plan: a database has none until this
command creates one.

**`seat_limit_events`** has one row per clinic created and per change of its
limit: `old_limit` (null for a new clinic), `new_limit`, `actor`, `db_role`,
`at` and `source`, where the change came from: `owner`, `payment`,
`scheduled_job` or `founder` (the subscription causes of 0018), `migration`,
`clinic_created` or `direct` (a change written straight to `clinics` before
0019). A trigger on `clinics` writes it, with the database role as `actor`
unless `mada.seat_limit_by` is set in that transaction; `db_role` is always
the database role. Each clinic that existed before 0012 has one row with actor
`0012_seat_limit.sql` and source `migration`. The app role can't read or
change it. To look, as the owner (for example after a subscription run whose
`COMMIT` outcome is not known):
`SELECT * FROM seat_limit_events WHERE clinic_id = '<id>' ORDER BY id;`

**The owner URL.** The command reads `DATABASE_OWNER_URL` from its own process
environment and nothing else: no env file, and no fallback to `DATABASE_URL`
or to the `PG*` variables (`PGHOST`, `PGUSER` and the rest). Set it for that
one command and never `export` it. The server migrates and seeds
with whatever `DATABASE_OWNER_URL` its process has, so an exported production
URL followed by `npm run dev` in the same shell migrates production from the
checked-out branch.

For a database on Railway, enter the four lines below one at a time. The
first reads the owner URL (the one with the public host) without showing it.
After the first line the shell prints nothing and waits. If it prints
anything, do not paste. Otherwise paste the URL and press Enter. The second
line only says whether the URL already has a query string. If it has, write
`&sslmode=no-verify` in place of `?sslmode=no-verify` in the third line. The
last line forgets the URL.

```
read -rs OWNER_URL
case "$OWNER_URL" in *\?*) echo "has a query string: append &sslmode=no-verify";; *) echo "no query string";; esac
DATABASE_OWNER_URL="${OWNER_URL}?sslmode=no-verify" node scripts/founder.mjs <arguments>
unset OWNER_URL
```

**Encryption.** `pg` connects unencrypted unless the URL carries an `sslmode`
parameter. Without TLS the session travels in the clear, and so does the
password if the server asks for cleartext authentication.
`sslmode=no-verify` encrypts without checking the certificate: it stops
eavesdropping, but someone able to intercept the connection could still read
or change the session. If a run with it says `could not connect`, stop and
decide before dropping the parameter.

**Check the target first.** Once connected, the command prints where it is
about to write, on a refused run too:
`founder: target: host …, port …, database …, role …`. Before a real run, run
it with `--clinic-id no-such-clinic --owner-name x --email x@example.com`.
That exits 1 and can't write. Compare the host and port it prints with the
Railway dashboard for the environment you mean: staging was duplicated from
production, so the database and role names don't tell them apart.

A local database has no TLS and no password in its URL, so the URL is typed
inline. Migrate the database first. Opening the app no longer does it:
signed-out traffic with no cookie never reaches the database, so a new
migration applies only on the first request that does (one carrying a
well-formed `mada_session` cookie, or a code request or check). Start the dev
server and send one code request, or submit the sign-in form once:

```bash
curl -X POST localhost:3210/api/auth/code -H 'content-type: application/json' -d '{"identifier":"x@example.com"}'
DATABASE_OWNER_URL='postgres://<you>@localhost:<port>/mada' node scripts/founder.mjs --clinic-id c1 --owner-name '<name>' --email '<address>'
```

### Scheduled subscription job

`scripts/subscription-job.mjs` (#133) moves each clinic's subscription on when
one of its dates passes. It runs as the database owner role, on a Railway cron
service, and exits when it is done.

| From | When | To |
|---|---|---|
| `trialing`, `comped`, `cancelled` | `current_period_end` has passed | `read_only` |
| `active` | `current_period_end` has passed | `past_due` (renewal is due; nothing charges yet) |
| `past_due` | `current_period_end` + 14 × 24 h has passed | `read_only` |

A row with no end, and a `read_only` row, never move. A run after missed runs
applies everything that came due meanwhile; a clinic whose period ended more
than 14 days ago goes `past_due` and then `read_only` in one run, with one
`subscription_events` row per step (cause `scheduled_job`). Only `status`
changes. Ends are instants: a comp whose last day is D (`--comp-end D`) is
stored as 00:00 Riyadh on D+1 and flips at or after that.

The job refuses a role that is neither a superuser nor `BYPASSRLS`. One clinic
failing (a held lock, a dropped connection) does not stop the others; it is
listed in `failed`, reported to Sentry, and tried again next run.

| Exit | Meaning |
|---|---|
| 0 | No clinic failed. stdout is one JSON line: `target` (host, port, database, role), `now`, `changed` (clinicId, from, to, one per step) and `failed`. |
| 1 | A run-level failure (connect, role, listing): stdout is empty and stderr has one line. Or some clinics failed: stdout is the JSON line and stderr has `subscription-job: clinic <id> failed (<code>).` for each. |
| 2 | `DATABASE_OWNER_URL` is missing, has the wrong scheme or can't be read. No connection was opened. |

By hand:

```bash
DATABASE_OWNER_URL='postgres://<you>@localhost:<port>/mada' node scripts/subscription-job.mjs
```

**Railway cron service** (staging first, then production):

1. In the Mada project, environment `staging`: New → GitHub Repo → this repo,
   as a new service named `subscription-job`.
   - Settings → Source branch `staging` (`main` in production).
   - Deploy → Start Command `node scripts/subscription-job.mjs`.
   - Cron Schedule `5 * * * *` (hourly at minute 5, UTC; 00:00 Riyadh is 21:00
     UTC, so end-of-day flips happen at 00:05 Riyadh).
   - Restart Policy: Never. No domain, no volume, no healthcheck path.
   - Build: leave the default (the full Next build; if it fails on
     `next/font/google` with no code cause, re-run the deploy).
2. Variables on that service only: `DATABASE_OWNER_URL` and `SENTRY_DSN`, as
   reference variables to the app service's values in the same environment
   (check the app service's name with `describe-environment` first). Nothing
   else: no `DATABASE_URL`, no model or STT keys.
3. Push this commit to staging and wait for the deploy, then trigger a run
   ("Run now", or `run-cron`). The log must show the JSON line with
   `target.host` = that environment's database host, `failed: []`, exit 0. In
   production the first run must show `changed: []`.
4. Sentry check on staging: set `DATABASE_OWNER_URL` empty, run once: exit 2
   and an issue with `job: subscription-transitions` and
   `environment: staging`. Then restore it.
5. After a day the cron history shows hourly runs, all exit 0. Add a Sentry
   alert on new issues tagged `job: subscription-transitions`.

### Scheduled audio cleanup

`scripts/audio-cleanup.mjs` (#265) is a caller: it sends
`POST /api/audio/cleanup` to the app with `Authorization: Bearer <secret>`. The
deletion runs inside the app, because the audio is on the app service's volume,
which a cron service can't mount.

What a run deletes:

- Only regular files two levels down in `recordings/`. Directories, symlinks
  and strays are never touched.
- A file's age is its mtime.
- Audio whose text is already stored: deleted on the next run, at any age.
- Other audio: deleted 7 days after upload.
- Orphans (audio no session points to): deleted by the same 7-day rule.
- Every clinic is covered, read-only ones included.
- If any clinic fails to answer, files in directories that match no recording are kept for that run.

The app answers with counts only: `done`, `expired`, `orphaned`, `kept`,
`failed`, `clinics_failed`.

| Exit | Meaning |
| --- | --- |
| 0 | The app answered 200 and nothing failed. stdout is the app's body, one line. |
| 1 | The app could not be reached, answered something other than 200, answered 200 without a usable report, or the 200 has `failed + clinics_failed > 0` (stdout is the body in that last case only). |
| 2 | `MADA_APP_URL` or `MADA_AUDIO_CLEANUP_SECRET` is missing or not usable. Nothing was sent. |

Failures of the caller go to Sentry with the tag `job: audio-cleanup` (stage
`config` or `call`). The app reports file, clinic and run failures with the
same tag. `SENTRY_DSN` is optional.

Running the script against a local server deletes audio from that server's
`./data`. Don't point `MADA_APP_URL` at one you want to keep.

The cleanup only reads real directories and only unlinks regular files, but Node has no `unlinkat`, so something that can already write to the volume and swaps a recording directory for a symlink mid-run could redirect a deletion; the app never creates symlinks.

**Backups.** As of 2026-12-24 neither the production nor the staging app
volume has backups or a backup schedule (Railway, mada-app, Backups tab), so
deleted audio is not kept in any volume backup. If a schedule is turned on
later, each backup holds the audio that was on the volume when it was taken,
until Railway expires that backup (the expiry is shown per backup). Restoring
one brings that audio back until the next run deletes it again: text-stored
audio at once, other audio once its file is 7 days old by mtime. Postgres
backups are separate and hold no audio.

**Railway cron service** (staging first, then production):

1. Create a service `audio-cleanup` from this repo.
   - Start Command: `node scripts/audio-cleanup.mjs`.
   - Cron Schedule: `35 * * * *` (hourly, at minute 35 UTC).
   - Restart Policy: Never. No volume, no domain, no healthcheck path.
2. Variables on `audio-cleanup`: `MADA_APP_URL` is that environment's public
   URL; `MADA_AUDIO_CLEANUP_SECRET` and `SENTRY_DSN` are reference variables to
   the app service's values. The app service also needs
   `MADA_AUDIO_CLEANUP_SECRET` (at least 32 characters).
3. After the deploy, "Run now": the log shows one JSON line and the exit is 0.
   In production the first run's `done` count includes the audio left from
   before #264.

### Login codes

Sign-in (#46) proves who is typing with an 8-digit code that lasts 10
minutes and works once. Two JSON routes, `POST` only:

- `POST /api/auth/code` with `{"identifier": "<phone or email>"}` asks for a
  code. Every well-formed identifier gets the same answer, `{"ok":true}`,
  whether or not an account has it.
- `POST /api/auth/code/check` with `{"identifier": …, "code": …}` checks it.
  A correct code is used up and signs the account in (see below).

Errors are `{"error": "<code>"}`: 400 `invalid_json`, `invalid_identifier`,
`invalid_code_format`; 401 `invalid_code`; 429 `too_many_requests`,
`too_many_attempts`; 503 `sender_unavailable`.

**The sender.** There is no email or SMS yet. The only sender writes the code
to the server log, one line per code:
`[login-code] to=<phone or email> code=<8 digits>`. It runs only where
`RAILWAY_ENVIRONMENT_NAME`, trimmed and lower-cased, is empty (unset, as
locally) or `staging`. Anywhere else, production included, a code request
answers 503 `sender_unavailable`, logs an `[auth] login code sender "log"
refused: …` line, and writes nothing. So anyone who can read the staging log
can sign in as anyone there.

**The client address.** The caps per address read the `X-Real-IP` header,
which Railway's edge is documented to set, and no other header. A missing or malformed value
counts as `unknown`, one shared bucket.

### Sign-up

A person who proves they own an email gets a clinic, an owner account and the
30-day trial (#271). The screens are at `/signup` (#273), linked from
`/signin`: the clinic name, your name and the email, then the emailed code with
a terms checkbox, then a full load to `/dashboard`. The three details are kept
in the tab's `sessionStorage` and the step is in the URL (`/signup#code`), so a
refresh or back keeps them; the code and the checkbox are never stored. A
signed-in visitor is sent to the dashboard. Behind the screens are two JSON
routes, `POST` only:

- `POST /api/auth/signup/code` with `{"email": "<email>"}` asks for a code.
  Every well-formed email gets the same answer, `{"ok":true}`, whether or not
  an account has it, and a code is sent to it either way.
- `POST /api/auth/signup` with `{"email": …, "code": …, "clinicName": …,
  "ownerName": …, "termsVersion": …}` checks the code and creates the clinic
  in one transaction. A 200 answers `{"ok":true}` and signs the new owner in
  (the cookie below). `termsVersion` must equal `TERMS_VERSION` in
  `lib/terms.ts`; the version and the time are recorded.

The terms and the privacy text are at `/terms` and `/privacy`, open pages that
are placeholders for now. A change to either text changes `TERMS_VERSION` and
`TERMS_DATE` in `lib/terms.ts` in the same PR.

The code is 8 digits, lasts 10 minutes, works once, and a new one retires the
older ones. A phone number can't sign up. A correct code for an email that
already has an account answers as a wrong one does: the person signs in
instead.

Errors are `{"error": "<code>"}`: 400 `invalid_json`, `invalid_email`,
`invalid_code_format`, `invalid_clinic_name`, `invalid_owner_name`; 409
`terms_outdated`; 401 `invalid_code`; 429 `too_many_requests`,
`too_many_attempts`; 503 `sender_unavailable`.

**Caps**, over 15 minutes and separate from sign-in's: 3 code requests per
email and 20 per address; 5 failed completions per email, after which the
correct code is refused too, and 20 per address.

**Production.** The sender is sign-in's (below), so until real email delivery
exists (#50) a code request answers 503 in production and no clinic can be
created there. Once it exists, sign-up is open.

### Sign-in and sign-out

Three pages: `/signin` asks for the phone or email, then the code, and lands on
`/dashboard`; `/signup` creates a new clinic (above); `/signout` asks before
signing out of this device.

Everything else requires sign-in (#47), except the patient handout
(`/h/<token>` and its log route), `/signin`, `/signup`, `/signout`,
`/terms`, `/privacy`, the `/api/auth/*` routes and the Sentry debug route. A signed-out page load answers 307 to
`/signin`; a signed-out API request answers 401 `{"error":"signed_out"}`. In
an open page, the next API call that answers 401 `signed_out` sends the browser
to `/signin` with a full page load (#68), except while a recording still has
audio to upload; then the voice box asks the user to sign in in a new tab, and
the redirect waits until that audio is uploaded or the voice box closes. The
clinic comes from the signed-in account's membership, looked up on every
request.

**The cookie.** A correct code check answers `{"ok":true}` with
`mada_session=<token>; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax`. It
is also `Secure` when `X-Forwarded-Proto` is `https`, and always on Railway
(`RAILWAY_ENVIRONMENT_NAME` non-empty). The token is 32 random bytes; the
database keeps only a SHA-256 of the token with a fixed `mada-session/v1`
prefix, in `auth_sessions` (a hash of the bare token won't match). A session lasts 30 days
(720 hours) from sign-in, with no renewal. Signing in again on the same
device revokes that device's previous session.

- `GET /api/auth/session` answers 200 `{"staffId": …, "clinicId": …,
  "role": …}` or 401 `{"error":"signed_out"}`. The session is looked up on
  every request, and the clinic and role are read from the account's
  membership at that moment.
- `POST /api/auth/signout` revokes the session, clears the cookie and answers
  200 `{"ok":true}`, signed in or not.

**The origin rule.** `proxy.ts` answers 403 `{"error":"cross_origin"}` to any
`/api` request other than `GET`, `HEAD` or `OPTIONS` whose `Origin` is not
this site (`null`, unparseable, or a host that is neither `Host` nor an
`X-Forwarded-Host` entry), or whose `Sec-Fetch-Site` is neither
`same-origin` nor `none`. A request with neither header passes, as scripts
and tests send.

**Revoking by hand.** An owner deactivates a therapist on the `/staff` screen
(next section), which also ends every session the account has. To end an
account's sessions without deactivating it, or an owner's, the database owner
can still use SQL; it applies on the next request:

```sql
UPDATE auth_sessions SET revoked_at = now() WHERE staff_id = '…' AND revoked_at IS NULL;
```

### Adding, deactivating and reactivating therapists

An owner has a `/staff` screen (sidebar item `فريق العيادة`, shown to owners
only) listing every account of the clinic. On it they add a therapist (a name
and one phone or email), deactivate a therapist, and reactivate a deactivated
one. Its toolbar shows `المقاعد المستخدمة: n من m`, the seats used against the
clinic's seat limit; a deactivated account doesn't count. A therapist who
opens `/staff` is sent to `/dashboard`. Nothing is ever deleted: a
deactivated account keeps its account, membership, session rows, clinical
sessions and handouts, and its handouts still name it.

The name is trimmed and must not be empty or hold a control character. The
phone or email follows the sign-in rules (Arabic digits and spaces accepted,
email lower-cased), so whatever the therapist types at sign-in matches. The
new account is always a therapist in the owner's clinic, whatever else the
body says, and can sign in at once; nothing is sent to them. Owners are still
added with `founder.mjs`.

Deactivating sets `memberships.deactivated_at` and revokes every session of
the account at the same moment. The account is signed out on its next request
on every device, gets no new code (the request answers `{"ok":true}` as for
an unknown identifier), and a code issued before fails. A deactivated
account keeps its phone and email, so adding either again is refused in
every clinic. Phones and emails are unique across all clinics, because
sign-in finds an account by them before any clinic is known. So 409
`identifier_taken` tells an owner that the phone or email already has an
account in Mada, possibly in another clinic and possibly deactivated, and
nothing else about it. Only therapists can be deactivated, never an owner,
the caller included.

Reactivating brings back the same account: its id, name, phone, email, role,
sessions and handouts. Nothing is deleted; the only insert is its
`staff_events` row. In one transaction, with one clock reading, it revokes
every session the account still has (including one left by a sign-in that
raced the deactivation), retires its unused login codes, and then clears
`deactivated_at`, so the person signs in afresh. Reactivating an active
account changes nothing. Only the account's own clinic can reactivate it, and
only a therapist account can be reactivated: an owner deactivated by hand is
fixed by hand.

**Seat limit.** Adding a therapist and reactivating one each take a seat, so
both are refused with 409 `seat_limit_reached` once the clinic's active
memberships (owners included) reach its seat limit, and `/staff` says so in
Arabic in the add drawer or the reactivate dialog. A refusal writes nothing:
no account, membership or `staff_events` row, no session revoked, no login
code retired. Two requests sent at the same moment can't both take the last
seat: each waits its turn on the clinic's row (`0013_seat_enforce.sql`).
Deactivating a therapist frees a seat at once, for the very next request.
Lowering the limit below the seats in use deactivates no one and signs no one
out; it only refuses adds and reactivations until the seats in use are below
the limit. `founder.mjs` adding an owner isn't checked against the limit and
takes no lock on the clinic's row, so it can put a clinic over its limit,
also while an add is in flight.

**Who did it.** Each add, deactivation and reactivation also writes one row
to `staff_events` (`0011_staff_events.sql`): the clinic, the account, the
kind, the owner who acted, and the time, which is the change's own clock
reading (the account's `createdAt`, or the new `deactivated_at`). Only the
three database functions write it, in the same transaction as the change,
and only when something changed: a refusal or an `already` writes nothing.
The app role reads only its own clinic's rows and never changes them.
Nothing written before 0011, no change made by hand (a deactivation
included), and no owner made with `founder.mjs` has a row, so the list shows
no name for them. On `/staff`, under each account's name, one line says who
added it and who made its current deactivation; a reactivation is recorded
but not shown. Once `0011_staff_events.sql` is applied, a membership that has
events, as the account or as the owner who acted, can't be deleted or have
its `staff_id` or `clinic_id` changed by hand: Postgres refuses with 23503,
because the foreign keys from `staff_events` have no action.

All four routes answer 401 `{"error":"signed_out"}` signed out and 403
`{"error":"forbidden"}` to a therapist, before anything else, and every
answer is `Cache-Control: no-store`:

- `GET /api/staff`: 200 `{"staff": [...], "seats": {"used": n, "limit": n}}`,
  each account with `id`, `name`, `phone`, `email`, `role`, `active`,
  `createdAt`, `deactivatedAt`, `addedBy` and `deactivatedBy`, oldest first.
  `addedBy` is the id of the owner who added the account, or null if that
  wasn't recorded; `deactivatedBy` is the id of the owner who made its current
  deactivation, or null if the account is active or that wasn't recorded.
  `seats` gives the clinic's active memberships (owners included) and its
  seat limit.
- `POST /api/staff` with `{"name": …, "identifier": "<phone or email>"}`:
  201 `{"staff": {...}}`; 400 `invalid_json`, `invalid_name` or
  `invalid_identifier`, checked in that order; then 409 `seat_limit_reached`
  when the clinic has no free seat, whatever the phone or email; then 409
  `identifier_deactivated` when every account holding that phone or email is
  a deactivated therapist of this clinic (reactivate it instead; a re-add
  never reactivates), otherwise 409 `identifier_taken` when any account, in
  any clinic, active or not, has it.
- `POST /api/staff/<id>/deactivate`: 200 `{"ok":true}`, also when the
  account already was; 404 `not_found` for an account outside the clinic;
  409 `not_therapist` for an owner.
- `POST /api/staff/<id>/reactivate`: 200 `{"ok":true}`, also when the
  account was already active; 404 `not_found` for an account outside the
  clinic; 409 `not_therapist` for an owner; after those, 409
  `seat_limit_reached` for a deactivated therapist when the clinic has no
  free seat. The body is ignored.

Production can't send login codes until #50, so an added therapist can sign
in only locally or on staging for now.

### Clinic profile

An owner has a `/settings` screen (sidebar item `إعدادات العيادة`, shown to
owners only) with the clinic's name, phone and address. A therapist who opens
it is sent to `/dashboard`. The name is the one in the sidebar, which changes
as soon as it is saved; other open tabs show it on their next full load.

All three fields are required on every save. The name (up to 100 characters)
and the address (up to 300, one line) are trimmed and lose invisible format
characters. The phone follows the sign-in rule: `+`, country code and number,
mobile or landline, with Arabic digits and separators accepted.

The name stays in `clinics.name`; the phone and address are in
`clinic_profiles` (`0034_clinic_profile.sql`), one row per clinic under
row-level security, and no row until the first save. The app role writes
neither: both go through the database function `clinic_profile_save`, which
checks that the actor is an active owner of the clinic. While a clinic is
read-only the owner sees the values and can't save.

`PUT /api/clinic/profile` takes `{"name": …, "phone": …, "address": …}` and
ignores any other field. Every answer is `Cache-Control: no-store`, checked in
this order: 401 `signed_out`; 403 `forbidden` for a therapist; 403
`clinic_read_only`; 400 `invalid_json`, `invalid_name`, `invalid_phone` or
`invalid_address`; then 200 `{"profile": {"name", "phone", "address"}}` with
the values as stored. There is no `GET`: the page reads them on the server.

Each save that changes something writes one row to `clinic_profile_events`:
the clinic, the owner who acted, the old and new name, phone and address, and
the time. A save that changes nothing writes nothing. The app role has no
grant on that table and no screen shows it.

### Clinic logo

The owner uploads, replaces and removes the clinic's logo on `/settings`, below
the profile, with a preview. PNG or JPEG only, up to 1 MiB (1,048,576 bytes)
and 4096 pixels a side. The file's structure is checked, not its name or the
request's `Content-Type`; pixels aren't decoded, and nothing is cropped,
resized or stripped of metadata.

The bytes are in `clinic_logos` (`0035_clinic_logo.sql`), one row per clinic
under row-level security. The app role can only read it: changes go through the
database function `clinic_logo_set`, which checks that the actor is an active
owner of the clinic.

`/api/clinic/logo` is for the owner; every answer is `Cache-Control: no-store`.
All three methods answer 401 `signed_out`, then 403 `forbidden` for a
therapist.

- `GET` gives the stored bytes with their type, or 404 `not_found`.
- `PUT` takes the file as the request body. In order: 403 `clinic_read_only`,
  413 `image_too_large`, 400 `invalid_image` or `invalid_dimensions`, then 200
  `{"logo": {"version"}}`, the version being the file's SHA-256.
- `DELETE` answers 403 `clinic_read_only` or 200 `{"logo": null}`, also when
  there was no logo.

Each change writes one row to `clinic_logo_events`: the clinic, the owner who
acted, the old and new SHA-256 and the time. Saving the same file again, or
removing when there is none, writes nothing. While a clinic is read-only the
owner sees the logo and can't change it.

### Who opened or changed a patient's data

Opening a patient's data, and each clinical change listed below, writes a row
to `audit_events` (`0014_audit_events.sql`, widened by
`0015_audit_changes.sql` and `0016_audit_reads.sql`): the clinic, the
signed-in account, the patient, the kind, the session (for every kind but
`patient_opened`, `patient_created` and `audit_opened`) and the time, which
is the database's clock at the insert.
The account is always the request's sign-in; nothing in the URL, headers or
body can name another. A row holds no value: it says that something was
opened or changed, by whom and when, never what the text was or became.

**Opens.** A 200 answer of four requests:

- `GET /api/patients/<id>` (the patient screen): one `patient_opened` row.
- `GET /api/sessions/<id>` (the session screen): one `session_opened` row,
  with the session and its patient.
- `GET /api/sessions`, bare or with `?patientId=`: one `patient_opened` row
  for each distinct patient among the sessions it returns, in patient-id
  order, all in one transaction. An empty list writes nothing and is still
  200. No screen sends this request.
- `GET /api/patients/<id>/audit` (the owner's view of the record, #113): one
  `audit_opened` row.

There is one row per 200 and no de-duplication: a reload and a
`HEAD` each write another. A 401 or a 404 writes none. The read and the insert share one
transaction, so data never leaves without a committed row. On the patient
route that transaction commits before the sessions
and adherence are read; if one of those then fails, the answer is 500 and the
row stays.

**Changes (#112).** Six kinds, each written in the transaction of the change
it records, so both are kept or neither is:

- `POST /api/patients`: one `patient_created` row for every 201.
- `PATCH /api/sessions/<id>` (the wizard's autosave), one row for each of
  these whose stored value differs after the save from before it, in this
  order, so at most three per save:
  - `diagnosis_changed`: the approved diagnosis (`dx`) differs. Set, changed
    and cleared alike; there is no separate approve action.
  - `report_changed`: the report differs, however the text came (generated,
    pasted or typed; a generated draft is stored by the next autosave like
    any other edit).
  - `report_sealed`: the report is sealed and wasn't, or its seal's date
    changed while it stayed sealed.
  - `report_unsealed`: the report was sealed and no longer is.
- `POST /api/sessions/<id>/finish`: one `session_finished` row for the first
  finish. A repeat changes nothing and writes none.

A change is a difference in the stored row, not a field present in the
request: the wizard sends all 17 draft fields on every save, and the values
are compared (plain string inequality, no trimming) under the row's lock, so
a save that waited behind another compares against what that one committed.
A save that changes none of the three writes no row. Typing in the diagnosis
or the report writes one row per save that changed it, at most one per 0.8 s
pause, with no de-duplication. A 401, 404, 400 or 409 writes none. A sealed
report's text can still be changed by a direct `PATCH`; that is recorded as
`report_changed`, not prevented.

**Changes that are not recorded.** Starting a session, consent, every other
draft field (the dialogue, the assessment, the plan, the exercises, the
step), recordings and the handout's logs. The model's
suggestion (`suggestedDx`) stays on the session row and has no kind: a save
that only stores it writes no row, and neither do `suggest` and
`POST /api/report`. Nothing in the app edits a patient, so there is no kind
for that either.

**What doesn't, and why.** Every other route and server page that returns
patient data is exempt, by the owner's decision on #111:

- The three patient lists (`GET /api/patients`, `/api/dashboard`,
  `/api/followup`): they name no single patient and load on every visit.
- Replies to a change #112 doesn't record (`POST /api/sessions` and
  `consent`): they return the session with no row.
- Requests the session screen sends after its open (`suggest` and the
  recording routes): autosave and the recorder's poll would write a row every
  second.
- `POST /api/report`: it reads nothing stored.
- The patient's own handout (`/h/<token>`, `POST /api/handout/<token>/log`):
  out of scope for #111.
- The `/session` page: it reads the session list only to find the latest
  draft's id.

So a member who calls one of those two, or an in-session request, directly
gets that session's data with no row. So does a `PATCH` that changes nothing
recorded (an empty body is enough) and a repeat `finish`: their reply is the
session, and only a change writes a row. The lists show every patient's name
and phone with no row. `tests/audit-inventory.ts` lists every handler and every
other file under `app/` as recorded or exempt, and a new one fails
`audit-inventory.test.ts` until someone classifies it there.

**If an open's row can't be written, nothing is shown.** The request answers 503
`{"error":"access_not_recorded"}` with `Cache-Control: no-store` and no
patient data, and no row of that request is kept (for the session list: one
refused patient refuses the whole list). An unknown id is still 404, and a
signed-out request still 401. Both screens then show
`تعذّر فتح بيانات المريض الآن. حاول مرة أخرى بعد قليل.`
in place of the patient or session. The only
trace is one server log line with the Postgres error code and nothing else,
such as `[access] audit_events insert failed: 42501` (`unknown` when the
error has no code). Sentry sees nothing: a returned 503 isn't an exception.
While the insert is broken, every patient and session screen is refused and
the lists still load.

**If a change's row can't be written, the change isn't saved.** The request
answers 503 `{"error":"change_not_recorded"}` with `Cache-Control: no-store`,
and nothing of it is kept: no patient; no field of the save (one that changes
the dialogue and the diagnosis together is refused whole, and so is one whose
second or third row is refused); for a finish, the session stays a draft.
The log line is the same one. Each screen shows what
it already shows for a failed save:

- The patient form: `تعذّر حفظ المريض`.
- The session wizard: the hint `تعذّر الحفظ — يُعاد تلقائياً`, and it retries
  4.8 s after each failed save (a 4 s timer, then the 0.8 s debounce).
- Finishing: `تعذّر حفظ الجلسة`, and the wizard stays open.

Only a request that needs a row can be refused. With the insert broken, a
save that changes nothing recorded (the dialogue alone, an empty body), a
repeat finish, and every 401, 404, 400 and 409 answer as they always do. But
the wizard sends every field each time, so once a diagnosis or report edit is
pending in a tab, that tab's later saves are refused with it, the dialogue
included, until the insert works again.

**Append-only.** The app role (`mada_app`) may `INSERT` and, since 0016,
`SELECT`, and only rows of the clinic it is acting for (row-level security,
enabled and forced). It has no `UPDATE`, `DELETE` or `TRUNCATE`, so the app
can't change or remove the record. Only `openPatientAudit` in
`lib/server/db.ts` reads it, for the owner's screen below. The role that runs
migrations is not restrained.

**The owner's screen (#113).** On a patient's screen the clinic's owner sees
one more button, `سجل الاطلاع والتعديل`, which opens `/patients/<id>/audit`:
every row of that patient's record, newest first (the database's time, then
the row's id), with the time in the clinic's zone (Asia/Riyadh), the account's
current name, the kind in Arabic and, for a session's kinds, the session's
date. There is no cap, no paging and no grouping: each autosave's
`report_changed` row is listed. The page sends a therapist to `/dashboard`
and a signed-out request to `/signin`; it reads no patient data itself, and an
unknown id shows `المريض غير موجود.` rather than a 404.

Its API, `GET /api/patients/<id>/audit`, answers in this order, every answer
with `Cache-Control: no-store`: 401 `signed_out`; 403 `forbidden` for any
account that isn't an owner, whatever the patient; 404 `not_found` for an
unknown or another clinic's patient; 503 `access_not_recorded` when the view's
own `audit_opened` row can't be written; otherwise 200
`{ patient: { id, name }, entries }`. A 401, 403 or 404 writes no row. The
answer always includes its own row, because the insert and the read share one
transaction. It is the first entry unless requests overlap: the read runs in
READ COMMITTED, so it also sees rows other requests committed in the meantime,
and one of those can carry the same or a later `at` than this view's row (the
database's clock is read at each insert, and commits can land out of order).
Entries are ordered newest by `at`, then id, so when two writes race the first
entry may be another request's row, not the one this request wrote. A read that fails after the insert is a
500, and the row rolls back with it. A `HEAD` writes a row too, as on #111's
routes.

The screen always shows this note:
`يبدأ هذا السجل من تاريخ تفعيله في العيادة ولا يشمل ما قبله. ولا يشمل عرض القوائم أو المواعيد أو الفواتير أو نشرة المريض، ولا تعديل التقييم أو الخطة أو التمارين، ولا موافقة المريض على التسجيل، ولا ما يعود من بيانات بعد الحفظ.`
Nothing is backfilled: no open from before 0014, no change from before 0015
and no view from before 0016. Rows are never pruned. To read the whole
clinic's record, use the owner role, for example
`SELECT kind, count(*) FROM audit_events GROUP BY 1`.

**Pinned rows.** Once an account has a row, its membership can't be deleted
or have its `staff_id` or `clinic_id` changed by hand, and the same goes for
a patient or a session that has rows: Postgres refuses with 23503, because
the foreign keys from `audit_events` have no action. Since 0015 that starts
at a patient's creation: a patient added through the app has its
`patient_created` row from its first transaction, and the account that added
it is pinned with it.

### Impact numbers

`GET /api/impact?from=YYYY-MM-DD&to=YYYY-MM-DD` gives the clinic's owner four
numbers for a period. Both days are included and are calendar days in Riyadh
time. `to` can't be after today, and a period is at most 366 days. Answers: 401
`signed_out`, 403 `forbidden` for a therapist, 403 `not_in_plan`, 400
`invalid_period`, then 200. A clinic is in the plan when its subscription is
trialing, has no plan set, or is on a plan version with `impact_dashboard`. The
owner sees these numbers, and can print them, on the `/impact` screen.
It works while the clinic is read-only, writes nothing and is never cached. It
holds no names or identifiers and only the signed-in clinic's data.

- **Sessions documented** (`sessionsDocumented`): sessions finished in the
  period.
- **Handouts used** (`handoutsUsed`): of the sessions finished in the period that
  gave exercises, the share whose handout has at least one ticked exercise or
  pain reading, dated from the finish day to the end of the period.
- **Adherence** (`adherence`): exercises ticked divided by exercises expected, as
  on the follow-up screen but over the whole period instead of the last 7 days.
  Each exercise is expected once a day from the day the session is finished until
  a newer plan replaces it. Today counts as a full day. All patients' ticks and
  expected exercises are added up before dividing.
- **Change in reported pain** (`painChange`): for patients with readings on at
  least two days in the period, the last day's reading minus the first day's,
  averaged over those patients and rounded to one decimal. A reading counts only
  if it is dated on or after the day its session was finished; if one day has
  two, the later one is used. The scale is 0 (no pain) to 10. A negative number
  means less pain was reported. It doesn't say why it changed.

Each number is shown only when it rests on at least 5 patients; otherwise it is
`{"status":"not_enough_data"}`. The basis is: patients with a finished session
(sessions), with a finished session that gave exercises (handouts), with at least
one expected exercise (adherence), with readings on two days (pain).

Limits: the clinic's test entries are counted, a tick made by someone else using
the patient's link can't be told apart from the patient's, and a plan stays
expected until a newer one replaces it.

## How the core loop is built

- **Voice capture** (`lib/voice/recorder.ts`): MediaRecorder is rotated every
  15s so each segment is a standalone file. Segments upload as produced; on a
  network drop they queue in memory and retry with backoff (visible to the
  therapist as a red "reconnecting" badge), so nothing recorded before or
  during the drop is lost. Consent is captured before the first recording of a
  session and stored with a timestamp (`sessions.consentAt`); the server
  refuses to open a recording without it. A piece's audio is deleted from the
  app server once it has been processed; audio that could not be processed is
  deleted 7 days after upload by the scheduled cleanup. The transcript text
  stays on the session.
- **Transcription** (`lib/server/transcribe/queue.ts`): an in-process queue
  transcribes segments as they land, retries once when the failure was
  transient (rate limit, outage), then marks `failed` with an Arabic reason —
  which the UI surfaces as a retry button plus the message. Each segment
  records which provider produced its text and whether it was skipped as
  silence, dropped as degenerate, or answered by a fallback provider. Texts
  are appended to the dialogue strictly in segment order. Pending segments
  are re-queued after a server restart.
- **Suggestion, not decision**: the assessment summary and impressions come
  back as a draft the therapist inserts or ignores; impressions appear as
  suggestion chips beside the diagnosis field and are stored on the session
  for audit (`suggestedDx`), never auto-applied.
- **Report**: the drafting package is shown verbatim, sent to Claude, rendered
  as Markdown, editable, then sealed. Manual copy/paste remains as a fallback
  mode but is never required.
- **Persistence**: Postgres via `pg`, one pool per process; schema changes are
  forward-only SQL files in `migrations/`. Audio is held under
  `MADA_DATA_DIR/recordings` only until it is deleted (see Voice capture).
  Session drafts autosave
  (debounced, deduped) and can be resumed from the patient file; refresh and
  server restart lose nothing. A finished session refuses further saves (409
  not_draft); a tab that still had edits reloads it, shows it as finished and
  says the late edits weren't kept.
- **Patient page** (`/h/[token]`): unguessable token, no login, mobile-first.
  Daily check-off per exercise and a 0–10 pain score, written to
  `adherence`/`pain_logs`. The follow-up screen computes adherence as checked
  exercise-days ÷ (exercises × days) over the last 7 days of the current plan —
  `—` until a plan exists, never a made-up number.

## Intentionally stubbed / placeholder for the demo

- **Exercise descriptions and illustrations are placeholders** — flagged in
  `lib/data/exercises.ts`, in the generator `scripts/gen-exercise-svgs.mjs`,
  and on the therapist's exercises card. The clinical lead replaces them.
- **Videos** are live public demonstrations from hospital/physio channels (NUH
  Physiotherapy, HSS, TSAOG, POGO Physio, …), verified via YouTube oEmbed, for
  back, neck, neck-strain and knee (18 exercises). Shoulder, ankle and post-op
  entries render an honest "no video yet" tile until the clinic supplies its
  own unlisted links.
- **Reference library**: only the low-back entry is approved (as in the
  prototype); other cases show "awaiting preparation".
- Appointments, patient invoices and inventory have no screens or routes (#262). Their tables and rows stay and the owner's export includes them.
- **Not built** (per scope): authentication, roles, multi-clinic, VAT/e-invoice,
  payments, reminders, dashboards beyond the prototype's, own video
  hosting.
- **Demo identity:** the clinic name comes from `clinics` (#47) and the
  therapist's from the signed-in account (#48); nothing is hardcoded.

## Verification

Scripts in `verify/` drive a real Chromium against a running instance:

```bash
# Arabic dialogue for the fake microphone (macOS voice)
say -v Majed -r 165 -o .verify-out/dialogue.aiff "الطبيب: السلام عليكم، وش اللي جابك اليوم؟ …"
ffmpeg -i .verify-out/dialogue.aiff -ar 48000 -ac 1 -acodec pcm_s16le .verify-out/dialogue.wav

node verify/smoke.mjs   # every screen loads, zero console errors (BASE=https://… for a deploy)
node verify/e2e.mjs     # the full loop: consent → record → 35s network drop → transcript →
                        # suggestion → approval → report → seal → handout → patient phone →
                        # adherence/pain → follow-up → refresh → server restart
MINUTES=40 node verify/soak.mjs   # long recording with a 30s drop every 2 minutes
node verify/therapist.mjs         # obsolete since #48 (tests the removed picker)
node verify/stt.mjs               # transcription resilience (starts its own production servers on 3210):
                                  # long silences → no hallucination; bad OpenAI key → Groq failover named in
                                  # the UI; out-of-credit → Arabic message on screen, switch + retry recovers;
                                  # picker persists and applies mid-recording; nothing configured → clear state.
                                  # ONLY=3,4 runs a subset. Needs `next build` and these fixtures (below).
node verify/sentry.mjs            # server + client throws reach a local stand-in for Sentry with stack
                                  # frames and no body/cookies/headers/query/token. Build first with
                                  # NEXT_PUBLIC_SENTRY_DSN=http://public@localhost:18556/1. Pass a deploy
                                  # URL instead to fire both throws at the real Sentry.
# fixtures for verify/stt.mjs:
say -v Majed -r 165 -o .verify-out/stt-a.aiff "الأخصائي: السلام عليكم، وش اللي جابك اليوم؟ المريض: عندي ألم في أسفل الظهر من شهر تقريباً، يزيد لما أجلس طويل ويخف لما أمشي."
say -v Majed -r 165 -o .verify-out/stt-b.aiff "الأخصائي: طيب، بنسوي فحص لمدى الحركة، وبنبدأ تمارين تقوية عضلات الظهر ثلاث مرات في الأسبوع."
for x in a b; do ffmpeg -y -i .verify-out/stt-$x.aiff -ar 48000 -ac 1 -acodec pcm_s16le .verify-out/stt-$x.wav; done
ffmpeg -y -f lavfi -i anullsrc=r=48000:cl=mono -t 26 .verify-out/sil26.wav
ffmpeg -y -f lavfi -i anullsrc=r=48000:cl=mono -t 22 .verify-out/sil22.wav
ffmpeg -y -i .verify-out/stt-a.wav -i .verify-out/sil26.wav -i .verify-out/stt-b.wav -i .verify-out/sil22.wav \
  -filter_complex "[0:a][1:a][2:a][3:a]concat=n=4:v=0:a=1[a]" -map "[a]" .verify-out/stt-silences.wav
ffmpeg -y -f lavfi -i anullsrc=r=48000:cl=mono -t 15 -c:a libopus -b:a 32k .verify-out/seg-silence.ogg
ffmpeg -y -f lavfi -i "anoisesrc=r=48000:c=pink:a=0.003" -t 15 -c:a libopus -b:a 32k .verify-out/seg-noise.ogg
ffmpeg -y -i .verify-out/stt-b.wav -t 4 .verify-out/b4.wav
ffmpeg -y -i .verify-out/b4.wav -i .verify-out/sil22.wav -filter_complex "[0:a][1:a]concat=n=2:v=0:a=1[a]" -map "[a]" -t 15 -c:a libopus -b:a 32k .verify-out/seg-short.ogg
ffmpeg -y -i .verify-out/stt-a.wav -c:a libopus -b:a 32k .verify-out/seg-speech.ogg
```

**Therapist attribution.** `POST /api/sessions` records the signed-in account
in `sessions.staff_id` and stamps its `staff.name` onto
`sessions.therapistName`, in one transaction; neither is ever patched, and
nothing in the request sets them. Reports, the seal line, the printable
handout and the patient page (`/h`) read the stamped name. Rows from before
#48 with no name were backfilled by `0007_session_staff.sql`. The sidebar
shows the account, the clinic and a sign-out link. Schema changes are
forward-only files in `migrations/`, never an edit to an applied one.

What was verified on this machine is listed under "Verification results" below.

## Verification results (this machine, 2026-08-31)

Run against the production build (`next build && next start -p 3210`), local
whisper.cpp provider, real Chromium with a fake microphone playing a 69s
synthesised Arabic clinic dialogue (`verify/e2e.mjs`, `.verify-out/e2e-prod.log`):

| # | Requirement | Result |
|---|---|---|
| 1 | Real session recorded through the microphone → Arabic transcript | ✅ 788-char transcript containing the spoken content, segments appended in order |
| 2 | Mid-session network drop loses nothing | ✅ 35s offline while recording: red "reconnecting" badge shown, queued segments uploaded on reconnect, no failed segments. Long-run soak: see below |
| 3 | Approve impression + exercises, generate report, no copy-paste | ⚠️ **Blocked by environment**: the `ANTHROPIC_API_KEY` in `.env` is rejected by the API (`401 authentication_error: API key is invalid`). The route handlers, prompts and UI are wired and the failure surfaces cleanly (502 → visible retry message). The run used `ALLOW_NO_CLAUDE=1`, which types the assessment and pastes a report instead; the approval/seal path itself passed. Re-run `node verify/e2e.mjs` with a valid key to close this item |
| 4 | Handout reaches the patient by link, opens on a phone, QR → real videos | ✅ portal link + QR on the handout; iPhone-13 viewport, no horizontal overflow; exercise links are live YouTube videos (verified via oEmbed) |
| 5 | Patient logs completion + pain; follow-up reflects it from stored data | ✅ 2/2 exercises checked and pain 4/10 → follow-up shows ١٠٠٪ and "آخر ألم مسجّل: ٤/١٠" |
| 6 | Survives browser refresh and server restart | ✅ therapist follow-up and patient page re-checked after reload and after killing/restarting the server |
| 7 | Zero uncaught exceptions in the console across the flow | ✅ 0 console/page errors on both the therapist and patient pages (19 resource-load failures logged by Chromium *during the deliberate outage* are counted separately) |

Every screen also loads with zero console errors (`verify/smoke.mjs`), `npm run lint`
and `tsc --noEmit` are clean, and `next build` succeeds.

**Long recording** (`MINUTES=5 node verify/soak.mjs`, `.verify-out/soak.log`): 5 minutes of
continuous recording with a 30s network drop every 90s (two drops). All 20/20
segments (seq 0–19, no gaps, ~56 KB each at 32 kbps) reached the server and were
transcribed; 2,467 characters of dialogue on screen matched the autosaved row;
the queue drained within 6s of stopping; zero page errors. At this bitrate a
40-minute session is ~160 segments / ~9 MB, and nothing in the pipeline scales
with session length — the same run at `MINUTES=40` is the remaining thing to do
on the demo machine before the day.

## Ways this can fail in front of an audience — and what was done about it

| Risk | Mitigation |
|---|---|
| Clinic wifi drops mid-session | Segments queue locally and retry; badge shows it; nothing lost. Verified with a 35s drop while recording. |
| Transcription provider down / no key / out of credit | Visible "not configured" state before recording; in `auto` a failing provider is skipped for the next configured one and the UI names which one answered; pinned, the segment fails with a plain Arabic reason (out of credit, bad key, rate limit, unreachable) and a retry button, and the picker under the recorder switches provider on the spot. The local whisper provider works with no internet at all. Typing is always available. |
| Silence makes the model invent text | Segments with no detectable speech are never sent; temperature 0 + Arabic domain prompt; repeated or non-Arabic output is dropped and counted on screen rather than entering the dialogue. Verified with 26s and 22s silences inside a recording. |
| Microphone permission denied / no mic / Safari quirks | Clear Arabic error with a retry; `audio/mp4` fallback for Safari's MediaRecorder. Use Chrome for the demo. |
| Claude slow or refuses | Low-effort setting keeps drafting to a few seconds; server-side refusal fallback; a failed call shows a retry message and the manual mode still exists. |
| Browser refresh or laptop restart mid-session | Draft autosaves; the patient file offers "resume the ongoing session". |
| Patient's phone can't reach the server | The link is built from the therapist's origin — demo over the same LAN with a TLS proxy, or a tunnel. Test the QR from the actual phone before the session. |
| Dialect accuracy | Whisper/gpt-4o handle Gulf dialect reasonably but not perfectly; the transcript is editable and the assessment is a suggestion. Set expectations: it drafts, the therapist owns the text. |
| Dev tools indicator / dev mode | Demo with `npm run build && npm start` — no dev overlay, faster pages. |
| Stale data from rehearsals | Delete `data/` before the demo for a clean seed. |
