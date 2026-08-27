-- 0011_tenant_delete.sql
--
-- message and message_embedding are hash-partitioned on mailbox_id and
-- therefore carry no foreign key to mailbox (migration 0004). That means
-- `delete from mailbox` does not reach them, which silently breaks the
-- disconnect-and-erase guarantee in architecture spec section 14: the mailbox
-- row disappears while a full copy of the mail bodies remains.
--
-- A before-delete trigger closes the gap, so the guarantee holds however the
-- delete arrives: from the UI, from the worker's disconnect task, or from a
-- console.

create or replace function erase_partitioned_tenant_data() returns trigger
language plpgsql
set search_path = public
as $$
begin
  delete from message_embedding where mailbox_id = old.id;
  delete from message where mailbox_id = old.id;
  return old;
end $$;

create trigger mailbox_erase_partitioned
  before delete on mailbox
  for each row execute function erase_partitioned_tenant_data();
