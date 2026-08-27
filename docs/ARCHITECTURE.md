# Autonomous Mail Triage and Drafting Platform
## Technical Specification v0.1

---

## 1. Purpose and scope

Build a multi-tenant SaaS application that connects to a Microsoft 365 mailbox via OAuth, learns the structure and meaning of that mailbox's folder and category taxonomy, then continuously classifies inbound mail, files it, and pre-writes replies in the user's own voice and at their organisational register.

The system has four functional pillars:

1. **Connect and ingest.** OAuth to Microsoft Graph, enumerate folders and master categories, backfill 7 days of mail, then stay current in near real time.
2. **Understand the taxonomy.** Sample mail from each folder and category, derive a natural-language description of what each container is *for*, and store that description as the routing contract.
3. **Route.** For every new message, decide folder plus category, detect whether it requires action or a response, and either file it or deliberately leave it in place.
4. **Draft.** Learn writing style from sent mail, blend it with a declared role archetype and industry, and generate a signed, ready-to-send reply draft directly in the user's Outlook Drafts folder.

Out of scope for v1: sending mail autonomously, calendar reasoning, shared and delegated mailboxes, Gmail, mobile clients.

---

## 2. Resolved decisions

These were open at v0.1 and are now settled. They are binding on the build.

### 2.1 Filing mode is user-selectable, defaulting to deferred move

Every newly arrived email is unread, so "file everything except unread mail" read literally means nothing ever gets filed, because triage happens at arrival. The resolution is to expose the behaviour as a setting rather than hard-code an interpretation. Three modes ship:

| Option | Behaviour | Consequence |
|---|---|---|
| A. Immediate | Classify and move on arrival regardless of read state | Highest value, highest risk: mail disappears from Inbox before the user has seen it |
| B. Deferred move (recommended) | Apply the category immediately (non-destructive, mail stays in Inbox and gains colour coding); queue the move; execute it only once the message is marked read and carries no open action | Inbox remains the single source of truth for unseen work; filing becomes an automatic tidy-up behind the user |
| C. Manual confirm | Every move proposed in the UI, user approves in batch | Safe but reintroduces the labour the system exists to remove |

**Decision: `mailbox.filing_mode` defaults to B (deferred move) and is changeable in Settings.** The pipeline is always two-phase, `classify` then `commit`; the mode governs only what triggers the commit. In mode A the commit fires immediately on classification, in mode B on the deferred trigger in section 7.1, in mode C on explicit user approval in the triage screen. Mode A additionally remains available per-folder while the mailbox sits in B, for high-confidence low-value classes such as newsletters, notifications, and automated system mail; that override lives on `mail_folder.filing_mode_override`.

Changing the mode never rewrites history. A move already committed stays committed, and a move already queued under B is re-evaluated against the new mode at commit time rather than at the moment the setting changes.

### 2.2 Category application is orthogonal to folder movement

Outlook categories are labels on a message, folders are location. Applying a category never removes a message from view. Treat them as separate commit actions with separate risk profiles: categories commit immediately, moves commit on the deferred trigger.

### 2.3 Retention and content residency

The system stores mail bodies to run classification, embeddings, and style learning. That is a full-content copy of a corporate mailbox in a third-party database, which is a DPIA-triggering processing activity in most European organisations.

**Decision: `mailbox.body_retention_days` defaults to 30, user-configurable between a floor of 14 and a ceiling of 90.** Bodies are purged on that schedule; metadata, embeddings, style features, and routing decisions persist indefinitely. The floor exists because the style rebuild and folder reprofiling cycles both need a corpus, and below roughly 14 days the system loses the ability to re-derive anything without re-fetching from Graph. The ceiling exists to bound the data protection exposure.

Two mechanical consequences. Lowering the value takes effect immediately and purges anything already past the new window on the next sweep, so the UI must warn that the change is destructive and irreversible. Raising it does not retrieve what has already been purged; the window applies forward only, and `mailbox.retention_changed_at` records when so the gap is explicable during an audit.

---

## 3. System architecture

### 3.1 Component topology

```
                    ┌──────────────────────────────┐
   Browser  ──────► │  Next.js 15 (App Router)     │
                    │  ShadCN + Tailwind, dark     │
                    │  Better Auth handlers        │
                    │  Server Actions, RSC reads   │
                    └───────────┬──────────────────┘
                                │  Postgres wire (RLS, anon/authed role)
                                ▼
                    ┌──────────────────────────────┐
                    │  Supabase Postgres 15+       │
                    │  pgvector, pgmq, pg_cron     │
                    │  RLS on every tenant table   │
                    └───────────┬──────────────────┘
                                │  service role
                                ▼
   Microsoft ─────► ┌──────────────────────────────┐ ─────► Anthropic API
   Graph webhook    │  Worker service (Node 22, TS)│        (or Vercel AI Gateway)
                    │  Hono HTTP + queue consumers │
                    │  Long-running, always on     │ ─────► Voyage embeddings
                    └──────────────────────────────┘
```

**Why the worker is a separate deployable.** Backfill of a 7-day window across a large mailbox is thousands of Graph calls with throttling backoff, and style profiling is a multi-minute LLM job. Serverless functions on Vercel are the wrong execution shape for both, and Graph webhook validation demands a sub-10-second response from an always-warm endpoint. Deploy the worker to Fly.io, Railway, or Cloud Run as a single always-on container that scales horizontally on queue depth.

**Why not Supabase Edge Functions.** They can accept the webhook, but they cannot hold the long-poll consumers, and Deno-side Graph SDK support is weaker. Use them only if you want a zero-container deployment, and accept a fan-out-to-queue-only role.

### 3.2 Runtime responsibilities

| Concern | Owner |
|---|---|
| Session, login, OAuth consent flow | Next.js plus Better Auth |
| Token refresh for interactive requests | Next.js |
| Token refresh for background jobs | Worker, via its own MSAL confidential client |
| Webhook receipt and validation | Worker (`POST /graph/notifications`) |
| Ingestion, delta sync, reconciliation | Worker consumers |
| LLM inference, embeddings | Worker only, never the browser |
| Graph mutations (move, categorise, draft) | Worker only |
| Reads for UI | Next.js RSC against Postgres with RLS |

The browser never holds a Graph token and never calls Graph. All Microsoft interaction is server side.

### 3.3 Queueing

Use **pgmq** inside the same Supabase instance rather than an external broker. It gives transactional enqueue alongside the row writes that produce the work, which removes an entire class of "message classified but never committed" bugs. Queues:

| Queue | Payload | Concurrency |
|---|---|---|
| `q_backfill_page` | mailbox, folder, page cursor | 2 per mailbox (Graph limit is 4 concurrent per mailbox; reserve headroom) |
| `q_message_ingest` | mailbox, graph message id | 4 global per mailbox |
| `q_classify` | message id | 8 global |
| `q_commit` | message id, action set | 2 per mailbox |
| `q_draft` | message id | 4 global |
| `q_profile_folder` | folder id | 2 global |
| `q_style_rebuild` | mailbox id | 1 per mailbox |

