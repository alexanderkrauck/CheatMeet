# Durable server processing

## User-visible boundary

Recording and the first durable Drive upload require the browser to remain open.
After `POST /api/processing/:id` acknowledges acceptance, processing/retries belong
to the server. Closing the tab does not cancel them. App polling only displays
progress; reopening or another signed-in device can hydrate the finished report.

The explicit save/analyse choice is persisted before token lookup. Interrupted
pre-acceptance uploads resume while the app is open, after authoritative job
observation and under a cross-tab Web Lock; they retain backup-only intent and
never restart an already accepted source. An uncertain POST reuses the saved
source rather than rewriting it. Empty setup drafts are not recordings. Failed
local processing stubs may accept a completed report only after full transcript
and user-field comparison; real edits and alternative versions stay protected.

The default uses saved live text. The explicit final-transcription option and
imports use the existing one-final-pass AssemblyAI reservation. An uncertain ASR
submission is never automatically sent again. Speaker ambiguity does not pause
processing: unmatched voices keep neutral labels and can be named later.
Google permission loss blocks the job without signing the person out of Firebase.

## Runtime bindings

The GitHub deployment reads these repository variables into Cloud Run:

- `PROCESSING_QUEUE`: `projects/gen-lang-client-0187125016/locations/europe-west2/queues/cheatmeet-processing`
- `PROCESSING_WORKER_URL`: `https://cheatmeet.ai.studio/api/processing/worker`
- `PROCESSING_SERVICE_ACCOUNT`: `cheatmeet-processing@gen-lang-client-0187125016.iam.gserviceaccount.com`

Existing Google OAuth, Gemini and AssemblyAI credentials remain server-held.
Runtime service account may enqueue on this queue and act as the task identity;
the Cloud Tasks service agent may mint its OIDC tokens. The public worker route
requires that exact verified identity and audience, not a browser Firebase token.
The queue is bounded to two concurrent dispatches. No always-on worker is needed.

`processingJobs` uses the configured **named** Firestore database, compare-and-set
leases and `expireAt` metadata. No transcript/audio is duplicated in this collection.
Job stage outputs are private JSON checkpoints within the original Drive meeting
folder. `bericht_daten.json` remains the interchange source of truth; the final
Firestore report remains transcript-free. Keep original and checkpoint files while
recovering a job. Do not delete transcription reservations to retry a paid submission.

## Retry / conflict semantics

Each successful step is checkpointed before moving on. Temporary failures retry
with bounded delays; permanent validation/provider rejection, missing permission,
newer user edits and uncertain ASR submissions stop or block explicitly. The worker
spends at most 200 seconds in an awaited step (one <=120 second Gemini attempt),
within the current 300 second Cloud Run request limit. Never start an unawaited
background promise after returning a successful HTTP response.

A provider refusal (HTTP 402, 429 or 503: prepaid credit used up, quota, spend
cap, overload) is not a failure
of the job. It does not use the eight-attempt budget and has its own clock
(`waitingSince`). The job backs off from 20 seconds to 15 minutes while shown as
running. At the first refusal after 30 minutes of waiting (about 36 minutes in
practice) it is parked: public state `error` with a text that says the server
keeps trying, so the meeting stays editable and deletable, while an hourly task
resumes it for up to 35 days. It finishes without a browser once the provider
accepts again. A manual restart, a newer edit (revision guard) or deleting the
meeting ends the waiting. Every other temporary failure (timeout, 5xx) keeps the
eight attempts, whatever refusals come in between. So does a refusal that arrives
after the summary of the same attempt was generated (the archive refusing to store
it): that attempt has paid, and retrying it for free would pay again each time.
The `processing_failure` log line carries the provider's own reason for a refusal;
the public job never does. A missing key or an unconfigured provider is also
reported as 503 and therefore waits; it heals once configured and the log reason
names the real cause. The transcription provider's own 402, 429 and 5xx reach the
worker as 502 and therefore count against the eight attempts.

