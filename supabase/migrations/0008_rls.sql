-- 0008_rls.sql
-- Manifest section 5.9. The single tenancy predicate.
--
-- app_worker bypasses RLS entirely (0001). app_web never does. A table without
-- an explicit policy is unreadable by the web app, which is the correct default.
--
-- Deviation from the manifest's "repeat verbatim" instruction, deliberate:
-- select policies are applied to every tenant table as specified, but update
-- policies are applied only to the tables a Server Action actually writes
-- (manifest 12.2). Granting the web role update on audit_log or graph_call_log
-- would let a tenant rewrite their own audit history, which contradicts
-- manifest 5.8. Insert and delete policies exist only for glossary_term,
-- context_note, feedback_event, and mailbox, exactly as specified.

create or replace function current_app_user() returns text
language sql stable
set search_path = public
as $$ select nullif(current_setting('app.user_id', true), '') $$;

create or replace function owns_mailbox(m uuid) returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1 from mailbox
    where id = m and user_id = current_app_user()
  )
$$;

/* --- mailbox keys on user_id directly ---------------------------------- */

alter table mailbox enable row level security;
alter table mailbox force row level security;
create policy mailbox_select on mailbox for select using (user_id = current_app_user());
create policy mailbox_update on mailbox for update
  using (user_id = current_app_user()) with check (user_id = current_app_user());
create policy mailbox_delete on mailbox for delete using (user_id = current_app_user());
-- No insert policy: the mailbox row is created by the worker at connect time.

/* --- Read plus targeted update ----------------------------------------- */

alter table mail_folder enable row level security;
alter table mail_folder force row level security;
create policy mail_folder_select on mail_folder for select using (owns_mailbox(mailbox_id));
create policy mail_folder_update on mail_folder for update
  using (owns_mailbox(mailbox_id)) with check (owns_mailbox(mailbox_id));
-- No insert or delete policy: only the worker creates and removes folders.

alter table outlook_category enable row level security;
alter table outlook_category force row level security;
create policy outlook_category_select on outlook_category for select using (owns_mailbox(mailbox_id));
create policy outlook_category_update on outlook_category for update
  using (owns_mailbox(mailbox_id)) with check (owns_mailbox(mailbox_id));

alter table action_item enable row level security;
alter table action_item force row level security;
create policy action_item_select on action_item for select using (owns_mailbox(mailbox_id));
create policy action_item_update on action_item for update
  using (owns_mailbox(mailbox_id)) with check (owns_mailbox(mailbox_id));

alter table draft enable row level security;
alter table draft force row level security;
create policy draft_select on draft for select using (owns_mailbox(mailbox_id));
create policy draft_update on draft for update
  using (owns_mailbox(mailbox_id)) with check (owns_mailbox(mailbox_id));

alter table style_profile enable row level security;
alter table style_profile force row level security;
create policy style_profile_select on style_profile for select using (owns_mailbox(mailbox_id));
create policy style_profile_update on style_profile for update
  using (owns_mailbox(mailbox_id)) with check (owns_mailbox(mailbox_id));

/* --- Read only ---------------------------------------------------------- */

alter table message enable row level security;
alter table message force row level security;
create policy message_select on message for select using (owns_mailbox(mailbox_id));

alter table message_embedding enable row level security;
alter table message_embedding force row level security;
create policy message_embedding_select on message_embedding for select using (owns_mailbox(mailbox_id));

alter table routing_decision enable row level security;
alter table routing_decision force row level security;
create policy routing_decision_select on routing_decision for select using (owns_mailbox(mailbox_id));

alter table folder_sender_stat enable row level security;
alter table folder_sender_stat force row level security;
create policy folder_sender_stat_select on folder_sender_stat for select using (owns_mailbox(mailbox_id));

alter table sync_state enable row level security;
alter table sync_state force row level security;
create policy sync_state_select on sync_state for select using (owns_mailbox(mailbox_id));

alter table graph_subscription enable row level security;
alter table graph_subscription force row level security;
create policy graph_subscription_select on graph_subscription for select using (owns_mailbox(mailbox_id));

alter table usage_counter enable row level security;
alter table usage_counter force row level security;
create policy usage_counter_select on usage_counter for select using (owns_mailbox(mailbox_id));

alter table audit_log enable row level security;
alter table audit_log force row level security;
create policy audit_log_select on audit_log for select using (owns_mailbox(mailbox_id));

/* --- Read, insert, and delete ------------------------------------------- */

alter table glossary_term enable row level security;
alter table glossary_term force row level security;
create policy glossary_term_select on glossary_term for select using (owns_mailbox(mailbox_id));
create policy glossary_term_insert on glossary_term for insert with check (owns_mailbox(mailbox_id));
create policy glossary_term_update on glossary_term for update
  using (owns_mailbox(mailbox_id)) with check (owns_mailbox(mailbox_id));
create policy glossary_term_delete on glossary_term for delete using (owns_mailbox(mailbox_id));

alter table context_note enable row level security;
alter table context_note force row level security;
create policy context_note_select on context_note for select using (owns_mailbox(mailbox_id));
create policy context_note_insert on context_note for insert with check (owns_mailbox(mailbox_id));
create policy context_note_update on context_note for update
  using (owns_mailbox(mailbox_id)) with check (owns_mailbox(mailbox_id));
create policy context_note_delete on context_note for delete using (owns_mailbox(mailbox_id));

alter table feedback_event enable row level security;
alter table feedback_event force row level security;
create policy feedback_event_select on feedback_event for select using (owns_mailbox(mailbox_id));
create policy feedback_event_insert on feedback_event for insert with check (owns_mailbox(mailbox_id));
create policy feedback_event_delete on feedback_event for delete using (owns_mailbox(mailbox_id));

/* --- Tables app_web may never touch at all: no policies whatsoever ------ */

alter table graph_call_log enable row level security;
alter table llm_call_log  enable row level security;
alter table usage_window  enable row level security;
revoke all on graph_call_log, llm_call_log, usage_window from app_web;
