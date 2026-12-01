# AGENTS.md — FlatOps development conventions

Orientation for AI coding assistants working on this repository.

## What this project is

FlatOps is a Telegram Serverless bot + Mini App for shared household finance
(receipts → allocation → running balance). Phase 1 is implemented. The project
must stay modular so later phases (shopping lists, chores, …) can be added
without rewriting the receipt/ledger foundation.

## Platform constraints (non-negotiable)

Telegram Serverless is **not** a normal Node.js server. See `docs/tgcloud-sdk.md`
and https://blogfork.telegram.org/bots/serverless.

- Only `tgcloud/` is deployed: `handlers/` (flat), `endpoints/` (flat),
  `lib/` (subdirectories allowed), and `schema.js` (single file).
- Only the `sdk` package and **relative imports ending in `.js`** resolve at
  runtime. **No npm packages, no `process.env`, no filesystem, no `Buffer`.**
- `sdk` surface: `db` (Drizzle-like builder + schema DSL via `sdk/db`),
  `api` (Bot API), `fetch` (outbound HTTP), `InputFile`, `BotApiError`,
  `EndpointError`.
- **No foreign keys** — `PRAGMA foreign_keys` is off. Model relationships with
  plain id columns and enforce integrity in application code.
- **Every `db` call is async** — always `await` the terminal method
  (`.all()`, `.get()`, `.run()`, `.values()`).
- Use `Uint8Array` for bytes, not `Buffer`.
- Handlers receive the unwrapped update payload + a `ctx` (second arg).
- Endpoints receive `(input, ctx)`; identity is `ctx.initData.user.id`, already
  **verified by the platform**. Never trust a user id from the frontend.

## Code organisation

- `tgcloud/lib/` — shared code. **Pure business logic must not import `sdk`** so
  it can be unit-tested locally (see `money.js`, `allocation/`, `ledger/`,
  `analytics/`, `chores/`, `receipts/reconcile.js`, `receipts/validate.js`,
  `receipts/parse.js`, `receipts/transcribe.js`, `receipts/version.js`,
  `integrations/runtime.js`, `integrations/vision.js`,
  `receipts/fingerprint.js`).
- `tgcloud/lib/store/` — DB access (imports `sdk`); wires pure logic to SQLite.
- `tgcloud/lib/security/` — identity/authorization and settings/secrets.
- `tgcloud/lib/integrations/` — AI provider adapters. Add a new provider in
  `providers/` and register it in `ocr.js`'s `CHAT` map; never change receipt
  processing to change a provider.
- **The runtime has NO `setTimeout`, `AbortSignal`/`AbortController` or
  `performance`** — only `Promise` and `Date`. Verified on the platform, see
  `integrations/runtime.js`. Consequences: a timeout **cannot** be implemented in
  user code (there is no timer to race, and no way to abort a request), so a stuck
  provider holds the invocation until the platform ends it. `withTimeout` exists
  but is a no-op there. Calling `setTimeout` directly crashes the module — that is
  how `/testmodel` failed with "setTimeout is not defined".
- **Therefore limit the number of outbound calls per update.** A hung call costs
  one step, so batch nothing: `/testmodel` tests exactly one model per message
  rather than N. Do not build multi-item diagnostic commands that assume they can
  be interrupted.
- **Receipt extraction must never let a model do the arithmetic.** The pipeline
  (`integrations/ocr.js`) is:
    1. read the image **once**, as plain text;
    2. `receipts/transcribe.js` → read the amounts **out of that text** and pair
       names positionally (pure, deterministic, no `sdk`). **Amount conservation
       is the core invariant: every amount printed on the receipt must appear in
       exactly one item or adjustment.** An amount whose product name cannot be
       matched becomes a flagged "Unmatched line" — it is never dropped, because
       dropping printed money is what made totals wrong. A price printed on both
       the count row **and** the name row is counted once (adjacent-duplicate
       suppression), never twice. The store header must never be given an amount.
       Names and amounts are paired **positionally** (nth name with nth amount),
       because a vision model frequently shifts every name up by one row; pairing
       by adjacency silently mis-assigns prices when that happens;
    3. translate the product names with a text-only call (it cannot affect money).
  The model is **not** asked to structure the receipt or to compute anything.
  Do not reintroduce a "model parses the receipt into JSON" path: it repeatedly
  produced totals that were wrong but plausible — recomputed line totals, VAT-class
  digits as quantities, and dropped lines. Do not reintroduce multi-candidate
  ranking either; getting that priority right proved harder than avoiding it.
- **Bump `receipts/version.js` whenever extraction changes behaviour.** Stored
  rows live forever, so a receipt extracted by older code keeps displaying its old
  (wrong) numbers — indistinguishable from a fresh bug. The stored version lets the
  Mini App flag a stale reading and offer a re-scan. If you change the parser and
  do not bump the version, old receipts will silently look broken.
- `receipts/validate.js` enforces receipt-format invariants: ignore VAT/payment
  metadata, **never merge deposits that share an amount** (a receipt legitimately
  has several 0,25 € deposits), never treat a count row as a product, don't read
  the trailing VAT-class digit as a quantity. Add a test for every new invariant.
- `tgcloud/handlers/` and `tgcloud/endpoints/` — thin; call into `lib/`.

## Financial rules

- All money is **integer cents**. Never floating point for totals.
- See `docs/financial-model.md` for the sign convention and invariants. Do not
  change allocation rounding or the balance formula without updating that doc
  and the tests in `tests/unit/ledger.test.js` / `allocation.test.js`.
- The balance is **always recomputed on read** from confirmed receipts +
  settlements (never stored incrementally). This is what makes editing,
  cancelling, or removing a confirmed receipt safe: saving a draft sets it back
  to `awaiting_review`, and cancelling/removing simply drop it out of the next
  balance computation.
- Spending **categories** are defined in `tgcloud/lib/analytics/categories.js`
  (a single canonical list). The frontend fetches them from the backend rather
  than duplicating them.
- **Chores** (recurring routines) live in `tgcloud/lib/chores/` + `store/chores.js`.
  There is **no cron** on Telegram Serverless — reminders fire lazily, on the next
  bot interaction (any message or Mini App open). Don't assume a scheduler exists.

## Secrets

- AI provider key + setup code live **only** in the `settings` table
  (`tgcloud/lib/security/config.js`). Never put them in source, the frontend,
  or logs. Never return them from an endpoint.

## Schema changes

- Edit `tgcloud/schema.js`, then `npx tgcloud push` and `npx tgcloud migrate`.
  Migrations must be **additive and non-destructive**. Mark drops with
  `.deprecated(...)` rather than deleting.

## Testing & build

- `npm test` (Vitest) tests the pure logic. Keep fixtures synthetic
  (`tests/fixtures/german-receipts.js`) — never commit real receipts.
- `npm run build` type-checks (`tsc --noEmit`) and builds the Mini App (Vite).

## Commands (via local `@tgcloud/cli`)

`npx tgcloud login|status|diff|push|migrate|run|fetch|pull|webhook`.

Do **not** use `push --force` to resolve sync conflicts.
