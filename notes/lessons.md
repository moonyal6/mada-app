# Build lessons — clinic-system conversion

One lesson per entry, one-line summary first. Corrections and confirmed
approaches alike; nothing the code, commits, or README already record.

## Never `pkill -f "next dev"` on a shared machine
Killed the user's unrelated dev server on port 3000 while restarting mine.
Why it mattered: the other process was invisible to my task but visible to
the user. Kill by PID from `lsof -iTCP:<port>`, or start on a dedicated port
(`-p 3210`) from the outset and never touch other ports.

## `git add -A` before the ignore line lands = a 400MB blob in history
The whisper model was downloading in `vendor/` while the "server foundation"
commit ran; `/vendor` went into .gitignore only afterwards. Why it mattered:
the next commit timed out compressing the blob, and HEAD carried 414MB
toward a GitHub remote. Fix that worked: `git rm -r --cached vendor`, amend,
`git reflog expire --expire=now --all && git gc --prune=now` (838M → 400K).
Rule: write the ignore entry *before* the first artefact appears.

## Cold whisper-cli is 10× slower than a warm whisper-server
Per-invocation model load cost ~15s for a 10s clip; whisper-server with the
model resident answered the same clip in 1.5s. Why it mattered: 15s segments
would have queued behind real time on the local provider. The server is
spawned lazily (and pre-warmed from the consent dialog's /api/stt call).

## Rotate MediaRecorder per segment; don't use `timeslice`
`timeslice` chunks after the first aren't standalone (no container header),
so each would need the whole stream to decode. Stopping and restarting the
recorder every 15s makes every blob independently decodable, uploadable,
retryable and transcribable. The ~ms gap at rotation is inaudible in
dictation.٩

## Apply transcript segments in seq order; a failed one holds the cursor
Segments finish out of order (retries, queue). Appending on arrival would
scramble the dialogue. The cursor only advances past `done` segments; a
`failed` one blocks and surfaces as the visible retry button rather than
silently dropping a chunk of the session.

## `NODE_PATH` does not work for ESM scripts
Playwright scripts in the scratchpad couldn't resolve the repo's
node_modules. Keeping verification scripts inside the repo (`verify/`) fixes
resolution and makes them a deliverable.

## Turbopack picks the wrong root when a stray lockfile sits in $HOME
`/Users/moony/package-lock.json` made Next infer the home directory as the
workspace root. `turbopack.root = __dirname` in next.config.ts pins it.

## A ref read during render fails `react-hooks/refs` — latch with state instead
`shownRef.current || !!session.report` looked harmless (a "panel stays open
once shown" latch) but the lint rule is right: a ref mutation doesn't
re-render, so the latch can silently lag. `useState(!!report)` + an effect
that sets it true when the report appears is the same latch, observably.

## Playwright strict mode counts `aria-label` as the accessible name
`getByRole("button", { name: /بدء التسجيل/ })` matched both the modal's
confirm button *and* the mic button, whose `aria-label` is the same phrase.
Scope role queries to their container (`page.locator(".modal").getByRole…`)
in an app where the same Arabic verb labels several controls.

## The React-compiler lint set forbids `setState` inside effects — design around it
`react-hooks/set-state-in-effect` flagged three "obvious" patterns: latching a
flag when a prop appears, deriving `window.location.origin` on mount, and
closing a mobile menu on route change. Each had an effect-free shape: latch in
the handler that causes the change, lazy `useState(() => …)` for a
client-only value (the component never SSRs), and close the menu in the
link's `onClick`. Why it mattered: `npm run lint` is part of the build gate
and the effect versions also re-render one extra time.

## Run the browser verification against `next start`, not `next dev`
Against the dev server the final "server restart" check produced six console
errors and one aborted reload — all of them `/_next/webpack-hmr` socket
reconnects and the dev recompile racing the navigation. None exist in
production. The harness now buckets HMR noise separately and `START=prod`
restarts with `npm start`; the demo itself should run the production build for
the same reason (no dev overlay, no recompile stalls on first navigation).

## A per-device choice the server also needs belongs in a cookie, not localStorage
The therapist name is read on the server twice — by the clinic layout (so the
sidebar SSRs the right name with no hydration mismatch or flash) and by
`POST /api/sessions` (to stamp the row). localStorage would have forced a
`ready` gate in the shell and a name in every create-request body. One cookie
serves both readers; only the *list* of names, which no server code needs and
which is only read on click, stays in localStorage.

## A schema change is a new migration file, never an edit to an applied one
On SQLite, adding `therapistName` to the `CREATE TABLE IF NOT EXISTS` string
did nothing to the existing database. The same trap exists on Postgres (#30):
the runner records `0001_init.sql` by name in `schema_migrations`, so editing
that file changes fresh databases only and silently skips every deployed one.
Add `migrations/000N_<what>.sql` instead.

## Whisper on silence invents text — gate the audio, not just the output
A 15s segment with no speech came back as fluent, repeated, wrong-language
sentences, and one 2s tail segment as a plausible Arabic sentence nobody
said. Text filters (repetition ratio, script check) catch the first kind
but not the second. Why it mattered: the invented lines looked like real
dialogue in the transcript. Fix that worked: measure speech presence with
ffmpeg before sending (per-frame dBFS against the segment's own floor,
< 0.5s of voiced audio → skip), temperature 0, domain prompt, then the text
filters as the last line. Order matters: silence never reaches the model.

## A pinned provider must not fail over; only `auto` may
The consent text tells the patient where the audio goes. Failing over from
"local" to OpenAI on an error would break that promise silently. So an
explicit choice (cookie or `MADA_STT`) is used alone and fails loudly with
an Arabic reason plus the picker; `auto` is the mode that hops providers
and says which one answered.

## The cookie is the right channel for a per-device server-side choice
The provider choice has to be per device *and* readable by the server on
each segment upload, mid-recording. localStorage is neither; a per-recording
column would freeze the choice at start. Storing the raw cookie value on the
segment row at upload (and re-reading it on retry) makes "switch, then
retry" work without any provider knowledge outside the transcribe module.


## Scrubbing `event.request` is not enough — Next puts the raw path in a context
With `request` reduced to method + clean URL, the server event still carried
`?patient=…`: `onRequestError` records `contexts.nextjs.request_path` with the
query string. Only sending a real event to a local stand-in ingest and
grepping the envelope for planted values found it; the unit tests, written
from the SDK's documented fields, passed. Keep `verify/sentry.mjs` planting
values in every part of the request when the SDK is upgraded.

## Claude Code hot-loads hooks: the session that registers a guard is guarded at once
Issue #3 assumed hooks load once at session start. They don't: as soon as
the settings file registering the PreToolUse guard was written, the next
Bash call in that same session was denied. Why it mattered: the live checks
(plant a fake secret file, edit settings in a worktree) became impossible
from that session, and getting past the guard would have meant working around
it. Run anything that needs guarded paths before registering the hook, or
hand it to a human as a script.

## `next start` loads the env files, but an empty string in the process env wins
@next/env only fills a key whose process value is `undefined`, so spawning
`next start` with `SENTRY_DSN: ""` and `ANTHROPIC_API_KEY: ""` overrides the
env files without anyone reading them. Keys the spawner doesn't name still
come through. `NEXT_PUBLIC_*` is inlined at build time, so a runtime override
only covers server code. (Read in `node_modules/@next/env/dist/index.js` for
the baseline runner, #7.)

## A random ID as the sort tie-breaker makes the order random across runs
`listInvoices` sorts `date DESC, id DESC`, which reads as deterministic. But
every invoice is dated the day it's created, so within a run the order comes
from `uid()`'s random hex. Each fresh instance gave a different order and the
baseline replay failed 6 runs out of 6 on the two invoice lists, nothing else.
Fix that worked (#7b): check the sort rule on the raw response and compare the
items in a fixed order, so a reversed `ORDER BY` still fails. Look for this
before recording any list whose sort key can tie on a generated ID.

## tsc misses a dropped `await` on a write or behind `!`; type-aware lint now catches it in app/ and lib/server/
In 8a (#28), removing the `await` from `setAdherence(...)` (a void write) and
from `if (!(await setAppointmentStatus(...)))` left `tsc` and `eslint` clean:
a bare Promise statement is legal, and `!promise` is just `false`. Only the
symbol-resolving audit (in the #28 PR) flagged both. Why it matters: on
SQLite the write still lands a microtask later, so it looks fine; on Postgres
it races the response. A dropped `await` on a value that is then read
(`patient.name`) is caught by `tsc`. Since #34, `no-floating-promises` and
`no-misused-promises` run type-aware in `npm run lint` on `app/` and
`lib/server/`; `void x()` and files outside that scope are not checked.

## Commit before probing with mutations; `git checkout -- <file>` undoes your work too
Reverting a probe mutation with `git checkout -- <file>` restored the file
to HEAD, which also threw away the uncommitted refactor in those two files.
Caught because the editor reported the change; re-applied by hand. Commit
the real change first, then mutate and revert against that commit.

## Parallel sessions share one checkout — start a task in its own worktree
8b-1 ran alongside 8a. `git status` was clean at session start, but by the
time I ran `git switch -c` the 8a session had 14 uncommitted files in the
same directory; the switch moved its HEAD to my branch and my `npm run build`
replaced its `.next`. Caught within a minute, switched back, nothing lost.
Rule: when another session may be live, re-check `git status` right before
switching, and do the work in `git worktree add <scratch>/wt -b <branch> main`
with its own `npm ci`. Port 3211 is still shared, so check `lsof` before a
baseline run.

## A new leading `string` param type-checks old calls that passed one optional string
In 9b (#9), `listAppointments(date?)` became `listAppointments(clinicId, date?)`.
An unconverted `listAppointments(today)` would still compile, with the date
read as the clinic id: an empty list, no error. Same for `listInvoices` and
`listSessions` with their optional `patientId`. `tsc` only catches callers
whose arity changed. After adding a leading argument, grep every call site
of each function that had an optional parameter and check the first argument.

## Under RLS, a new auto-numbered column must be IDENTITY, not `serial`
`inventory.seq` is `GENERATED ALWAYS AS IDENTITY`, and `mada_app` inserts
into it with no grant on its sequence: Postgres doesn't check sequence
privileges for an identity column's default. A `serial` column's default is
a plain `nextval()`, which does, so the app role's insert would fail with
42501 until someone grants USAGE on the sequence. R4 (#10) would then go red,
because it expects the role's grants to be exactly 0003's list. Use IDENTITY
for new columns rather than adding a sequence grant.

## Apple git's `git grep -E` ignores `\b`; an empty ERE audit proves nothing
On this Mac (Apple Git-157), `git grep -E '\bCLINIC\b'` and `-E 'CLINIC\b'`
match nothing in a file that has `export const CLINIC`. The default (basic)
mode `git grep 'CLINIC\b'` and `-P` both match it. Write audit greps in the
default mode or with `-P`, and run the audit on main first to see it print
its known hits before trusting an empty result on the branch.

## Compare JSON amounts by numeric value, not text, before rewriting a row
In 0009 (#26) the items loop rounds each item amount and rewrites the row
only if something changed. Comparing as text would treat `250` and `250.00`
(or `150.5` and `150.50`) as different, so rows that needed nothing would be
rewritten in jsonb's spacing and fail the byte-identical checks (T3's i1,
S2's ix1). Compare `new_value <> (elem -> 'amount')::numeric` instead.

## Prove a CREATE OR REPLACE copy by diffing the extracted functions
0010 (#69) replaces 0008's `staff_add` to change one handler, and an
attribute or line dropped in the copy would silently revert. Reading it by
eye isn't proof. Cut each function out with
`awk '/^CREATE( OR REPLACE)? FUNCTION public.staff_add/,/^\$\$;/'`, rename the
first line to match, and diff: 0010's diff was added lines only. SQL copied
from a spec inside a markdown list carries the list's indent, so strip that
indent before comparing it with the file. Print each side's line count next
to the diff: two empty extractions diff clean too (zsh doesn't word-split
`$var`, so a `set -- $spec` loop extracted nothing).

## `/session` stays mounted across `?id` changes; check late replies against a live-id ref
Next keys the `/session` page segment without its search params, so the
sidebar link from `/session?id=A` to `/session` (or back/forward) swaps the
session without remounting `SessionWizard`. A reply sent for A that lands
after the switch was applied to B's screen (#82). A closure's `sessionId` is
A's for every callback created before the switch, so it can't tell. Fix that
worked: a `liveIdRef` set as the load effect's first statement and read only
in handlers, timers and promise callbacks (never in render, `react-hooks/refs`),
plus a `cancelled` flag for the load GET itself. A once-guard read from state
through `useCallback` deps is stale for callers holding an older render (the
autosave timer, `finish()`), so key it by id in a ref instead (#84). Children
with their own timers or recorders need `key={session.id}`, and data they hand
up must carry its session id, checked against `s.id` in the setState updater,
not `liveIdRef` (which moves before the new row lands) (#96). The key is also
needed for plain local state a reply sets (a suggestion panel, spinner or error
line), and a patch from an async reply goes through the wizard's
`updateFor(forId, patch)`, never the bare `update` (#97).

## A scan script written by the agent gets its backslash-u escapes decoded: write code points as numbers
In 110a (#110) the invisible-character scan had a regex class built from
backslash-u ranges. The file on disk held the literal characters instead, the
line separator among them, which ends a line inside a regex literal: `node`
stopped with "missing /". Had it parsed, it would have scanned for whatever
the decoding left. Fix that worked: no escape and no literal invisible
character in the script. Ranges are hex numbers (`[0x2000, 0x200f]`) compared
with `codePointAt`, the class is `new RegExp("\\p{Cf}", "u")`, the planted
controls come from `String.fromCodePoint`, and `LC_ALL=C grep` confirms the
script is pure ASCII before its result is trusted.

## `COMMIT` on an aborted transaction resolves: catch a statement's error inside `transaction()` and every write is dropped without a throw
In 111a (#111) the audit insert's error is caught inside `inClinic` so the
route can answer 503 instead of 500. Ran on PG 18.6 with `pg`: after the
caught error the next statement fails 25P02, and `COMMIT` resolves with
`command: "ROLLBACK"`, no error. So `transaction()` returns normally and
nothing was committed, earlier writes of the same callback included. That is
what 111a wants (all rows or none). Anywhere else it is silent data loss: a
callback that catches a query error must return a value that says so, and
run nothing more on that client (a later statement throws 25P02 and turns
the handled case into a 500).

## A result member whose `status` is a union of literals isn't narrowed away one literal at a time: test the success status first
In 112a (#112) `patchSession` returns `{ status: "patched"; session } |
{ status: "not_draft" | "not_found" | "unrecorded" }`. In the route, one
`if (result.status === "…") return` for each of the three failures, then
`result.session`, fails `tsc` (TS2339): TypeScript drops a union member only
when its whole discriminant is ruled out, and each check rules out one
literal of the second member. `if (result.status === "patched") return …`
first, then the failures, compiles. The other trap is on the return side:
`Response.json` takes anything, so a caller left unconverted after a function
starts returning a status object still compiles and sends the wrapper
(`{ patient: { status, patient } }`). Only a test of the body catches it.

## A failed `npm run build` keeps the old `.next`: a throwaway row then tests the previous mutation
In 113a (#113) two THROWAWAY rows' builds failed on the Google font fetch,
and the loop ran their tests anyway. `next start` served the `.next` left by
the row before (already reverted in git), so both rows went red for that
row's reason, not their own. Only the build log showed it. Fix that worked:
retry the build, and skip the row's test unless the build exited 0; then
rerun the skipped rows. Check each row's build exit, not just its test result.

## On PG 15+ a non-superuser can't attach a function-level SET for a custom GUC
`CREATE FUNCTION … SET mada.some_setting = 'x'` fails with 42501 unless the
owner is a superuser or holds SET on that parameter. Why it mattered: a
migration draft passed on a superuser dev role and would have failed for the
real owner. Use save, `set_config(…, true)`, restore inside the function, and
try migration DDL as a NOSUPERUSER BYPASSRLS owner before pushing.

## Under REPEATABLE READ the first statement after BEGIN takes the snapshot
`inClinic`'s `set_config` is that statement, so a read-only export sees one
snapshot from there on. Why it mattered (#132): under READ COMMITTED a patient
and session committed between two reads gave a session without its patient and
no audit row for that patient. Pass the isolation level as the trailing
optional parameter of `transaction`/`inClinic` so no other caller changes.

## After a pg client-side query timeout, close with `client.end()`, not ROLLBACK
pg keeps a timed-out query as the connection's active query, so a ROLLBACK sent
next queues behind it and waits a second ~30 s. `end()` destroys the socket when
a query is active, and closing the connection rolls the transaction back. Why it
mattered (#133): the subscription job's per-clinic failure path sent ROLLBACK and
a silent clinic took the run to ~60 s instead of ~30 s. Send no ROLLBACK after an
error; end the client, ignore errors from `end()`, go on.

## A throw from `register()` does not stop `next start` (Next 16.2.12)
`prepare()` is fired with a `.catch` that only logs "Failed to prepare server",
so the server stays up and answers 500. Why it mattered (#135): the payments
config check was meant to refuse to start by throwing; the T15 test showed the
server serving. To refuse a start, log the reason and `process.exit(1)` inside
the `NEXT_RUNTIME === "nodejs"` branch of `instrumentation.ts`.

## On PG 18 a deferred AFTER trigger runs as the role active when the event was queued
Not as the session user at COMMIT, so a deferred check needs no SECURITY DEFINER:
a later definer function owned by the owner role queues, and runs, the check as
that owner. Why it mattered (#136): the deferred lines-sum check stayed SECURITY
INVOKER like the other four functions, and a spec control that assumed the old
behaviour could never have gone red.

## Postgres reports the first failing CHECK in constraint-name order
When a row breaks several CHECKs, the error names the alphabetically first one,
so a test that expects one named CHECK must use values that break only that
rule. Why it mattered (#136): the first SI8 test list named constraints that
Postgres would never report (e.g. quantity 0 reports `_amount_check`).

## Text typed into a controlled input before hydration is erased by the next render
React keeps the DOM value while hydrating but never calls `onChange` for it, so
state stays empty and the next render writes that back: after one more keystroke
in another field (or at hydration, over a stored value) the earlier text is gone.
Take the values over from refs in a mount effect. Why it mattered (#273): confirmed
in Chromium by holding the JS chunks, typing, then releasing them; no test covers it.

## Run several browser test files with `--no-file-parallelism`
On 13 files at once (seven of them browser files, each with its own `next start`
and Chrome) the load average reached 79 and 23 tests failed on locator and
navigation timeouts. One file at a time, all 111 passed in about 9 minutes.
Why it mattered (#103): the failures looked like regressions in the change.