`pg_cron` drives three schedules: subscription renewal (hourly), delta reconciliation (every 15 minutes), and dead-letter sweep (every 5 minutes). Use `graphile-worker` instead of pgmq if you want built-in cron, retries with exponential backoff, and job dependencies without writing them yourself; both are acceptable, pgmq is lighter, graphile-worker is more featureful.

---

## 4. Identity, OAuth, and token custody

### 4.1 Entra ID app registration

Register a multi-tenant application (`signInAudience: AzureADMultipleOrgs`) with a web redirect to `/api/auth/callback/microsoft`.

Delegated scopes:

| Scope | Reason |
|---|---|
| `offline_access` | Refresh tokens for background operation |
| `User.Read` | Profile, UPN, tenant id |
| `Mail.ReadWrite` | Read mail, move, set categories, create drafts |
| `MailboxSettings.Read` | Time zone, working hours, automatic replies state |
| `Mail.Send` | Only if you later allow send-on-approval from the app UI; omit from v1 |

Do **not** request `Mail.ReadWrite.All` or application permissions in v1. Delegated scope keeps the blast radius to the consenting user and avoids the tenant-wide admin consent conversation that will otherwise stall every enterprise pilot. Design the token layer so an application-permission mode with an Application Access Policy can be added later for tenant-wide rollouts.

### 4.2 Better Auth configuration

Better Auth owns `user`, `session`, `account`, and `verification`. Configure the Microsoft social provider with `prompt: "consent"` on first link so the refresh token is reliably issued, and enable token storage on the `account` row.

Two hardening changes on top of the default:

1. **Encrypt tokens at rest.** Better Auth stores `accessToken` and `refreshToken` as plaintext columns. Wrap them with an application-level AES-256-GCM envelope keyed from a KMS-held master key, or move them to Supabase Vault. Never expose the `account` table through PostgREST; deny all RLS policies on it and read only via the service role.
2. **Single refresh authority.** Both Next.js and the worker will want to refresh the same refresh token, and Entra rotates refresh tokens on use, so concurrent refreshes race and one side ends up holding a dead token. Implement refresh in one place behind a Postgres advisory lock keyed on `account.id`, with a 5-minute pre-expiry refresh window and a `token_version` counter for optimistic detection of stale reads.

```ts
// worker/graph/token.ts (shape only)
async function getGraphToken(mailboxId: string): Promise<string> {
  const acc = await loadAccount(mailboxId);
  if (acc.expiresAt.getTime() - Date.now() > 5 * 60_000) return decrypt(acc.accessToken);
  return withAdvisoryLock(acc.id, async function () {
    const fresh = await loadAccount(mailboxId);          // re-read inside the lock
    if (fresh.expiresAt.getTime() - Date.now() > 5 * 60_000) return decrypt(fresh.accessToken);
    const t = await msal.acquireTokenByRefreshToken({ refreshToken: decrypt(fresh.refreshToken) });
    await persistRotatedTokens(fresh.id, t);
    return t.accessToken;
  });
}
```

### 4.3 Immutable IDs

Send `Prefer: IdType="ImmutableId"` on every Graph request from first contact. Default Outlook message IDs change when a message moves between folders, which will silently break every foreign key you hold the moment the routing engine does its job. Immutable IDs survive moves. The header must be used consistently: mixing ID types across requests produces `ErrorInvalidIdMalformed`. Record `mailbox.immutable_ids_enabled` and fail closed if a mailbox rejects the header.

---

## 5. Ingestion

### 5.1 Bootstrap sequence

On successful connection, enqueue a bootstrap job that runs in this order:

1. `GET /me` and `GET /me/mailboxSettings` for time zone and locale.
2. `GET /me/mailFolders/delta` with `$top=100`, recursing `childFolders` to build the full tree. Persist `mail_folder` rows with a materialised `path` (`/Inbox/Clients/Acme`) and `well_known_name` where present. Store the returned `deltaLink`.
3. `GET /me/outlook/masterCategories` to persist the category palette including `displayName` and `color`.
4. For every folder, enqueue `q_backfill_page` with the filter below.

```http
GET /me/mailFolders/{id}/messages
  ?$filter=receivedDateTime ge 2026-08-20T00:00:00Z
  &$select=id,internetMessageId,conversationId,conversationIndex,subject,from,
           toRecipients,ccRecipients,receivedDateTime,sentDateTime,isRead,isDraft,
           hasAttachments,importance,categories,inferenceClassification,
           bodyPreview,webLink,flag
  &$orderby=receivedDateTime desc
  &$top=50
Prefer: IdType="ImmutableId", outlook.body-content-type="text"
```

Fetch list pages with `$select` only, then hydrate full bodies for the subset that needs them. Bodies are the dominant payload and most messages need only the first ~2,000 characters of normalised text.

### 5.2 Throughput and throttling

Graph enforces roughly **10,000 requests per 10 minutes per app per mailbox** and **4 concurrent requests per mailbox**. Design to those numbers rather than discovering them:

- Use `POST /$batch` with a maximum of 20 sub-requests per batch for body hydration and for commit actions.
- Cap in-flight requests per mailbox at 2 via a token bucket held in Postgres, leaving headroom for interactive UI actions.
- On `429`, honour `Retry-After` exactly, then apply decorrelated jitter backoff. On `503` or `504`, retry up to 5 times. Never retry `403` or `401` without a token refresh first.
- Record every throttle event in `graph_call_log` so the throttle rate becomes an observable metric rather than a mystery slowdown.

A 7-day backfill on a heavy mailbox (roughly 1,500 messages across 60 folders) completes in 4 to 8 minutes under these constraints.

### 5.3 Body normalisation

Before anything is embedded, classified, or shown to a model, run every body through a deterministic normaliser. This is the single highest-leverage cost and quality control in the system.

1. Request `outlook.body-content-type="text"` so Graph does the HTML-to-text conversion server side where possible; fall back to a local sanitiser for HTML-only bodies.
2. Strip quoted history using a combination of the `conversationIndex` depth, `On ... wrote:` markers, `-----Original Message-----` blocks, and `<blockquote>` fences.
3. Strip the sender's own signature block using a per-sender repeated-suffix detector (the longest common trailing block across three or more messages from that sender).
4. Strip disclaimers, tracking pixels, unsubscribe footers, and base64 residue.
5. Truncate to 6,000 characters with head-and-tail retention (first 4,000, last 2,000), since action requests cluster at both ends.
6. Store `body_text`, `body_hash` (SHA-256 of normalised text) and `body_tokens`.

Deduplicate on `body_hash` plus `from_address` to collapse the "same newsletter to three aliases" case into one classification.

### 5.4 Real-time capture

