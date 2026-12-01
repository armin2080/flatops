# FlatOps

**Shared living, simplified.**

FlatOps is a private household management platform for two roommates. It runs
entirely on **Telegram Serverless** — no servers, no hosting, no infrastructure.
The Telegram bot is the primary interface, and a Telegram Mini App provides the
interactive receipt-review experience.

This repository currently implements **Phase 1: Smart Receipt & Expense
Management**.

---

## What Phase 1 does

Two roommates who shop together (and who read German receipts with difficulty)
can:

1. **Snap a photo** of a supermarket receipt and send it to the bot.
2. Have every line **recognised, extracted, translated** (German → English) and
   **auto-categorised** by a vision-capable AI/OCR provider.
3. **Review and correct** the result in a mobile-first Telegram Mini App.
4. **Allocate** each item — shared, Person A, Person B, or a custom split.
5. **Confirm** the receipt, which then flows into a persistent, running
   **financial ledger**.
6. **Record settlements** (off-platform transfers) to settle up.
7. Share a **shopping list** checklist between the two of you.
8. Define **recurring chores** that rotate whose turn it is and send reminders.
9. See **monthly analytics** — what you spend, on what, and each person's share.

The receipt is reconciled against its printed total, duplicate uploads are
detected, and unconfirmed receipts never affect the balance. Confirmed receipts
can still be **edited, cancelled, or removed** (the balance is always recomputed
from confirmed receipts, so correcting a mistake is safe).

---

## The receipt workflow

```
phone photo / image file
        │  (Telegram)
        ▼
handlers/message.js  →  identify sender, dedupe, create pending receipt
        │
        ▼
lib/receipts/process.js  →  download image, run the extraction pipeline
        │                    (1) read the image ONCE, as plain text
        │                    (2) read the amounts out of that text
        │                        deterministically — the model never structures
        │                        the receipt and never does arithmetic. Every
        │                        printed amount is preserved: one that can't be
        │                        matched to a product name becomes a flagged
        │                        "Unmatched line", never dropped. A price printed
        │                        on both the count row and the name row counts once
        │                    (3) translate the product names (text-only call, it
        │                        can't affect an amount)
        │                    If the reading yields nothing usable, fall back to a
        │                    single-shot extraction so an upload never just fails.
        ▼
lib/receipts/validate.js →  normalise to cents, mark uncertainty, separate unit
                             price from line total, drop VAT/payment lines, never
                             merge deposits that share an amount
        │
        ▼
bot sends "Review receipt" button (web_app) →  Mini App
        │
        ▼
endpoints/*  →  load / edit / allocate / confirm (identity from verified initData)
        │
        ▼
lib/ledger/ledger.js  →  running balance from confirmed receipts + settlements
```

---

## Architecture

| Layer | Location | Responsibility |
|---|---|---|
| Telegram bot | `tgcloud/handlers/` | Commands, photos, documents, callbacks |
| Mini App backend | `tgcloud/endpoints/` | Verified user actions (review, save, confirm, balance) |
| Receipt processing | `tgcloud/lib/receipts/` | OCR pipeline, validation, reconciliation |
| Allocation | `tgcloud/lib/allocation/` | Splits, preferences |
| Ledger | `tgcloud/lib/ledger/` | Balance calculation (integer cents) |
| Integrations | `tgcloud/lib/integrations/` | Swappable AI provider adapters |
| Security | `tgcloud/lib/security/` | Identity, authorization, settings/secrets |
| Database | `tgcloud/schema.js` | SQLite schema (Drizzle-like DSL) |
| Mini App UI | `src/` | React + TypeScript + Vite |

Financial business logic lives in pure modules (`tgcloud/lib/money.js`,
`allocation`, `ledger`, `receipts/reconcile.js`, `receipts/validate.js`) with
**no** `sdk` imports, so they are unit-tested locally. Platform-specific code
(handlers, endpoints, store access) imports `sdk` and is kept thin.

See `docs/architecture.md` for details.

---

## Technology choices

- **Runtime:** Telegram Serverless (V8 isolates, `sdk`, built-in SQLite).
- **Bot API + DB + HTTP:** the platform `sdk` (`api`, `db`, `fetch`).
- **Mini App:** React + TypeScript + Vite, hosted by Serverless, calling
  `endpoints/` via `Telegram.WebApp.Serverless.call`.
- **AI provider:** OpenAI-compatible vision API (works with OpenAI, Azure OpenAI,
  OpenRouter, or self-hosted endpoints) behind a swappable adapter.
- **Money:** integer cents everywhere — no floating point for totals.

---

## Install dependencies

```bash
npm install
```

## Configure the AI provider

