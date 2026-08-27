-- 0004_message.sql
-- Manifest section 5.5. Hash-partitioned on mailbox_id; every query is
-- mailbox-scoped so partition pruning is total.

create table message (
  id                    uuid not null default gen_random_uuid(),
  mailbox_id            uuid not null,
  graph_id              text not null,
  change_key            text,
  internet_message_id   text not null,
  conversation_id       text,
  conversation_index    text,
  conversation_depth    int,
  folder_id             uuid,
  folder_path_at_ingest text,

  direction             text not null check (direction in ('inbound','outbound')),
  subject               text,
  from_address          citext,
  from_name             text,
  from_domain           citext,
  to_addresses          citext[] not null default '{}',
  cc_addresses          citext[] not null default '{}',
  recipient_count       int not null default 0,
  user_in_to            boolean not null default false,
  user_in_cc            boolean not null default false,

  received_at           timestamptz,
  sent_at               timestamptz,
  is_read               boolean not null default false,
  read_at               timestamptz,
  is_draft              boolean not null default false,
  has_attachments       boolean not null default false,
  importance            text,
  flag_status           text,
  inference_class       text,
  categories            text[] not null default '{}',
  web_link              text,

  body_text             text,
  body_hash             text,
  body_tokens           int,
  language              text,
  header_flags          jsonb not null default '{}',
  message_class         text not null default 'unknown'
    check (message_class in ('unknown','human','bulk','automated','calendar','system')),

  is_deleted            boolean not null default false,
  purge_bodies_after    timestamptz,
  bodies_purged_at      timestamptz,
  ingested_at           timestamptz not null default now(),
  updated_at            timestamptz not null default now(),

  primary key (mailbox_id, id),
  unique (mailbox_id, internet_message_id)
) partition by hash (mailbox_id);

do $$
begin
  for i in 0..15 loop
    execute format(
      'create table message_p%s partition of message for values with (modulus 16, remainder %s)',
      i, i);
  end loop;
end $$;

create index message_received_idx     on message (mailbox_id, received_at desc);
create index message_conversation_idx on message (mailbox_id, conversation_id);
create index message_sender_idx       on message (mailbox_id, from_domain);
create index message_graph_idx        on message (mailbox_id, graph_id);
create index message_purge_idx        on message (purge_bodies_after)
  where body_text is not null;
create index message_pending_move_idx on message (mailbox_id, is_read, read_at)
  where is_read = true;
-- Prefilter rule R9 dedupes on body hash plus sender within a 7-day window.
create index message_body_hash_idx    on message (mailbox_id, body_hash, from_address)
  where body_hash is not null;

create table message_embedding (
  mailbox_id uuid not null,
  message_id uuid not null,
  embedding  halfvec(1024) not null,
  model      text not null,
  created_at timestamptz not null default now(),
  primary key (mailbox_id, message_id)
) partition by hash (mailbox_id);

do $$
begin
  for i in 0..15 loop
    execute format(
      'create table message_embedding_p%s partition of message_embedding for values with (modulus 16, remainder %s)',
      i, i);
  end loop;
end $$;

create index message_embedding_hnsw on message_embedding
  using hnsw (embedding halfvec_cosine_ops) with (m = 16, ef_construction = 64);

-- message.folder_id is deliberately not a foreign key: mail_folder is
-- unpartitioned and the composite key makes the reference awkward. Referential
-- integrity is enforced in commit.ts and asserted by consistency-check.