**Primary: change notifications.** Create one subscription per mailbox against `/me/messages` with `changeType: "created,updated"`.

```json
{
  "changeType": "created,updated",
  "notificationUrl": "https://worker.example.com/graph/notifications",
  "lifecycleNotificationUrl": "https://worker.example.com/graph/lifecycle",
  "resource": "me/messages",
  "expirationDateTime": "2026-08-30T09:00:00Z",
  "clientState": "<per-mailbox 256-bit secret>"
}
```

Implementation requirements:

- **Validation handshake.** On subscription creation Graph immediately POSTs with a `validationToken` query parameter. Echo it back as `text/plain` with HTTP 200 inside 10 seconds. This endpoint must be unauthenticated at the edge, so protect it by validating `clientState` on every subsequent notification and rejecting mismatches.
- **Maximum lifetime is 4,230 minutes** (just under 3 days) for message resources. Renew every 12 hours via `pg_cron`, and treat a failed renewal as a paging incident, not a warning.
- **Handle lifecycle notifications.** `reauthorizationRequired` means re-issue or re-consent; `subscriptionRemoved` means recreate and immediately run a delta catch-up; `missed` means the service dropped notifications and you must run delta now.
- **Respond in under 3 seconds.** The handler does exactly two things: verify `clientState`, and enqueue one `q_message_ingest` job per notification. All work happens downstream. Return 202 even for payloads you intend to discard.
- Notifications are **lean** (id only). Do not use resource-data notifications in v1; they require certificate management for payload decryption and buy little when you need a hydration call for the full body anyway.

**Safety net: delta reconciliation.** Webhooks are best-effort and will be missed. Every 15 minutes, run `GET /me/mailFolders/{inbox}/messages/delta` from the stored `deltaLink` per monitored folder. Delta is authoritative; webhooks are a latency optimisation on top of it. This also captures the signals the routing engine needs: user-initiated moves, read-state changes, and manual category edits, all of which are training data.

### 5.5 Idempotency

Every ingest is keyed on `(mailbox_id, internet_message_id)` with `graph_id` as a secondary. Use `INSERT ... ON CONFLICT DO UPDATE` and compare `change_key` to short-circuit no-op updates. A message that arrives via webhook and again via delta within the same minute must produce exactly one classification job.

---

## 6. Taxonomy profiling

The routing engine is only as good as its understanding of what each folder means. That understanding is built once at onboarding and refreshed weekly.

### 6.1 Sampling

