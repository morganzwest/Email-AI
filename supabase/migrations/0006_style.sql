-- 0006_style.sql
-- Manifest section 5.7. style_profile, glossary_term, context_note, draft.

create table style_profile (
  id             uuid primary key default gen_random_uuid(),
  mailbox_id     uuid not null references mailbox(id) on delete cascade,
  version        int not null,
  corpus_size    int not null,
  corpus_from    date not null,
  corpus_to      date not null,
  quantitative   jsonb not null,
  style_card     jsonb not null,
  user_overrides jsonb not null default '{}',
  model          text,
  prompt_version text,
  is_active      boolean not null default false,
  created_at     timestamptz not null default now(),
  unique (mailbox_id, version)
);
create unique index style_profile_active_idx on style_profile (mailbox_id) where is_active;

create table glossary_term (
  id            uuid primary key default gen_random_uuid(),
  mailbox_id    uuid not null references mailbox(id) on delete cascade,
  term          text not null,
  aliases       text[] not null default '{}',
  expansion     text,
  definition    text,
  scope         text not null default 'global'
    check (scope in ('global','domain','project')),
  never_include boolean not null default false,
  embedding     halfvec(1024),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (mailbox_id, term)
);
create index glossary_term_trgm on glossary_term using gin (term gin_trgm_ops);
create index glossary_term_mailbox_idx on glossary_term (mailbox_id);

create table context_note (
  id            uuid primary key default gen_random_uuid(),
  mailbox_id    uuid not null references mailbox(id) on delete cascade,
  title         text not null,
  body          text not null,
  subject_type  text check (subject_type in ('person','project','client','policy','other')),
  never_include boolean not null default false,
  embedding     halfvec(1024),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index context_note_hnsw on context_note
  using hnsw (embedding halfvec_cosine_ops) with (m = 16, ef_construction = 64);
create index context_note_mailbox_idx on context_note (mailbox_id);

create table draft (
  id                    uuid primary key default gen_random_uuid(),
  mailbox_id            uuid not null references mailbox(id) on delete cascade,
  message_id            uuid not null,
  conversation_id       text,
  graph_draft_id        text,
  reply_mode            text not null check (reply_mode in ('reply','reply_all')),
  body_text             text not null,
  body_html             text not null,
  word_count            int not null,
  gaps                  jsonb not null default '[]',
  model                 text not null,
  prompt_version        text not null,
  style_profile_version int not null,
  status                text not null default 'generated'
    check (status in ('generated','written_to_outlook','edited','accepted','discarded','failed')),
  edited_body_text      text,
  edit_distance         numeric(5,4),
  input_tokens          int,
  cached_tokens         int,
  output_tokens         int,
  latency_ms            int,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (mailbox_id, message_id)
);
create index draft_pending_idx on draft (mailbox_id, status, created_at desc);