A waiting job relies on Cloud Tasks redelivery if a worker dies mid-attempt or
the hourly enqueue fails. Queue `cheatmeet-processing` delivers a failed task at
least 8 times and keeps retrying for at least one hour (`maxAttempts` 8,
`maxRetryDuration` 3600 s, 10 s to 300 s back-off, read 2026-11-24; Cloud Tasks
stops only when both limits are reached), which covers the 240 s
lease; a redelivered stale task re-enqueues the current one. A revision without
this behaviour answers the hourly task of a parked job as done: after a rollback
such jobs keep their "tries again" text without a task and need the recovery POST.

Analysis, including awaited consumption-accounting writes, leaves the last 20
seconds of that budget for its durable checkpoint. Accounting REST calls honor
the same budget; Gemini's remaining timeout is checked again after its durable
usage begin. An accounting settlement timeout retains a visible pending entry
instead of discarding a paid response or consuming the checkpoint window.

Drive v3 can omit response ETags. The source loader verifies v2's explicit version
against v3's before-media version, then conditionally PUTs through v2 with If-Match.
A real disposable-file check verified successful conditional PUT and stale-token
HTTP412 rejection without changing the content. Firestore publishing also carries
an update-time precondition. A newer index/archive edit blocks the old job.
An inconsistent v2/v3 revision read retries without writing; it is not by itself
proof of a user edit. The canonical revision guard still blocks actual changes.

Gemini has no transactional idempotency key: a generated response lost before its
Drive checkpoint may require another billable generation. The app does not promise
exactly-once AI billing. ASR uncertainty is stricter and keeps its reservation closed.

## API / recovery

Firebase-authenticated owner endpoints: GET `/api/processing`, GET/POST
`/api/processing/:id`. POST receives durable report references and the analysis /
retranscription / Calendar options; it reads content from Drive, not an untrusted
transcript payload. GET never starts AI. POST is idempotent for an active job.
Finished/review GET responses include the full report for this device's local store.
`GET /api/processing/config` and `/api/health` expose configuration readiness only.

Recover a failed report from its saved Drive JSON through the same POST, with
`analyze:true` and no transcription option. Such a plain restart continues a
stopped run whose paid full transcript is checkpointed (same revision, past its
prepare step, and the checkpoint file is read to make sure) instead of starting
over on the live text; an explicit `retranscribe:false` or `regenerate:true`, a
missing checkpoint or an edited meeting starts a fresh run on the saved text,
and a checkpoint that cannot be read fails the request. Against such a run that
is still active and past its prepare step the same POST only returns the running
job; while it is still transcribing it is answered 409. If only audio exists,
explicitly reconstruct
the missing archive reference and request one batch pass; do not silently replace a
saved transcript. Follow job state, then read back the authoritative Drive files,
Firestore projection and fresh browser view. A successful enqueue alone is not
proof of recovery.

If every Gemini call returns 429 while usage is far below the rate limits, check
the monthly spend cap of the key's Google project in AI Studio (Spend) before
touching code: a reached cap rejects all requests until it is raised or the month
ends. If every call returns 402, the prepaid credit of the key's billing account
is used up (AI Studio, Billing: "Credit balance"): Google rejects all requests
until credits are bought there. With auto-reload switched on the credit refills
itself, up to that setting's own monthly limit. The spend cap
and the credit balance are two separate limits; raising one does not help with
the other. The key's project is not the Cloud Run project. Jobs that are waiting resume
by themselves within the hour; jobs that stopped before this behaviour existed
need the recovery POST once.

## Verification

Run `npm run lint`, `npm test`, `npm run test:pwa` and the Python deploy tests.
The deploy smoke checks configuration plus unauthenticated worker rejection.
Production acceptance must additionally prove task OIDC dispatch, actual provider
processing, completion with the initiating tab closed and saved-output read-back.
