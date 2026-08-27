# Mail Triage

An autonomous mail triage and drafting platform. It connects to a Microsoft 365
mailbox over OAuth, learns what each folder and category is *for*, then
continuously classifies inbound mail, files it, and pre-writes replies in the
user's own voice directly into their Outlook Drafts folder.

**It never sends mail.** There is no `sendMail` call anywhere in the codebase.
That is a security control, not a feature gap.

The two governing documents are in `docs/`:

- `docs/BUILD-MANIFEST.md` — binding. Where it and the architecture spec
  disagree, it wins.
- `docs/ARCHITECTURE.md` — the v0.1 spec, for rationale.
- `docs/CLAUDE.md` — the short rules an agent needs in context.

## Shape

```
apps/web        Next.js 15, RSC reads, Server Actions for writes, SSE for live updates
apps/worker     Node 22, Hono webhooks plus graphile-worker consumers, always on
packages/contracts   The only package both apps import: schemas, enums, constants
supabase/migrations  Plain SQL, forward-only, numbered
```

Three invariants hold the design together:

1. **The browser never holds a Graph token and never calls Graph.** All
   Microsoft interaction is server side, and every Graph mutation and every LLM
   call originates in the worker. If `apps/web` ever imports the Anthropic SDK,
   something has gone wrong.
2. **RLS is load-bearing.** The web app connects as `app_web`, which cannot
   bypass row-level security, and binds the user's identity per transaction with
   `set_config('app.user_id', …, true)`. Better Auth runs on its own role,
   `app_auth`, whose grants stop at the four auth tables. Assume any one
   connection string leaks: the web string yields no tokens, the auth string
   yields no mail, and the policies make either an incident rather than a
   breach.
3. **Delta is authoritative.** Webhooks are a latency optimisation on top of a
   15-minute reconciliation poll. A 24-hour webhook outage is fully recovered.

## Running it

Requires Node 22, pnpm, and Postgres 15+ with `pgvector` 0.7 or later (`halfvec`
and HNSW are both used, and the schema will not load without them).

```bash
pnpm install
cp .env.example .env          # then fill it in

# Apply the schema to a fresh database.
for f in supabase/migrations/*.sql; do psql -v ON_ERROR_STOP=1 -d mailtriage -f "$f"; done

pnpm dev:worker               # webhooks on :8080, queue consumers, cron
pnpm dev:web                  # the UI on :3000
```

`pnpm check` runs typecheck, lint, and the unit, contract and integration
tests. It must pass before any task is considered complete.

The integration suites need a migrated database and are skipped without one:

```bash
export INTEGRATION_DATABASE_URL=postgres://postgres:pw@localhost:5432/mailtriage_test
export INTEGRATION_DATABASE_URL_WEB=postgres://app_web:pw@localhost:5432/mailtriage_test
pnpm vitest run apps/worker/test/integration
```

## How a message moves through the system

```
Graph webhook ──► ingest-message ──► classify-message ──► commit-message
      │                 │                    │                   │
      └─ delta poll ────┘                    ├─ generate-draft ──┘
         (authoritative)                     │
                                             └─ action_item ──► Triage screen
```

`classify-message` runs a four-stage cascade, cheapest first, so roughly half of
all mail never reaches a model:

| Stage | What it does | Cost |
|---|---|---|
| 1. Prefilter | Nine deterministic rules: thread affinity, sender purity, bulk, calendar, language, duplicates | none |
| 2. Vector | Top folders by centroid similarity plus nearest historical messages; terminates early when the answer is unambiguous | one embedding |
| 3. Adjudication | Haiku over the stage-2 candidates only, never the full taxonomy, with the mailbox digest in a cached system block | one cheap call |
| 4. Commit | Confidence gates, then categories now and the move on the deferred trigger | Graph only |

Confidence is computed in exactly one file, `pipeline/confidence.ts`. Nothing
else in the codebase produces a confidence number.

## Filing is deliberately two-phase

Categories are labels and commit immediately: applying one never removes a
message from view. Moves are destructive to attention and wait for the deferred
trigger — the message is read, has been read for at least a minute, has no open
action, and has no draft awaiting review. The Inbox stays the single source of
truth for unseen work, and filing becomes a tidy-up behind the user rather than
mail vanishing before they have seen it.

`mailbox.filing_mode` (`immediate` / `deferred` / `confirm`) governs only what
triggers the commit, and a per-folder override lets newsletters file immediately
while everything else stays deferred.

## Trust is earned per mailbox

Every new mailbox ships in `shadow` mode for seven days: the system classifies,
records, and shows its decisions in the UI but commits nothing to Graph, which
is verifiable from `graph_call_log`. Promotion to `assist` (categories commit,
moves proposed) and then to `auto` is gated on that specific mailbox's filing
precision clearing 92 percent — not on the product's average.

## Safety properties worth knowing about

- **Prompt injection.** Email is untrusted input. Message content is wrapped in
  explicit delimiters, never interpolated into a cached system block, and the
  model answers through a tool schema. A folder path the model invents is
  logged and discarded, not created. `test/unit/prompt-injection.test.ts`
  asserts the discard path.
- **Never invents facts.** A draft that needs information the thread does not
  contain writes `[[needs: …]]`, which renders as a highlighted chip in the UI.
  Post-validation rejects a draft whose gap markers are undeclared, whose links
  never appeared in the thread, or which drifts off the word target.
- **Token custody.** Better Auth's plaintext token columns are never used: a
  database hook moves the tokens into AES-256-GCM columns and nulls the
  originals, which migration 0002 asserts with a check constraint — and the
  columns are declared to the adapter, because Better Auth silently drops
  fields it does not know about, which is exactly the failure mode that
  constraint exists to catch. Refresh
  happens in one place behind a Postgres advisory lock, because Entra rotates
  refresh tokens on use and a concurrent refresh leaves one side holding a dead
  token.
- **Retention.** Bodies are purged on `mailbox.body_retention_days` (default 30,
  bounded 14 to 90). Lowering it is destructive and irreversible and the UI says
  so; raising it applies forward only. `delete from mailbox` erases everything,
  including the hash-partitioned message rows that carry no foreign key.
- **Logs never carry content.** No log line may emit a body, subject, address,
  token, or draft text. Lengths and hashes instead, with a pino redaction list
  as a second line of defence.

## Testing

| Layer | Scope |
|---|---|
| Unit | Normaliser (paired fixtures, exact equality), prefilter rules, confidence, style extraction, draft assembly, crypto |
| Contract | The Graph client against recorded fixtures: 200, 401-then-retry, 429 with `Retry-After`, 5xx, malformed payloads |
| Integration | RLS asserted from both roles, and the behaviours that live in SQL: idempotent upsert, retention trigger, sender purity, the deferred trigger, tenant deletion |
| Golden | Classification quality against a labelled set, nightly and on every prompt change |

Every fixture is synthetic. No real mail goes in the repository or in CI.

## Deployment

Vercel for the web app, Fly.io for the worker (`apps/worker/fly.toml`), Supabase
managed Postgres. The worker never scales to zero: Graph's subscription
validation handshake needs a sub-10-second response from an always-warm
endpoint, and the queue consumers are long-lived.
