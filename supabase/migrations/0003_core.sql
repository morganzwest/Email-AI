-- 0003_core.sql
-- Manifest section 5.4. mailbox, mail_folder, outlook_category.

create table mailbox (
  id                    uuid primary key default gen_random_uuid(),
  user_id               text not null references "user"(id) on delete cascade,
  ms_user_id            text not null,
  upn                   citext not null,
  tenant_id             text not null,
  display_name          text,
  timezone              text not null default 'Europe/London',
  locale                text not null default 'en-GB',

  role_archetype        text not null default 'individual_contributor'
    check (role_archetype in ('individual_contributor','manager','director','executive')),
  industry              text,

  signature_html        text,
  signature_text        text,

  automation_mode       text not null default 'shadow'
    check (automation_mode in ('shadow','assist','auto')),
  filing_mode           text not null default 'deferred'
    check (filing_mode in ('immediate','deferred','confirm')),
  drafting_enabled      boolean not null default true,

  body_retention_days   int not null default 30
    check (body_retention_days between 14 and 90),
  retention_changed_at  timestamptz,

  immutable_ids_enabled boolean not null default true,
  connection_status     text not null default 'connected'
    check (connection_status in ('connected','disconnected','suspended')),
  backfill_state        text not null default 'pending'
    check (backfill_state in ('pending','folders','messages','profiling','style','complete','failed')),
  backfill_completed_at timestamptz,
  shadow_until          timestamptz,

  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (ms_user_id)
);
create index mailbox_user_idx on mailbox (user_id);

create table mail_folder (
  id                   uuid primary key default gen_random_uuid(),
  mailbox_id           uuid not null references mailbox(id) on delete cascade,
  graph_id             text not null,
  parent_graph_id      text,
  display_name         text not null,
  path                 text not null,
  depth                int not null default 0,
  well_known_name      text,
  total_item_count     int,

  is_routing_target    boolean not null default true,
  is_frozen            boolean not null default false,
  filing_mode_override text check (filing_mode_override in ('immediate','deferred','confirm')),

  purpose              text,
  purpose_source       text not null default 'none'
    check (purpose_source in ('none','model','user')),
  inclusion_signals    jsonb not null default '[]',
  exclusion_signals    jsonb not null default '[]',
  typical_senders      jsonb not null default '[]',
  expected_weekly_volume int,
  profile_confidence   numeric(4,3),
  centroid             halfvec(1024),
  profile_embedding    halfvec(1024),
  profile_version      int not null default 0,
  profiled_at          timestamptz,

  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (mailbox_id, graph_id),
  unique (mailbox_id, path)
);
create index mail_folder_mailbox_idx on mail_folder (mailbox_id);
create index mail_folder_centroid_idx on mail_folder
  using hnsw (centroid halfvec_cosine_ops) with (m = 16, ef_construction = 64);

create table outlook_category (
  id             uuid primary key default gen_random_uuid(),
  mailbox_id     uuid not null references mailbox(id) on delete cascade,
  graph_id       text,
  display_name   text not null,
  color          text,
  purpose        text,
  purpose_source text not null default 'none'
    check (purpose_source in ('none','model','user')),
  centroid       halfvec(1024),
  is_assignable  boolean not null default true,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (mailbox_id, display_name)
);
create index outlook_category_mailbox_idx on outlook_category (mailbox_id);