The provider key is stored **only** in the bot's database (the `settings` table),
never in source, the frontend, or logs.

### Option A — from a local `.env` (recommended)

```bash
cp .env.example .env     # fill in AI_API_KEY, ADMIN_TG_ID, AI_PROVIDER, AI_MODEL
npm run set-key          # pushes the values into the bot's settings table
```

`.env` is git-ignored and is **never deployed** — Telegram Serverless has no
`process.env`, so deployed code cannot read it. `npm run set-key` bridges the
two by calling the admin-only `adminConfigure` endpoint.

### Option B — from Telegram

```
/setprovider academiccloud   # or openai | groq
/setmodel qwen3-omni-30b-a3b-instruct
/setkey <your-api-key>       # the key message is deleted after saving
/config                      # review current configuration
```

Provider presets (base URL is built in, so `/setbaseurl` is not needed):

| Provider | Base URL | Vision model example |
|---|---|---|
| `academiccloud` | `https://chat-ai.academiccloud.de/v1` | `qwen3-omni-30b-a3b-instruct` |
| `groq` | `https://api.groq.com/openai/v1` | `qwen/qwen3.8-27b` |
| `openai` | `https://api.openai.com/v1` | `gpt-4o-mini` |

Not every model can read an image. Verify one before committing to it:

```
/testmodel qwen3-omni-30b-a3b-instruct
/testmodel gemma-4-31b-it
```

Each call reads your latest receipt **once**, with **one** model per message. The
runtime has no `setTimeout` and no `AbortSignal`, so a stuck request cannot be
interrupted — testing one model at a time means a hang costs one message rather
than the whole comparison. If a probe never finishes, the bot is still healthy:
just send another command.

Measured on this project's own ALDI receipt (printed €30.35, 11 products +
three deposits):

| Model | Time | Result |
|---|---|---|
| `qwen3-omni-30b-a3b-instruct` | ~8s | 11 products, all three deposits, one flagged line, €1.14 short |
| `gemma-4-31b-it` | ~20s | 12 rows but five unmatched, deposits merged to €1.25, €2.75 short |
| `mistral-large-4-1t-a52b` | — | did not answer within the invocation limit |

So **`qwen3-omni-30b-a3b-instruct` is the best choice here**: it is the fastest,
it preserves the separate deposits, and it leaves the smallest discrepancy. Very
large Mixture-of-Experts models are slower without being better at reading a
thermal-receipt photo.

## Configure the two participants

See `docs/setup.md` for the full, ordered setup. In short:

1. Deploy and note the Mini App URL printed by `npx tgcloud push`.
2. Set the Mini App URL in BotFather (Menu Button or Main Mini App).
3. Open the Mini App → **First-time setup** → choose a setup code.
4. In Telegram: `/whoami` to learn your id, then `/register <setup-code>`.
5. Share the code with your roommate, who also runs `/register <code>`.

The setup code prevents a stranger who finds the bot from claiming it.

## Run tests

```bash
npm test          # Vitest unit tests (financial + parsing logic)
npm run build     # type-check + production build of the Mini App
```

### Debugging an extraction

`scripts/transcribe.mjs` reads `.env` and asks the configured vision model to
transcribe a receipt image as plain text, so you can compare what the receipt
actually says against what FlatOps extracted:

```bash
node scripts/transcribe.mjs receipt.jpg
```

`scripts/probe-pipeline.mjs` runs the same pipeline locally (read the image →
deterministic parse → translation) and prints every line with its discrepancy:

```bash
node scripts/probe-pipeline.mjs receipt.jpg
```

Both are local developer tools only — nothing in `scripts/` is deployed.

## Deploy to Telegram Serverless

```bash
npx tgcloud login       # BotFather → your bot → Serverless → CLI Access → token
npx tgcloud push        # deploy modules + Mini App build
npx tgcloud migrate     # apply schema changes (review + confirm)
npx tgcloud webhook sync
```

`npm run deploy` builds the Mini App and pushes in one step.

## Known limitations & configuration requirements

- You must provide a **tgcloud CLI token** (from BotFather) and an **AI provider
  key** before real receipt processing works. Everything else is implemented.
- The platform has no server-side secrets store; the AI key and setup code live
  in the private `settings` table, configurable only by the admin.
- Only one built-in AI provider (OpenAI-compatible) plus Groq. Add more adapters
  in `tgcloud/lib/integrations/providers/` without touching receipt processing.
- Raw receipt images are not retained — only the `file_id`/`file_unique_id`
  needed for retry, plus structured data and a fingerprint for deduplication.

See `docs/setup.md` for exact deployment and testing instructions, and
`docs/financial-model.md` for the calculation rules.