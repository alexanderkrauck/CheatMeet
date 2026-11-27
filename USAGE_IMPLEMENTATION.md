# Provider consumption and cost estimates

## What is measured

`/usage` shows **consumption by authenticated CheatMeet account**, not by meeting participant or speaker. The existing report-derived meeting activity remains a separate section; meeting length never substitutes for billed provider usage.

The server records one `usageEvents` entry per real Gemini SDK attempt, issued live-transcription connection token, or batch submission attempt:

- **Gemini:** requested model, returned model version and response ID, input/output/thinking/cached/total token counters. Metering wraps the actual SDK call inside existing explicit retry loops, before parsing its response. Successful but invalid generated JSON is still consumption. SDK-internal retries are disabled. A missing usage block is unknown, not a free request. A call the provider itself answered with an HTTP error (the SDK's `ApiError`, status 400 to 599) is settled as `failed` with provider evidence; a timeout, abort, network failure or any other rejection stays `unknown`, because it does not show whether upstream did work. The provider's error text never enters the ledger. Omitted proto3 cache/thinking zero counters are decoded only within an otherwise complete, consistent usage block.
- **Live AssemblyAI:** microphone and system audio, plus each reconnect, have distinct events. Token issuance is not proof that a connection ran. The browser relays `Begin` and `Termination`, including provider session ID and separate session/audio seconds. These are explicitly **browser-relayed**, not server-verified invoice measurements. A lost termination, tab closure, or account change can leave unknown usage. The recorder's wall-clock meeting duration is never substituted.
- **Batch AssemblyAI:** a usage ID is saved with the existing native paid reservation before submission. Existing result polling settles that same entry from provider `audio_duration` and reported `speech_model_used`; polling and restarts do not invent additional paid runs. Unsupported reported models retain measured seconds but stay unpriced; malformed reported models use an explicit unconfirmed marker, not the requested model's tariff. Confirmed safe retries get distinct usage IDs. Uncertain submissions keep their native reservation closed. Historical reservations without a usage ID are not fabricated or resubmitted for accounting.

Attribution uses the verified Firebase UID. Optional meeting ID and archive namespace are metadata, not authority. Worker jobs retain an optional bounded name/email label derived from the matching, verified bearer token; they do not accept a submitted account label. No transcript, prompt, question, summary, audio, credential, signed download URL, or meeting title belongs in the ledger. Own-account UI may resolve a locally available meeting label; the API returns usage metadata only to the owning account.

## Durability and failures

`server/usage/index.ts` owns the recorder and HTTP surface. Production uses the server-held Firestore REST store in `server/usage/store.ts`, the configured named database, native compare-and-set, and the `usageEvents` collection. There is no in-memory production fallback and no automatic accounting-history TTL. Existing Firestore rules deny direct browser access through their catch-all rule; no public ledger permission is added.

Local development uses private `.usage-events/` files, ignored by Git; memory storage is for injected tests. A durable begin failure prevents dispatching untracked paid work. A settlement failure **after** provider work preserves the pending entry and emits a content-free diagnostic, rather than converting a successful response into another paid retry. Known terminal receipts are idempotent and cannot be overwritten by a later interruption or a different account.

Accounting is not a distributed transaction with the provider. Crashes after upstream work, missing response metadata and incomplete browser receipts remain visible gaps; this implementation does not promise exactly-once billing or historical completeness.

Worker accounting REST calls share the current processing deadline. Analysis and its awaited settlement reserve the final 20 seconds of the 200-second dispatch for the existing durable checkpoint. The SDK timeout is recomputed after durable admission, immediately before dispatch; an expired window cannot start paid work. A contended/unavailable settlement can leave a pending usage entry but returns an already paid result while checkpoint time remains. This headroom is not a guarantee that external archive writes succeed.

## Access and queries

- `GET /api/usage?start=YYYY-MM-DD&end=YYYY-MM-DD&cursor=...` uses operation-start accounting days in **Europe/Vienna**, with an exclusive end and a bounded range of at most 32 days. Each response is a bounded page; clients follow `nextCursor`, deduplicate, cancel on changes, and label partial results. Reads never call an AI/transcription provider.
- Every account can read **only its own usage**, pinned to the verified Firebase UID. There is no operator/admin exception, account selector, privilege flag, or environment-based grant. Unsupported query keys, including any `scope` or owner override, return HTTP 400 before storage is read.
- Responses contain `events`, `nextCursor`, `trackingSince`, and `historyComplete: false`, without permission/mode fields. Cursors are bound to the verified identity and exact date range; they never grant authority. Store queries and tracking-start reads require a nonempty bounded owner at both the type and runtime boundaries, always filter by that owner, and have no global-read branch. The client rejects foreign rows regardless of any injected legacy privilege fields and fences pending responses on account changes.
- `POST /api/usage/live/:id` accepts only authenticated own-session receipts. Clients cannot create authoritative usage rows or submit owner, model, price, or cost. Receipt failure does not block transcript delivery.

`firestore.indexes.json`, bound in `firebase.json`, declares the owner/accounting-day and owner/start-time indexes. **Local implementation does not deploy them.** On a separately authorized release, apply these indexes to the same configured named database and wait until ready before relying on production queries. The existing runtime identity must retain its server-held Firestore permissions. No collection migration or fabricated backfill is required.

## Costs, rates and limits

`server/usage/pricing.ts` contains the source-qualified public standard PAYG rates checked on **2026-11-14**, including their documented effective-date changes. The event stores its rate ID, source URL, checked date and USD estimate when settled; page reads do not silently reprice past entries.

Two things were checked later, on **2026-11-27**, and apply only to operations that start on that Vienna day or later, so earlier entries keep the state and cost they were settled with:

- the rate of the summary model `gemini-3.1-pro-preview`, which has two tiers by prompt size (up to 200,000 prompt tokens, and above); the requested model must be exactly that ID, and so must the reported one whenever the provider names it (an answer without a reported model is priced from the requested one, as for the Flash models);
- Google's billing rule that a request answered with an HTTP 4xx or 5xx error is not billed. Such a Gemini call is estimated at 0 USD for any model, with the billing page as its source. This is the provider's published rule, not an invoice line.

A model that runs in production without a rate here shows its tokens with cost unknown, so check this table whenever `GEMINI_MODEL` or `GEMINI_FAST_MODEL` changes. Adding a rate source is forward-only: the API serves only sources in `USAGE_RATE_SOURCES`, so a revision from before a source was added answers 503 for a page that contains an entry citing it. After a rollback across such a change, roll forward again rather than editing entries; the release script's automatic restore after a failed live smoke test is such a rollback.

- Cached tokens are a subset of input: charge uncached input plus cached input, not both full input and cache again.
- Thinking is displayed separately and contributes to billed output alongside generated-response tokens.
- Live transcription uses session-open seconds; batch uses processed audio seconds. Enabled speaker-label and other explicitly known add-ons are part of the applicable estimate.
- Unknown models, unsupported features, inconsistent token counters, missing measurements, and legacy multimodal input without modality counts stay unpriced. Their known consumption is still displayed.
- Estimates exclude discounts, credits, tax, FX, hosting, storage, and any unmeasured fees. USD estimates are **not** invoices, per-user charges, or reconstructed historical totals. Actual invoice reconciliation is not implemented.

The day/week/month views show known subtotals with coverage, model and operation breakdowns, per-meeting own-account details, and inspectable request/rate evidence. An empty period means no recorded events in the selected range, not proof of zero historical spend. Account/range changes fence pending responses and hide stale foreign data before effects run. Existing ledger history and stored rate snapshots are retained unchanged; removing cross-account access does not backfill missing measurements or reprice earlier events.

### Bounded recovery of older usage

An authorized one-off recovery may add actual historical provider metadata only when the existing UID-keyed native submission reservation proves the owning account, provider request ID and real submission time. Confirm the provider's actual model, duration and enabled features; never use meeting duration as billed usage or resubmit audio. Use stable identities and the native ledger store's create-if-absent/CAS, checking for an already recorded provider request rather than duplicating it or replacing an immutable price snapshot. No browser-authoritative import or operator API is added.

If a historical invoice/rate is unavailable, a cost reconstructed at a currently verified rate must explicitly say so in its stored rate ID and reason. This is not evidence of the historical charge. Missing earlier Gemini/streaming usage remains unknown; project/account billing aggregates cannot be assigned to one CheatMeet UID. `historyComplete` stays false, and `trackingSince` denotes the oldest available row, not proof that continuous collection began then.

## Verification boundaries

Use the repository's full Vitest, TypeScript, build, emitted-PWA and deploy-config gates. Focused accounting tests cover actual router/store behavior, privacy, account fencing, pagination, rate calculation, retries, and missing data. The disposable acceptance fixture under the dated Hermes artifact workspace loads the actual app, usage API, metering wrapper and private file ledger with synthetic identities and provider responses, while blocking external network and physical capture. It is not a deployed billing reconciliation or live paid-provider acceptance.

This feature does not change the existing one-final-pass retranscription allowance, consent boundary, archive format, sign-in identities, storage defaults, or paid reservation recovery semantics.