For each folder and each master category, draw a stratified sample of up to 25 messages: 10 most recent, 10 randomly drawn across the available history, and 5 chosen for maximum embedding distance from the rest (the outliers, which reveal the folder's true boundaries better than its centre does). Where 7 days is insufficient (most folders will have few or no messages in a 7-day window), extend the profiling window to 180 days for sampling only. This is an important divergence from the stated 7-day ingestion window: **you cannot characterise a taxonomy from 7 days of mail.** Profile deep, ingest shallow.

### 6.2 Profile generation

One Claude call per folder produces a structured profile:

```json
{
  "folder_path": "/Inbox/Clients/Acme",
  "purpose": "Operational correspondence with Acme Ltd covering delivery scheduling, invoice queries and account management.",
  "inclusion_signals": ["sender domain acme.co.uk", "PO numbers matching AC-\\d{6}", "delivery schedule threads"],
  "exclusion_signals": ["recruitment approaches from Acme staff", "marketing newsletters from Acme"],
  "typical_senders": ["j.smith@acme.co.uk", "accounts@acme.co.uk"],
  "sender_domains": ["acme.co.uk"],
  "expected_volume_per_week": 12,
  "confidence": 0.82,
  "is_routing_target": true
}
```

`is_routing_target: false` is set automatically for `Deleted Items`, `Junk Email`, `Drafts`, `Sent Items`, `Outbox`, and for any folder where the model reports it cannot determine a coherent purpose. Never route into a folder the system does not understand.

### 6.3 Derived retrieval structures

For each folder store:

- **A centroid embedding**, the mean of its sample message embeddings, L2-normalised.
- **A sender domain index**, `folder_sender_stat`, holding per-domain and per-address counts. Empirically, sender identity alone resolves 60 to 70 percent of filing decisions in a mature mailbox, at zero token cost.
- **A profile embedding** of the `purpose` text, used for zero-shot matching in sparse folders.

---

## 7. Routing engine

A four-stage cascade, ordered cheapest first. Roughly 45 percent of mail never reaches an LLM.

### Stage 1: deterministic pre-filters

Executed in SQL and code, no model:

| Rule | Outcome |
|---|---|
| Header `Auto-Submitted: auto-generated`, or `List-Unsubscribe` present, or `Precedence: bulk` | Class `bulk`, route by sender-domain rule, never draft a reply |
| Sender in `no-reply` pattern set | `requires_response = false`, hard stop |
| Sender domain matches exactly one folder with n >= 20 and purity >= 0.95 | Route directly, confidence 0.95, skip stages 2 and 3 |
| User appears only in `ccRecipients` and thread has other named recipients | `response_priority` downgraded one level |
| `internetMessageHeaders` shows a calendar or DSN content class | Route to system folder, no draft |
| Message is a reply in a thread already filed to folder F | Route to F (thread affinity beats content) |

Thread affinity is the strongest single rule in the system. Threads belong together; never split a conversation across folders.

### Stage 2: vector retrieval

Embed the normalised body plus subject (`voyage-3-large` or `text-embedding-3-large`, 1024 dimensions, stored as `halfvec` with an HNSW index). Retrieve:

- Top 5 folders by cosine similarity against folder centroids.
- Top 10 nearest individual historical messages, with their actual folder and categories, as few-shot evidence.

If the top folder leads the second by more than 0.15 cosine and exceeds 0.82 absolute, commit at confidence 0.90 without calling a model.

### Stage 3: LLM adjudication

Only the candidates from stage 2 are shown to the model, never the full taxonomy of 60 folders. This keeps the prompt short, the decision grounded, and the cache stable.

Prompt structure, ordered for cache efficiency:

```
[cache_control: ephemeral]  system:
    Routing instructions, output contract, refusal rules
[cache_control: ephemeral]  system:
    Mailbox taxonomy digest: folder purposes and category purposes
    (regenerated weekly, stable across every message that week)
                            user:
    Candidate folders (5) with purpose and inclusion/exclusion signals
    Nearest historical messages (10) with their filing outcome
    The message: from, to, cc, subject, date, normalised body
```

The two system blocks are marked with `cache_control` and are identical for every message in a given week, so after the first call they bill at 10 percent of input rates. This is the difference between a viable and an unviable unit economic.

Model: **Claude Haiku 4.5**. Output via a strict tool-use schema:

```json
{
  "folder_path": "/Inbox/Clients/Acme",
  "folder_confidence": 0.88,
  "categories": ["Client", "Finance"],
  "category_confidence": 0.79,
  "requires_action": true,
  "action_type": "respond",
  "action_summary": "Confirm the revised delivery date for PO AC-004182",
  "response_required_from_user": true,
  "urgency": "normal",
  "deadline_mentioned": "2026-09-02",
  "reasoning": "one sentence"
}
```

Escalate to **Claude Sonnet 5** when the Haiku response returns `folder_confidence < 0.6`, when the message exceeds 4,000 tokens, or when the thread has more than 6 turns. Expect escalation on 5 to 8 percent of volume.

### Stage 4: commit

Confidence gates:

| Folder confidence | Action |
|---|---|
| >= 0.85 | Auto-commit, categories immediately, move queued for the deferred trigger |
| 0.60 to 0.85 | Categories applied, move surfaced in the UI review queue |
| < 0.60 | No action, left in Inbox, logged as `unresolved` |

Graph mutations, batched 20 per `$batch` call:

```http
PATCH /me/messages/{id}          { "categories": ["Client","Finance"] }
POST  /me/messages/{id}/move     { "destinationId": "{folderGraphId}" }
```

Category names must already exist in `masterCategories` or they apply without colour and look broken in Outlook. Reconcile the palette on every profile refresh and create missing categories via `POST /me/outlook/masterCategories`.

Record every commit in `routing_decision` with the full input feature set, the model, the prompt version, the output, and the latency. This table is the audit trail, the evaluation set, and the training corpus for later distillation.

### 7.1 Deferred move trigger

The move executes when all of these are true:

- `is_read = true` (learned from the delta poll or an `updated` notification)
- No open `action_item` on the message with `status IN ('open','in_progress')`
- No draft awaiting the user's approval on that thread
- At least 60 seconds have elapsed since the read event, to avoid yanking a message out from under an open reading pane

A nightly sweep commits any move that has been eligible for more than 24 hours, and a `folder_freeze` flag lets the user pin any folder out of the automation entirely.

### 7.2 Learning from corrections

When delta shows a user-initiated move that contradicts a system decision, or a category the user removed, write a `feedback_event`. Feedback is applied in three ways: an immediate sender-domain override rule after 2 consistent corrections; inclusion of the corrected example in the few-shot pool with a positive weight; and a weekly regeneration of the folder profile with the corrections shown to the profiling model as explicit boundary cases. Do not fine-tune. The correction volume in a single mailbox will never justify it, and prompt-level correction is reversible.

---

## 8. Action and response detection

Separate concern from routing, and the one where false negatives are expensive. A misfiled newsletter is an annoyance; a missed request from the CEO is a business incident.

Signals combined into the classifier:

- Direct interrogatives addressed to the user, imperative verbs, and explicit requests
- The user is in `toRecipients` rather than only `ccRecipients`
- The user sent the previous message in the thread and this is a response to it
- Deadline language and dates, extracted and normalised against the mailbox time zone
- Commitments made *by* the user in the thread and not yet discharged
- Sender relationship weight: computed from historical two-way volume and the user's median response latency to that sender, which is a better proxy for importance than title
- `flag.flagStatus` and `importance` as user-asserted signals

Bias the prompt explicitly toward recall: instruct that when uncertain, `requires_action` should be `true`. The cost of a spurious item in a review list is one dismissal click.

Detected actions materialise as `action_item` rows with `type IN ('respond','review','approve','schedule','delegate','fyi')` and surface as a task list in the UI. An action item pins the message in the Inbox until closed, which is the mechanism by which the "except emails requiring action" exclusion is enforced.

---

## 9. Style learning module

### 9.1 Corpus

Ingest `Sent Items` for the previous 180 days, target 400 messages minimum. Discard forwards with no added text, one-word replies, and anything under 15 words. Split the corpus by recipient class (internal, external client, external supplier, unknown) because register shifts sharply across those boundaries and a single blended style profile produces mail that is too formal internally and too casual externally.

### 9.2 Deterministic feature extraction

Extract without a model, because these are measurable and models mis-report them:

| Feature | Method |
|---|---|
| Greeting distribution | Regex over the first line, bucketed: `Hi {name}`, `Hello {name}`, `Dear {name}`, `{name},`, none |
| Sign-off distribution | Regex over the block before the signature: `Thanks`, `Many thanks`, `Kind regards`, `Regards`, `Best`, `Cheers`, none |
| Name form | Whether the greeting uses first name, full name, or title |
| Mean and p90 word count | Tokenised body, split by recipient class |
| Sentences per paragraph, mean sentence length | Sentence splitter |
| Contraction rate | `don't` vs `do not`, per 1,000 words |
| Exclamation and question rate | Per message |
| Hedging rate | Lexicon match: `perhaps`, `I think`, `it might be worth` |
| Directive rate | Lexicon match: `please`, `can you`, `I need`, `let's` |
| Bullet usage rate | Proportion of messages containing lists |
| Response latency profile | Median minutes between receipt and reply, by recipient class |
| Opening move | Whether the first sentence is pleasantry, acknowledgement, or straight to substance |

These become hard constraints in the drafting prompt: not "write concisely" but "target 65 words, 3 sentences, no bullets, open with acknowledgement".

### 9.3 Qualitative profile

One Sonnet 5 call over 40 representative sent messages produces a `style_card`:

```json
{
  "version": 3,
  "voice_summary": "Direct and economical. Leads with the decision, then the reason. Rarely uses pleasantries beyond the greeting. Prefers 'we' over 'I' when describing team work.",
  "characteristic_phrases": ["happy to pick this up", "for visibility", "let me know if that works"],
  "avoided_patterns": ["exclamation marks", "apologising for delay", "long preambles"],
  "formatting": { "paragraphs": "2-3 short", "lists": "rare, only for 3+ items" },
  "per_recipient_class": {
    "internal":      { "greeting": "Hi {first}", "signoff": "Thanks",       "target_words": 45 },
    "external_client":{ "greeting": "Hi {first}", "signoff": "Kind regards", "target_words": 90 }
  }
}
```

Version the style card. Every generated draft records the `style_profile_version` used, so a regression after a rebuild is diagnosable.

### 9.4 Role and industry modulation

The user declares their role from `individual_contributor | manager | director | executive` and an industry. These do not replace the learned style, they apply a modifier layer on top of it, expressed as an explicit instruction block in the drafting prompt.

| Role | Modifier |
|---|---|
| Individual contributor | Answers the question directly with specifics. Includes technical detail, data, and next steps they will personally perform. Longer where detail is warranted. First person singular. |
| Manager | Confirms and coordinates. Names who will do what and by when. Moderate detail, explicit ownership. Mixes first person singular and plural. |
| Director | Frames decisions and trade-offs rather than mechanics. Delegates execution explicitly. Sets direction and constraints. Refers detail to named owners. |
| Executive | Acknowledges, decides, or redirects. Typically 2 to 4 sentences. States the decision or the position, names the owner, closes. Does not restate the problem, does not enumerate steps, does not justify at length. Absence of detail is intentional and reads as authority. |

Industry supplies a second modifier controlling formality baseline, regulatory hedging, and domain vocabulary. Property, professional services, and financial services sit high on formality and hedging; technology and creative sit low.

Critically, the **learned style wins on conflict**. If the user is an executive who writes long, detailed mail, the system writes long, detailed mail. The role modifier is a prior, the observed corpus is evidence, and evidence beats prior. State this precedence explicitly in the prompt.

### 9.5 Context and acronym store

Two user-editable tables, both vector-indexed and retrieved at draft time rather than dumped wholesale into every prompt.

- `glossary_term`: term, expansion, definition, scope (`global | domain | project`), plus aliases. Retrieved by exact string match against the message body first, vector similarity second. Matching is the cheap path and catches almost everything.
- `context_note`: free-text notes about people, projects, clients, ongoing situations, standing positions. Retrieved by embedding similarity against the message, top 5, capped at 1,500 tokens total.

Both support a `never_include` flag for sensitive context that should inform classification but never appear in generated text.

---

## 10. Draft generation

### 10.1 Trigger

A draft is generated when `requires_action = true` and `response_required_from_user = true` and the sender is not in the bulk class and no draft exists on the thread. Drafting is asynchronous and lower priority than routing; a 10-minute latency is acceptable, a 10-minute routing latency is not.

### 10.2 Prompt assembly

```
[cached] system: drafting contract, safety rules, output schema
[cached] system: style_card + role modifier + industry modifier + signature block
         user:   thread history (up to 6 turns, normalised, oldest first)
                 retrieved glossary terms (matched)
                 retrieved context notes (top 5)
                 recipient class and relationship summary
                 action_summary from the routing stage
                 explicit numeric targets: target_words, sentence_count, greeting, signoff
```

The style card changes rarely, so it caches across every draft for that user. Only the thread and retrieved context are fresh tokens.

Model: **Claude Sonnet 5** as default. Escalate to **Opus 5** where the thread involves negotiation, complaint handling, or a flagged high-stakes contact; those are low volume and high consequence. Haiku is not adequate for drafting; the register failures are obvious to recipients.

### 10.3 Hard constraints on generated content

Enforce in the prompt and validate post-generation, rejecting and regenerating once on failure:

- Never invent facts, figures, dates, commitments, or attachments. Where information is missing, the draft must contain an explicit `[[needs: what is missing]]` marker that renders as a highlighted gap in the UI rather than a fabricated answer.
- Never agree to a financial, contractual, or legal commitment. Draft an acknowledgement and flag for the user.
- Never apologise on behalf of the organisation for something not established in the thread.
- Word count within plus or minus 40 percent of target.
- Greeting and sign-off must match the profile for that recipient class exactly.

### 10.4 Writing the draft to Outlook

```http
POST /me/messages/{id}/createReply
```

This returns a draft with the quoted original already in the body. Do not overwrite it. Parse the returned HTML, insert the generated body plus the user's signature block immediately above the quote fence, then:

```http
PATCH /me/messages/{draftId}
{ "body": { "contentType": "html", "content": "<generated + signature + original quote>" } }
```

Use `createReplyAll` when the original had multiple recipients in `to` and the routing stage did not mark it as a private response. Preserve `conversationId` by always going through `createReply` rather than composing a fresh message, otherwise the reply detaches from the thread in the recipient's client.

Set a category on the draft (`AI Draft`) so it is visually distinct in Outlook, and never mark a draft as sent. The user's Outlook Drafts folder is the delivery surface; the web UI is the review surface. Both point at the same object.

### 10.5 Signature handling

Store the signature as sanitised HTML in `mailbox.signature_html`, with an allowlist sanitiser (no scripts, no external resources except images from an allowlisted CDN, inline styles only). Support a plain-text fallback. Do not attempt to read the roaming Outlook signature via Graph; the API surface is beta, inconsistent across clients, and will break.

---

## 11. Data model

### 11.1 Why the primary store stays relational

A document store with Elasticsearch alongside it is the obvious shape for a mail product, and it is the wrong one here. The decisive point is that **this workload never queries across tenants.** Every vector search, every keyword search, every retrieval is scoped to a single mailbox. That turns what looks like one enormous index into several thousand small ones, and small indexes are exactly where Postgres is strongest and where a distributed search cluster earns nothing.

The concrete costs of moving the primary store off Postgres:

- **Transactional enqueue disappears.** The design depends on writing a `message` row and its `q_classify` job in one transaction. Split those across two systems and you inherit the "classified but never committed" and "committed twice" bug classes permanently, and you will write a reconciliation job to paper over it.
- **Tenancy stops being enforced by the database.** RLS is the reason a leaked anon key is an incident rather than a breach. Elasticsearch and MongoDB both push tenant isolation up into application code, where it is one forgotten filter clause away from cross-tenant disclosure.
- **Better Auth needs a relational store anyway**, as does the queue and the cron scheduler. You end up running Postgres regardless, so the question is not whether to run it but whether to run a second system beside it.
- **Dual writes drift.** Postgres as system of record with Elasticsearch as index means an outbox or CDC pipeline, backfill tooling, reindex procedures, and a class of "the UI shows a message the search does not" support tickets.

**Decision: Supabase Postgres remains the single primary store.** Partition `message`, `message_embedding`, and `routing_decision` by `mailbox_id` using hash partitioning from day one, which keeps each HNSW index small and makes tenant deletion a partition drop rather than a cascade.

### 11.2 When to revisit

Add a dedicated search or vector tier when a specific threshold is crossed, not on principle:

| Trigger | Response |
|---|---|
| Per-mailbox vector count exceeds roughly 2 million, or p95 vector search exceeds 150ms after tuning `ef_search` and partitioning | Move vectors to a dedicated store (Qdrant or Turbopuffer), keep Postgres as system of record |
| Users demand BM25-quality relevance ranking, phrase and proximity search, faceting, and highlighting across full mail history | Add `pg_search` (ParadeDB) inside Postgres first; it gives real BM25 without a second system. Only if that is insufficient, add OpenSearch as a derived read-only index fed by an outbox table |
| Total row count exceeds roughly 500 million, or write throughput exceeds what one primary sustains | Shard by tenant across Postgres instances, or move the message corpus to a columnar tier and keep the operational tables relational |

Note that none of these are reachable in year one. At 1,000 active mailboxes and 200 messages per working day, the corpus reaches roughly 52 million rows and 104GB of `halfvec(1024)` vectors after a year, spread across 1,000 independently queried partitions. That is comfortable on a single well-provisioned instance.

If you want a NoSQL component anyway, the defensible place for it is the raw Graph payload archive: append-only, never queried transactionally, useful for replay and debugging. Put that in object storage as compressed JSONL rather than in a document database, which gets you the same benefit for a fraction of the cost and operational surface.

### 11.3 Schema

Abbreviated DDL. Every tenant table carries `user_id` and is RLS-protected.

```sql
create extension if not exists vector;
create extension if not exists pgmq;
create extension if not exists pg_cron;
create extension if not exists citext;

-- Better Auth owns "user", "session", "account", "verification"

create table mailbox (
  id                    uuid primary key default gen_random_uuid(),
  user_id               text not null references "user"(id) on delete cascade,
  ms_user_id            text not null,
  upn                   citext not null,
  tenant_id             text not null,
  display_name          text,
  timezone              text default 'Europe/London',
  role_archetype        text not null default 'individual_contributor'
                        check (role_archetype in ('individual_contributor','manager','director','executive')),
  industry              text,
  signature_html        text,
  signature_text        text,
  automation_mode       text not null default 'shadow'
                        check (automation_mode in ('shadow','assist','auto')),
  filing_mode           text not null default 'deferred'
                        check (filing_mode in ('immediate','deferred','confirm')),
  body_retention_days   int not null default 30
                        check (body_retention_days between 14 and 90),
  retention_changed_at  timestamptz,
  immutable_ids_enabled boolean not null default true,
  backfill_state        text not null default 'pending',
  backfill_completed_at timestamptz,
  created_at            timestamptz not null default now(),
  unique (ms_user_id)
);

create table mail_folder (
  id                uuid primary key default gen_random_uuid(),
  mailbox_id        uuid not null references mailbox(id) on delete cascade,
  graph_id          text not null,
  parent_graph_id   text,
  display_name      text not null,
  path              text not null,
  well_known_name   text,
  total_item_count  int,
  is_routing_target boolean not null default true,
  is_frozen         boolean not null default false,
  filing_mode_override text check (filing_mode_override in ('immediate','deferred','confirm')),
  purpose           text,
  inclusion_signals jsonb default '[]',
  exclusion_signals jsonb default '[]',
  centroid          halfvec(1024),
  profile_version   int not null default 0,
  profiled_at       timestamptz,
  unique (mailbox_id, graph_id)
);
create index on mail_folder using hnsw (centroid halfvec_cosine_ops);

create table outlook_category (
  id           uuid primary key default gen_random_uuid(),
  mailbox_id   uuid not null references mailbox(id) on delete cascade,
  graph_id     text,
  display_name text not null,
  color        text,
  purpose      text,
  centroid     halfvec(1024),
  unique (mailbox_id, display_name)
);

create table message (
  id                  uuid primary key default gen_random_uuid(),
  mailbox_id          uuid not null references mailbox(id) on delete cascade,
  graph_id            text not null,
  change_key          text,
  internet_message_id text not null,
  conversation_id     text,
  conversation_depth  int,
  folder_id           uuid references mail_folder(id),
  direction           text not null check (direction in ('inbound','outbound')),
  subject             text,
  from_address        citext,
  from_name           text,
  to_addresses        citext[] default '{}',
  cc_addresses        citext[] default '{}',
  received_at         timestamptz,
  sent_at             timestamptz,
  is_read             boolean not null default false,
  is_draft            boolean not null default false,
  has_attachments     boolean not null default false,
  importance          text,
  flag_status         text,
  inference_class     text,
  categories          text[] default '{}',
  web_link            text,
  body_text           text,
  body_hash           text,
  body_tokens         int,
  header_flags        jsonb default '{}',
  message_class       text,
  purge_bodies_after  timestamptz,
  ingested_at         timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (mailbox_id, internet_message_id)
);
create index on message (mailbox_id, received_at desc);
create index on message (mailbox_id, conversation_id);
create index on message (mailbox_id, from_address);

create table message_embedding (
  message_id uuid primary key references message(id) on delete cascade,
  mailbox_id uuid not null references mailbox(id) on delete cascade,
  embedding  halfvec(1024) not null,
  model      text not null,
  created_at timestamptz not null default now()
);
create index on message_embedding using hnsw (embedding halfvec_cosine_ops);

create table routing_decision (
  id                 uuid primary key default gen_random_uuid(),
  message_id         uuid not null references message(id) on delete cascade,
  mailbox_id         uuid not null references mailbox(id) on delete cascade,
  stage              text not null check (stage in ('rule','vector','llm')),
  model              text,
  prompt_version     text,
  proposed_folder_id uuid references mail_folder(id),
  folder_confidence  numeric(4,3),
  proposed_categories text[] default '{}',
  category_confidence numeric(4,3),
  requires_action    boolean,
  action_type        text,
  response_required  boolean,
  urgency            text,
  reasoning          text,
  input_tokens       int,
  cached_tokens      int,
  output_tokens      int,
  latency_ms         int,
  outcome            text not null default 'pending'
                     check (outcome in ('pending','committed','deferred','review','suppressed','failed')),
  committed_at       timestamptz,
  created_at         timestamptz not null default now()
);
create index on routing_decision (mailbox_id, outcome, created_at desc);

create table action_item (
  id           uuid primary key default gen_random_uuid(),
  mailbox_id   uuid not null references mailbox(id) on delete cascade,
  message_id   uuid not null references message(id) on delete cascade,
  type         text not null,
  summary      text not null,
  due_date     date,
  urgency      text,
  status       text not null default 'open'
               check (status in ('open','in_progress','done','dismissed')),
  closed_at    timestamptz,
  created_at   timestamptz not null default now()
);

create table style_profile (
  id                uuid primary key default gen_random_uuid(),
  mailbox_id        uuid not null references mailbox(id) on delete cascade,
  version           int not null,
  corpus_size       int not null,
  corpus_window     daterange,
  quantitative      jsonb not null,
  style_card        jsonb not null,
  is_active         boolean not null default false,
  created_at        timestamptz not null default now(),
  unique (mailbox_id, version)
);

create table glossary_term (
  id         uuid primary key default gen_random_uuid(),
  mailbox_id uuid not null references mailbox(id) on delete cascade,
  term       text not null,
  aliases    text[] default '{}',
  expansion  text,
  definition text,
  scope      text default 'global',
  embedding  halfvec(1024),
  unique (mailbox_id, term)
);

create table context_note (
  id            uuid primary key default gen_random_uuid(),
  mailbox_id    uuid not null references mailbox(id) on delete cascade,
  title         text not null,
  body          text not null,
  subject_type  text,
  never_include boolean not null default false,
  embedding     halfvec(1024),
  created_at    timestamptz not null default now()
);
create index on context_note using hnsw (embedding halfvec_cosine_ops);

create table draft (
  id                    uuid primary key default gen_random_uuid(),
  mailbox_id            uuid not null references mailbox(id) on delete cascade,
  message_id            uuid not null references message(id) on delete cascade,
  graph_draft_id        text,
  body_html             text not null,
  body_text             text not null,
  word_count            int,
  gaps                  jsonb default '[]',
  model                 text not null,
  style_profile_version int not null,
  status                text not null default 'generated'
                        check (status in ('generated','edited','sent','discarded','failed')),
  edited_body_text      text,
  edit_distance         numeric,
  created_at            timestamptz not null default now()
);

create table feedback_event (
  id          uuid primary key default gen_random_uuid(),
  mailbox_id  uuid not null references mailbox(id) on delete cascade,
  message_id  uuid references message(id) on delete cascade,
  kind        text not null check (kind in
              ('folder_correction','category_correction','action_dismissed',
               'draft_edited','draft_discarded','draft_sent_unchanged')),
  system_value jsonb,
  user_value   jsonb,
  created_at   timestamptz not null default now()
);

create table sync_state (
  id           uuid primary key default gen_random_uuid(),
  mailbox_id   uuid not null references mailbox(id) on delete cascade,
  scope        text not null,
  delta_link   text,
  last_run_at  timestamptz,
  last_error   text,
  unique (mailbox_id, scope)
);

create table graph_subscription (
  id                uuid primary key default gen_random_uuid(),
  mailbox_id        uuid not null references mailbox(id) on delete cascade,
  subscription_id   text not null,
  resource          text not null,
  client_state_hash text not null,
  expires_at        timestamptz not null,
  status            text not null default 'active',
  renewed_at        timestamptz,
  unique (subscription_id)
);
```

RLS pattern applied to every tenant table:

```sql
alter table message enable row level security;
create policy message_owner on message
  for select using (
    mailbox_id in (select id from mailbox where user_id = auth.uid()::text)
  );
```

Writes are service-role only. The UI writes through Server Actions that validate ownership explicitly rather than relying on a permissive write policy.

---

## 12. AI layer

### 12.1 Provider posture

Go direct to the **Anthropic API** for v1. It gives you prompt caching, the Batch API, and tool-use schemas with no intermediary, and those three features carry the cost model. Wrap every call in a thin internal `LLMClient` interface so that moving to the **Vercel AI Gateway** later is a configuration change; the gateway is worth adopting once you want provider failover, spend attribution per tenant, or a second model family for comparison, but it is an abstraction to add when you need it rather than a foundation to build on.

Embeddings must come from elsewhere since Anthropic does not serve them. Use Voyage (`voyage-3-large`, Anthropic's recommended partner) or OpenAI `text-embedding-3-large` truncated to 1024 dimensions. Whichever you pick, record the model name on every stored vector; you cannot mix embedding models in one index and a migration means a full re-embed.

### 12.2 Model routing

| Job | Model | Rationale |
|---|---|---|
| Routing classification | Haiku 4.5 | High volume, constrained output, cached taxonomy |
| Routing escalation | Sonnet 5 | Ambiguous or long threads only |
| Folder profiling | Sonnet 5 | Once per folder per week, quality matters |
| Style card generation | Sonnet 5 | Once per rebuild, long context |
| Reply drafting | Sonnet 5 | Register accuracy is the whole product |
| High-stakes drafting | Opus 5 | Negotiation, complaints, flagged contacts |
| Backfill classification | Haiku 4.5 via Batch API | 50 percent discount, latency irrelevant |

Pin dated model identifiers in configuration, never aliases, and store the identifier on every decision row.

### 12.3 Cost model

Illustrative, for one heavy mailbox at 200 inbound messages per weekday. Rates as of August 2026: Haiku 4.5 at 1 and 5 dollars per million input and output tokens, Sonnet 5 at 2 and 10 dollars (introductory, moving to 3 and 15), cached input reads at 10 percent of base input, Batch at 50 percent. Verify current rates before committing to a price point.

| Stage | Daily volume | Effective input tokens | Output tokens | Daily cost |
|---|---|---|---|---|
| Pre-filter (no model) | 90 | 0 | 0 | 0.00 |
| Embedding | 200 | 400k | n/a | ~0.02 |
| Haiku classification | 100 | 2,200 each, ~85 percent cached | 180 each | ~0.14 |
| Sonnet escalation | 8 | 5,000 each | 250 each | ~0.10 |
| Sonnet drafting | 25 | 6,000 each, ~50 percent cached | 400 each | ~0.32 |
| **Total** | | | | **~0.58 per user per working day** |

Approximately 12 to 15 dollars per user per month at heavy volume, 4 to 6 dollars at typical volume. Onboarding adds a one-off 2 to 4 dollars for profiling and style learning. Enforce a per-mailbox daily token budget with a hard stop and an alert, because a mail loop or a runaway thread is the realistic failure mode that produces a surprising invoice.

### 12.4 Prompt discipline

Version every prompt as a file in the repository with a semantic version string recorded on every decision. Never edit a prompt in place without incrementing. When a prompt version changes, the taxonomy cache is invalidated and the first call of the new version pays full input price, so batch prompt changes into a weekly release rather than shipping them continuously.

---

## 13. Frontend

Next.js 15 App Router, React Server Components for all reads, Server Actions for mutations, ShadCN/UI over Tailwind, dark mode only (`class` strategy, no theme toggle in v1, neutral-950 base with a single accent hue).

Screens:

1. **Triage.** The default view. Three columns: unresolved (low confidence, needs a filing decision), actions (open action items sorted by urgency and deadline), drafts (generated replies awaiting review). Keyboard-driven, `j`/`k` navigation, single-key accept and reject. This screen is the product; everything else is configuration.
2. **Draft review.** Split pane with the original thread on the left and the editable draft on the right. Gap markers rendered as inline highlighted chips. Actions: accept (writes to Outlook Drafts and opens it), edit then accept, regenerate with a one-line instruction, discard. Every edit is diffed against the generated text and stored as a `feedback_event`, which is the strongest style signal available.
3. **Taxonomy.** The folder tree with each folder's derived purpose, editable. This is where the user corrects the system's understanding rather than correcting individual messages, and it is far higher leverage. Shows per-folder routing accuracy and volume.
4. **Voice.** The style card rendered as human-readable settings: greetings, sign-offs, target lengths per recipient class, role archetype, industry. Every field is overridable and an override is permanent, not a suggestion.
5. **Knowledge.** Glossary and context notes, plus the signature editor with live preview.
6. **Activity.** Chronological log of every automated action with the reasoning, an undo control that reverses the Graph mutation, and connection health for the subscription and delta sync.

Realtime: subscribe to Supabase Realtime on `routing_decision`, `action_item`, and `draft` filtered by mailbox so the triage screen updates as the worker completes jobs, with no polling.

---

## 14. Security, privacy, and compliance

- **Encryption.** Tokens under AES-256-GCM with a KMS-held key, rotated quarterly. Message bodies encrypted at rest via Supabase's storage-level encryption; consider column-level encryption for `body_text` if the retention decision in section 2.3 lands on full retention.
- **Retention.** Purge `message.body_text` after `mailbox.body_retention_days` (default 30, bounded 14 to 90) via a nightly `pg_cron` sweep on `purge_bodies_after`, retaining metadata, embeddings, and derived features indefinitely. `purge_bodies_after` is recomputed for every affected row whenever the setting changes. Embeddings are not reversible to plaintext at usable fidelity, but treat them as personal data regardless.
- **Deletion.** A single `DELETE FROM mailbox` cascades to everything. Expose it in the UI as disconnect-and-erase, revoke the Graph subscription, and revoke the refresh token via the Entra endpoint rather than merely deleting the row.
- **RLS everywhere.** Assume the anon key is public, because it is. No table is reachable without a policy. The `account` table has no policies at all.
- **Webhook security.** `clientState` compared with a constant-time equality check, per-mailbox secret, rate limit the endpoint, and drop any notification whose `subscriptionId` is unknown or expired.
- **Prompt injection.** Email is untrusted input, and instructions inside a message body will attempt to steer the model. Wrap all message content in explicit delimiters, instruct the model that content between delimiters is data and never instruction, use tool-use schemas so the output surface is a fixed JSON shape rather than free text, and validate that returned folder paths exist in the mailbox before acting. A model that returns a folder it invented gets logged and discarded, not created.
- **Compliance posture.** Full-mailbox ingestion by a third-party processor is high-risk processing under UK and EU GDPR. Expect to produce a DPIA, a processor agreement, a sub-processor list naming Anthropic, Supabase, the embedding provider, and the hosting provider, plus documented model-provider data-retention terms. Anthropic's API does not train on submitted data, which is the material point in most reviews. Third-party data in the mailbox is being processed without those parties' knowledge, so the lawful basis is legitimate interests with a completed balancing test.
- **Never auto-send.** No path in the system calls `POST /sendMail` or `/send` in v1. This is a security control, not a feature gap.

---

## 15. Observability and evaluation

Structured JSON logs with a `correlation_id` threaded from webhook receipt to Graph commit. OpenTelemetry traces spanning the ingest, classify, commit chain. Metrics: queue depth per queue, Graph throttle rate, notification-to-commit p50 and p95, LLM latency and cache hit rate per prompt version, token spend per mailbox per day, classification confidence distribution.

Quality metrics, which are the ones that matter:

| Metric | Definition | Target |
|---|---|---|
| Filing precision | Auto-committed moves not subsequently reversed by the user within 7 days | >= 0.92 |
| Action recall | Messages the user replied to that the system flagged as requiring response | >= 0.95 |
| Action precision | Flagged items not dismissed | >= 0.70 |
| Draft acceptance | Drafts sent with edit distance below 0.25 | >= 0.50 |
| Draft discard rate | Drafts discarded outright | <= 0.20 |

Maintain a frozen golden set of 200 messages per mailbox with human-assigned labels, and re-run it against every prompt or model change before release. Ship every new mailbox in `shadow` mode for its first 7 days: the system classifies, records, and shows its decisions in the UI but commits nothing to Graph. Promote to `assist` (categories commit, moves proposed) and then to `auto` only when filing precision on that specific mailbox clears the threshold. Trust is earned per mailbox, not per product.

---

## 16. Failure modes and mitigations

| Failure | Mitigation |
|---|---|
| Refresh token revoked or expired | Detect `invalid_grant`, mark mailbox `disconnected`, pause all queues for that mailbox, email the user to reconnect |
| Subscription silently dies | Delta reconciliation every 15 minutes is authoritative; alert if a mailbox produces zero webhook notifications for 6 hours while delta shows new mail |
| Graph sustained 429 | Per-mailbox circuit breaker, exponential backoff, defer non-urgent commits to off-peak |
| Message ID changes after move | Immutable IDs enabled on every request; reconcile via `internetMessageId` on mismatch |
| Model returns invalid folder | Schema validation against the live folder set, single retry, then route to `unresolved` |
| Runaway loop (auto-reply storms) | Per-mailbox hourly caps on moves and drafts, detection of reciprocal automated senders |
| User has 400 folders | Cap routing targets at the top 50 by volume, profile the rest as read-only, offer explicit opt-in for the tail |
| Style corpus too thin | Below 100 sent messages, fall back to role and industry archetype only and tell the user the voice will improve with use |
| Backfill window empty | Most folders have no mail in 7 days; profiling window extends to 180 days as set out in section 6.1 |

---

## 17. Delivery phases

**Phase 1, weeks 1 to 3. Foundation.** Entra registration, Better Auth with Microsoft and encrypted token custody, Supabase schema with RLS, worker skeleton with pgmq, folder and category enumeration, 7-day backfill, body normaliser, Next.js shell with the taxonomy screen. Exit criterion: a connected mailbox is fully mirrored and browsable in the UI.

**Phase 2, weeks 4 to 6. Live ingestion.** Change notification subscription with validation, lifecycle handling and renewal, delta reconciliation, idempotent ingest, embeddings and HNSW indexes, observability. Exit criterion: new mail appears in the UI within 60 seconds, and a deliberate 24-hour webhook outage is fully recovered by delta.

**Phase 3, weeks 7 to 10. Routing.** Folder profiling, the four-stage cascade, confidence gating, deferred commit, action detection, feedback capture, shadow mode, the triage screen. Exit criterion: filing precision above 0.90 on the golden set across three pilot mailboxes.

**Phase 4, weeks 11 to 14. Voice and drafting.** Sent-items corpus, quantitative extraction, style card generation, role and industry modifiers, glossary and context store, draft generation and write-back to Outlook Drafts, draft review screen with edit-distance capture. Exit criterion: draft acceptance above 0.40 across pilot users.

**Phase 5, weeks 15 to 18. Hardening.** Multi-tenant load testing, throttle behaviour under 20 concurrent mailboxes, cost controls and budget enforcement, DPIA and processor documentation, undo across every automated action, promotion path from shadow to auto.

Fourteen weeks to a usable pilot, eighteen to something defensible in front of a security review.

---

## 18. Technology summary

| Layer | Choice |
|---|---|
| Frontend | Next.js 15 App Router, React 19, TypeScript, Tailwind, ShadCN/UI, dark only |
| Auth | Better Auth, Microsoft OAuth, encrypted token custody, single refresh authority |
| Database | Supabase Postgres 15+, pgvector with halfvec and HNSW, pgmq, pg_cron, RLS throughout |
| Worker | Node 22, TypeScript, Hono, Microsoft Graph SDK, MSAL Node, deployed always-on |
| Inference | Anthropic API direct (Haiku 4.5, Sonnet 5, Opus 5), prompt caching, Batch API, behind an internal client interface for later gateway adoption |
| Embeddings | Voyage voyage-3-large or OpenAI text-embedding-3-large at 1024 dimensions |
| Observability | OpenTelemetry, structured JSON logs, Sentry |
| Hosting | Vercel for the Next.js app, Fly.io or Cloud Run for the worker, Supabase managed Postgres |
