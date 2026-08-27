-- 0009_functions.sql
-- Manifest section 5.10. Triggers, helper functions, SSE notify bridge.

/* --- updated_at maintenance --------------------------------------------- */

create or replace function touch_updated_at() returns trigger
language plpgsql as $$ begin new.updated_at = now(); return new; end $$;

do $$
declare t text;
begin
  foreach t in array array[
    'mailbox','mail_folder','outlook_category','message','action_item',
    'glossary_term','context_note','draft'
  ] loop
    execute format(
      'create trigger %I_touch before update on %I for each row execute function touch_updated_at()',
      t, t);
  end loop;
end $$;

/* --- Retention window recomputation when the setting changes ------------ */

create or replace function apply_retention_window() returns trigger
language plpgsql as $$
begin
  if new.body_retention_days is distinct from old.body_retention_days then
    update message
       set purge_bodies_after = received_at + (new.body_retention_days || ' days')::interval
     where mailbox_id = new.id;
  end if;
  return null;
end $$;

create trigger mailbox_retention after update of body_retention_days on mailbox
  for each row execute function apply_retention_window();

-- retention_changed_at is stamped on the row being updated, so it must run
-- before the write rather than after it.
create or replace function stamp_retention_changed_at() returns trigger
language plpgsql as $$
begin
  if new.body_retention_days is distinct from old.body_retention_days then
    new.retention_changed_at = now();
  end if;
  return new;
end $$;

create trigger mailbox_retention_stamp before update of body_retention_days on mailbox
  for each row execute function stamp_retention_changed_at();

/* --- SSE bridge ---------------------------------------------------------
   Payload must stay under 8000 bytes and contain no message content.        */

create or replace function notify_mailbox() returns trigger
language plpgsql as $$
declare mid uuid;
begin
  mid := coalesce(new.mailbox_id, old.mailbox_id);
  perform pg_notify(
    'mailbox_' || replace(mid::text, '-', ''),
    json_build_object('table', tg_table_name, 'op', tg_op, 'id', coalesce(new.id, old.id))::text);
  return null;
end $$;

create trigger routing_decision_notify after insert or update on routing_decision
  for each row execute function notify_mailbox();
create trigger action_item_notify after insert or update on action_item
  for each row execute function notify_mailbox();
create trigger draft_notify after insert or update on draft
  for each row execute function notify_mailbox();

/* --- Sender purity, used by prefilter rules R4 and R5 -------------------- */

create or replace function sender_purity(p_mailbox uuid, p_scope text, p_key citext)
returns table (folder_id uuid, n int, purity numeric)
language sql stable
set search_path = public
as $$
  with s as (
    select fss.folder_id, fss.n
      from folder_sender_stat fss
      join mail_folder f on f.id = fss.folder_id and f.is_routing_target
     where fss.mailbox_id = p_mailbox and fss.scope = p_scope and fss.key = p_key
  ), t as (select sum(n)::numeric total from s)
  select s.folder_id, s.n, (s.n / nullif(t.total, 0))::numeric
    from s, t order by s.n desc
$$;

/* --- Usage accounting ---------------------------------------------------
   Atomic increment used by the LLM budget check, the hourly move and draft
   caps, and the Graph sliding window (manifest 7.2, 8.7, 9.5).              */

create or replace function bump_usage_counter(p_mailbox uuid, p_metric text, p_delta bigint)
returns bigint
language plpgsql
set search_path = public
as $$
declare v bigint;
begin
  insert into usage_counter (mailbox_id, day, metric, value)
  values (p_mailbox, current_date, p_metric, p_delta)
  on conflict (mailbox_id, day, metric)
    do update set value = usage_counter.value + excluded.value
  returning value into v;
  return v;
end $$;

create or replace function bump_usage_window(
  p_mailbox uuid, p_metric text, p_delta bigint, p_window_seconds int)
returns bigint
language plpgsql
set search_path = public
as $$
declare v bigint; w timestamptz;
begin
  w := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  insert into usage_window (mailbox_id, metric, window_start, value)
  values (p_mailbox, p_metric, w, p_delta)
  on conflict (mailbox_id, metric, window_start)
    do update set value = usage_window.value + excluded.value
  returning value into v;
  return v;
end $$;

/* --- Consistency check helpers (manifest task 5.6) ---------------------- */

create or replace function consistency_report()
returns table (finding text, mailbox_id uuid, entity_id text)
language sql stable
set search_path = public
as $$
  select 'orphaned_folder_id', m.mailbox_id, m.id::text
    from message m
   where m.folder_id is not null
     and not exists (select 1 from mail_folder f where f.id = m.folder_id)
  union all
  select 'decision_without_message', d.mailbox_id, d.id::text
    from routing_decision d
   where not exists (
     select 1 from message m where m.mailbox_id = d.mailbox_id and m.id = d.message_id)
  union all
  select 'draft_without_graph_counterpart', dr.mailbox_id, dr.id::text
    from draft dr
   where dr.status = 'written_to_outlook' and dr.graph_draft_id is null
$$;
