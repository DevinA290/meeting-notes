-- Committee workspace, part 2: checklists, follow-ups, department people,
-- shared summaries and the activity log.
-- Schema only. No names, addresses or meeting content belong in this file.

-- ---------------------------------------------------------------------------
-- Activity log: one general table for every feature.
-- Rows are written only by triggers and local scripts, never by the page.
-- ---------------------------------------------------------------------------
create table public.activity_log (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  department_id uuid references public.departments(id) on delete set null,
  actor_user_id uuid,
  actor_member_id uuid references public.members(id) on delete set null,
  actor_name text not null,                  -- the name as it was at the time
  action text not null,                      -- added, changed, removed, person_added, person_removed, shared, unshared
  entity_type text not null,                 -- table name
  entity_id uuid not null,
  entity_label text not null default '',
  field text not null default '',
  old_value jsonb,
  new_value jsonb,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default now()
);
create index activity_log_event_idx on public.activity_log(event_id, created_at desc);
create index activity_log_department_idx on public.activity_log(department_id) where department_id is not null;
create index activity_log_actor_idx on public.activity_log(actor_member_id);
create index activity_log_entity_idx on public.activity_log(entity_type, entity_id);

create function private.actor_name(p_event_id uuid) returns text
language sql stable security definer set search_path = ''
as $$
  select coalesce((select m.display_name from public.members m where m.id = private.my_member_id(p_event_id)), 'Owner');
$$;

create function private.write_log(p_event_id uuid, p_department_id uuid, p_action text, p_type text, p_id uuid,
  p_label text, p_field text default '', p_old jsonb default null, p_new jsonb default null) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  -- Local scripts have no signed-in person, and an event being deleted takes its log with it.
  if (select auth.uid()) is null or not exists (select 1 from public.events where id = p_event_id) then return; end if;
  insert into public.activity_log (event_id, department_id, actor_user_id, actor_member_id, actor_name, action,
    entity_type, entity_id, entity_label, field, old_value, new_value)
  values (p_event_id, (select d.id from public.departments d where d.id = p_department_id), auth.uid(),
    private.my_member_id(p_event_id), private.actor_name(p_event_id), p_action,
    p_type, p_id, left(coalesce(p_label, ''), 300), p_field, p_old, p_new);
end $$;
revoke all on function private.write_log(uuid, uuid, text, text, uuid, text, text, jsonb, jsonb) from public, anon, authenticated;
revoke all on function private.actor_name(uuid) from public, anon;
grant execute on function private.actor_name(uuid) to authenticated, service_role;

-- Arguments: the column that names the row, then the columns to watch.
create function private.log_row() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  o jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  n jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  r jsonb := coalesce(n, o);
  dept uuid := case when tg_table_name = 'departments' then r ->> 'id' else r ->> 'department_id' end;
  c text;
begin
  if tg_op = 'UPDATE' then
    foreach c in array tg_argv[1:] loop
      if n -> c is distinct from o -> c then
        perform private.write_log((r ->> 'event_id')::uuid, dept, 'changed', tg_table_name, (r ->> 'id')::uuid, r ->> tg_argv[0], c, o -> c, n -> c);
      end if;
    end loop;
  else
    perform private.write_log((r ->> 'event_id')::uuid, dept, case tg_op when 'INSERT' then 'added' else 'removed' end,
      tg_table_name, (r ->> 'id')::uuid, r ->> tg_argv[0]);
  end if;
  return null;
end $$;

-- ---------------------------------------------------------------------------
-- Checklists: the committee list and one list per role, in one table.
-- "done" stays for the meeting screen and always agrees with "status".
-- ---------------------------------------------------------------------------
alter table public.checklist_entries
  add column list_key text not null default 'committee' check (list_key in ('committee', 'coordinator', 'program', 'rooming')),
  add column status text not null default 'not_started' check (status in ('not_started', 'in_progress', 'done', 'not_applicable')),
  add column due_date date,
  add column note text not null default '',
  add column status_by uuid references public.members(id) on delete set null,
  add column status_by_name text not null default '',
  add column status_at timestamptz,
  add constraint checklist_entries_text_check check (btrim(text) <> ''),
  add constraint checklist_entries_id_event_key unique (id, event_id);
alter table public.checklist_entries disable trigger user;
update public.checklist_entries set status = 'done' where done;
alter table public.checklist_entries enable trigger user;
alter table public.checklist_entries add constraint checklist_entries_done_check check (done = (status = 'done'));
drop index public.checklist_entries_event_idx;
create index checklist_entries_event_idx on public.checklist_entries(event_id, list_key, position);
create index checklist_entries_status_by_idx on public.checklist_entries(status_by);

create table public.checklist_owners (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null,
  checklist_entry_id uuid not null,
  member_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (checklist_entry_id, event_id) references public.checklist_entries(id, event_id) on delete cascade,
  foreign key (member_id, event_id) references public.members(id, event_id) on delete cascade,
  unique (checklist_entry_id, member_id)
);
create index checklist_owners_event_idx on public.checklist_owners(event_id);
create index checklist_owners_member_idx on public.checklist_owners(member_id);

-- ---------------------------------------------------------------------------
-- Follow-ups: action_items, now also without a meeting.
-- source: notes      filled from "@Name:" lines when a summary is built
--         organized  added by /organize-meeting
--         manual     added by a person or a local script
-- ---------------------------------------------------------------------------
alter table public.action_items
  add column event_id uuid references public.events(id) on delete cascade,
  add column source text not null default 'notes' check (source in ('notes', 'organized', 'manual')),
  add column meeting_label text not null default '',   -- members cannot read meetings, so the title is copied here
  add column done_by uuid references public.members(id) on delete set null,
  add column done_by_name text not null default '',
  add column done_at timestamptz;
alter table public.action_items disable trigger user;
update public.action_items a set event_id = m.event_id, meeting_label = m.title || ', ' || to_char(m.meeting_date, 'FMMonth FMDD, YYYY')
  from public.meetings m where m.id = a.meeting_id;
alter table public.action_items enable trigger user;
alter table public.action_items
  alter column event_id set not null, alter column meeting_id drop not null,
  add constraint action_items_text_check check (btrim(text) <> '' or source = 'notes'),
  add constraint action_items_id_event_key unique (id, event_id),
  drop constraint action_items_meeting_id_agenda_item_id_owner_text_key;
create unique index action_items_from_notes_key on public.action_items(meeting_id, agenda_item_id, owner, text)
  nulls not distinct where source = 'notes';
create index action_items_event_idx on public.action_items(event_id, done);
create index action_items_done_by_idx on public.action_items(done_by);

create table public.action_item_owners (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null,
  action_item_id uuid not null,
  member_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (action_item_id, event_id) references public.action_items(id, event_id) on delete cascade,
  foreign key (member_id, event_id) references public.members(id, event_id) on delete cascade,
  unique (action_item_id, member_id)
);
create index action_item_owners_event_idx on public.action_item_owners(event_id);
create index action_item_owners_member_idx on public.action_item_owners(member_id);

-- ---------------------------------------------------------------------------
-- People in each department
-- ---------------------------------------------------------------------------
create table public.department_people (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null,
  department_id uuid not null,
  name text not null check (btrim(name) <> ''),
  position_key text not null default 'crew' check (position_key in
    ('overseer', 'assistant_1', 'assistant_2', 'assistant_3', 'keyman', 'crew', 'backup', 'office', 'former')),
  duty text not null default '',             -- for example the part of the work he looks after
  sort_order integer not null default 0,
  contact_status text not null default 'not_contacted' check (contact_status in ('not_contacted', 'contacted', 'accepted', 'declined')),
  status_by uuid references public.members(id) on delete set null,
  status_by_name text not null default '',
  status_at timestamptz,
  note text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (department_id, event_id) references public.departments(id, event_id) on delete cascade
);
create index department_people_department_idx on public.department_people(department_id, sort_order);
create index department_people_event_idx on public.department_people(event_id);
create index department_people_status_by_idx on public.department_people(status_by);

-- Carry the free-text roster over. roster_entries is kept as it was, for the owner only.
insert into public.departments (event_id, position, name, group_key, note)
select event_id, position, role_name,
  case when lower(oversight_group) in ('coordinator', 'program', 'rooming') then lower(oversight_group) else 'other' end,
  case when status = 'Not needed' then 'Not needed' else '' end
from public.roster_entries;
insert into public.department_people (event_id, department_id, name, position_key, sort_order, contact_status)
select r.event_id, d.id, btrim(p.name),
  case when p.n = 0 then 'overseer' when p.n <= 3 then 'assistant_' || p.n else 'crew' end, p.n,
  case r.status when 'Accepted' then 'accepted' when 'Invited' then 'contacted' else 'not_contacted' end
from public.roster_entries r
join public.departments d on d.event_id = r.event_id and d.name = r.role_name
cross join lateral (
  select r.overseer as name, 0 as n
  union all select x.name, x.n::integer from regexp_split_to_table(r.assistant, ',') with ordinality x(name, n)
) p
where btrim(p.name) <> '';

-- ---------------------------------------------------------------------------
-- Final summaries. Members see one only after it is shared.
-- ---------------------------------------------------------------------------
create table public.meeting_summaries (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  meeting_id uuid not null unique references public.meetings(id) on delete cascade,
  title text not null default '',
  meeting_date date,
  body text not null default '',
  shared_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index meeting_summaries_event_idx on public.meeting_summaries(event_id, meeting_date desc);

-- ---------------------------------------------------------------------------
-- Before a row is saved: record who and when. The page cannot choose these.
-- ---------------------------------------------------------------------------
create function private.stamp_checklist() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if new.done and new.status = 'not_started' then new.status := 'done'; end if;
  elsif new.status is not distinct from old.status and new.done is distinct from old.done then
    new.status := case when new.done then 'done' else 'not_started' end;
  end if;
  new.done := new.status = 'done';
  if (select auth.uid()) is null then return new; end if;
  if tg_op = 'UPDATE' then new.event_id := old.event_id; end if;
  if (tg_op = 'INSERT' and new.status <> 'not_started') or (tg_op = 'UPDATE' and new.status <> old.status) then
    new.status_by := private.my_member_id(new.event_id); new.status_by_name := private.actor_name(new.event_id); new.status_at := now();
  elsif tg_op = 'INSERT' then new.status_by := null; new.status_by_name := ''; new.status_at := null;
  else new.status_by := old.status_by; new.status_by_name := old.status_by_name; new.status_at := old.status_at;
  end if;
  return new;
end $$;
create trigger stamp before insert or update on public.checklist_entries
  for each row execute function private.stamp_checklist();

create function private.stamp_action_item() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if new.meeting_id is not null and (tg_op = 'INSERT' or new.meeting_id is distinct from old.meeting_id) then
    select m.event_id, m.title || ', ' || to_char(m.meeting_date, 'FMMonth FMDD, YYYY') into new.event_id, new.meeting_label
    from public.meetings m where m.id = new.meeting_id;
  end if;
  if (select auth.uid()) is null then return new; end if;
  if tg_op = 'UPDATE' then
    new.event_id := old.event_id;
    -- Where a follow-up came from is not for members to change.
    if not private.is_owner() then
      new.source := old.source; new.meeting_id := old.meeting_id; new.agenda_item_id := old.agenda_item_id; new.meeting_label := old.meeting_label;
    end if;
  end if;
  if new.done and (tg_op = 'INSERT' or not old.done) then
    new.done_by := private.my_member_id(new.event_id); new.done_by_name := private.actor_name(new.event_id); new.done_at := now();
  elsif not new.done then new.done_by := null; new.done_by_name := ''; new.done_at := null;
  else new.done_by := old.done_by; new.done_by_name := old.done_by_name; new.done_at := old.done_at;
  end if;
  return new;
end $$;
create trigger stamp before insert or update on public.action_items
  for each row execute function private.stamp_action_item();

create function private.stamp_person() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if (select auth.uid()) is null then return new; end if;
  if tg_op = 'UPDATE' then new.event_id := old.event_id; end if;
  if (tg_op = 'INSERT' and new.contact_status <> 'not_contacted') or (tg_op = 'UPDATE' and new.contact_status <> old.contact_status) then
    new.status_by := private.my_member_id(new.event_id); new.status_by_name := private.actor_name(new.event_id); new.status_at := now();
  elsif tg_op = 'INSERT' then new.status_by := null; new.status_by_name := ''; new.status_at := null;
  else new.status_by := old.status_by; new.status_by_name := old.status_by_name; new.status_at := old.status_at;
  end if;
  return new;
end $$;
create trigger stamp before insert or update on public.department_people
  for each row execute function private.stamp_person();

-- A summary carries its meeting's title and date, because members cannot read the meeting.
create function private.stamp_summary() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  select m.event_id, m.title, m.meeting_date into new.event_id, new.title, new.meeting_date
  from public.meetings m where m.id = new.meeting_id;
  return new;
end $$;
create trigger stamp before insert or update on public.meeting_summaries
  for each row execute function private.stamp_summary();

create function private.relabel_meeting() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  update public.action_items set meeting_label = new.title || ', ' || to_char(new.meeting_date, 'FMMonth FMDD, YYYY') where meeting_id = new.id;
  update public.meeting_summaries set title = new.title where meeting_id = new.id;
  return null;
end $$;
create trigger relabel after update of title, meeting_date on public.meetings
  for each row when (new.title is distinct from old.title or new.meeting_date is distinct from old.meeting_date)
  execute function private.relabel_meeting();

-- ---------------------------------------------------------------------------
-- After a row is saved: write the activity log
-- ---------------------------------------------------------------------------
create trigger log_row after insert or update or delete on public.checklist_entries
  for each row execute function private.log_row('text', 'status', 'text', 'ref', 'section', 'due_date', 'note');
create trigger log_row after insert or update or delete on public.action_items
  for each row execute function private.log_row('text', 'done', 'text', 'owner');
create trigger log_row after insert or update or delete on public.departments
  for each row execute function private.log_row('name', 'name', 'group_key', 'note');
create trigger log_row after insert or update or delete on public.department_people
  for each row execute function private.log_row('name', 'contact_status', 'position_key', 'department_id', 'name', 'duty', 'note');

create function private.log_owner() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  r jsonb := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
  who jsonb; label text; born timestamptz;
  parent text := case tg_table_name when 'checklist_owners' then 'checklist_entries' else 'action_items' end;
  pid uuid := coalesce(r ->> 'checklist_entry_id', r ->> 'action_item_id');
begin
  select to_jsonb(m.display_name) into who from public.members m where m.id = (r ->> 'member_id')::uuid;
  execute format('select text, created_at from public.%I where id = $1', parent) into label, born using pid;
  -- Nothing to add when the item is being deleted, or was created in this same step.
  if label is null or (tg_op = 'INSERT' and born = now()) then return null; end if;
  perform private.write_log((r ->> 'event_id')::uuid, null, case tg_op when 'INSERT' then 'person_added' else 'person_removed' end, parent, pid, label,
    'owner', case when tg_op = 'DELETE' then who end, case when tg_op = 'INSERT' then who end);
  return null;
end $$;
create trigger log_owner after insert or delete on public.checklist_owners for each row execute function private.log_owner();
create trigger log_owner after insert or delete on public.action_item_owners for each row execute function private.log_owner();

create function private.log_summary() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare was timestamptz := case when tg_op = 'UPDATE' then old.shared_at end;
begin
  if (new.shared_at is null) <> (was is null) then
    perform private.write_log(new.event_id, null, case when new.shared_at is null then 'unshared' else 'shared' end, 'meeting_summaries', new.id, new.title);
  end if;
  return null;
end $$;
create trigger log_summary after insert or update on public.meeting_summaries for each row execute function private.log_summary();

-- ---------------------------------------------------------------------------
-- Turn the name in "@Name:" into members: a full name, or a first name only
-- one member has. "A and B" gives both. Unknown names stay as plain text.
-- ---------------------------------------------------------------------------
create function private.match_members(p_event_id uuid, p_owner text) returns setof uuid
language sql stable security definer set search_path = ''
as $$
  with parts as (select distinct lower(btrim(x)) as part from regexp_split_to_table(p_owner, '\s*(,|&|/|\mand\M)\s*', 'i') x where btrim(x) <> ''),
  hits as (
    select p.part, m.id, lower(m.display_name) = p.part as exact, count(*) over (partition by p.part) as n
    from parts p join public.members m on m.event_id = p_event_id
      and (lower(m.display_name) = p.part or lower(split_part(m.display_name, ' ', 1)) = p.part))
  select distinct id from hits where exact or n = 1;
$$;
revoke all on function private.match_members(uuid, text) from public, anon;
grant execute on function private.match_members(uuid, text) to authenticated, service_role;

-- As before, but it only ever removes rows that came from the notes.
create or replace function public.sync_action_items(p_meeting_id uuid, p_items jsonb) returns integer
language plpgsql security invoker set search_path = ''
as $$
declare n integer; v_event uuid;
begin
  select event_id into v_event from public.meetings where id = p_meeting_id;
  delete from public.action_items a
  where a.meeting_id = p_meeting_id and a.source = 'notes' and not a.done
    and not exists (
      select 1 from jsonb_to_recordset(p_items) as x(agenda_item_id uuid, owner text, text text)
      where x.agenda_item_id = a.agenda_item_id and x.owner = a.owner and x.text = a.text);

  with added as (
    insert into public.action_items (event_id, meeting_id, agenda_item_id, owner, text, source)
    select distinct v_event, p_meeting_id, i.id, x.owner, x.text, 'notes'
    from jsonb_to_recordset(p_items) as x(agenda_item_id uuid, owner text, text text)
    join public.agenda_items i on i.id = x.agenda_item_id and i.meeting_id = p_meeting_id
    on conflict do nothing
    returning id, owner)
  insert into public.action_item_owners (event_id, action_item_id, member_id)
  select v_event, added.id, m from added cross join lateral private.match_members(v_event, added.owner) m;

  select count(*) into n from public.action_items where meeting_id = p_meeting_id;
  return n;
end $$;

-- Move a backup into the place of someone who declined, in one step.
create function public.fill_position(p_declined_id uuid, p_backup_id uuid) returns void
language plpgsql security invoker set search_path = ''
as $$
declare d public.department_people; b public.department_people;
begin
  perform 1 from public.department_people where id in (p_declined_id, p_backup_id) order by id for update;
  select * into d from public.department_people where id = p_declined_id;
  select * into b from public.department_people where id = p_backup_id;
  if d.id is null or b.id is null or d.department_id <> b.department_id or d.contact_status <> 'declined'
    or d.position_key in ('former', 'backup') or b.position_key <> 'backup' or b.contact_status = 'declined' then
    raise exception 'That position was already changed' using errcode = 'P0001';
  end if;
  update public.department_people set position_key = d.position_key, sort_order = d.sort_order,
    duty = case when d.duty <> '' then d.duty else duty end where id = b.id;
  update public.department_people set position_key = 'former' where id = d.id;
end $$;
revoke all on function public.fill_position(uuid, uuid) from public, anon;
grant execute on function public.fill_position(uuid, uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['checklist_owners', 'action_item_owners', 'department_people', 'meeting_summaries', 'activity_log'] loop
    execute format('create trigger set_updated_at before update on public.%I
      for each row execute function private.set_updated_at()', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
  foreach t in array array['checklist_owners', 'action_item_owners', 'department_people', 'meeting_summaries'] loop
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('create policy owner_only on public.%I for all to authenticated
      using ((select private.is_owner())) with check ((select private.is_owner()))', t);
  end loop;
  -- Members of the committee: read, add and edit. Deleting stays with the owner.
  foreach t in array array['checklist_entries', 'action_items'] loop
    execute format('create policy committee_read on public.%I for select to authenticated using (event_id in (select private.committee_events()))', t);
    execute format('create policy committee_edit on public.%I for update to authenticated
      using (event_id in (select private.committee_events())) with check (event_id in (select private.committee_events()))', t);
  end loop;
  -- Who an item belongs to can be added and taken off by any committee member.
  foreach t in array array['checklist_owners', 'action_item_owners'] loop
    execute format('create policy committee_all on public.%I for all to authenticated
      using (event_id in (select private.committee_events())) with check (event_id in (select private.committee_events()))', t);
  end loop;
end $$;
create policy committee_add on public.checklist_entries for insert to authenticated
  with check (event_id in (select private.committee_events()));
create policy committee_add on public.action_items for insert to authenticated
  with check (event_id in (select private.committee_events()) and source = 'manual' and meeting_id is null and agenda_item_id is null);

create policy department_read on public.department_people for select to authenticated
  using (department_id in (select private.my_departments()));
create policy department_add on public.department_people for insert to authenticated
  with check (department_id in (select private.my_departments()));
create policy department_edit on public.department_people for update to authenticated
  using (department_id in (select private.my_departments())) with check (department_id in (select private.my_departments()));

create policy committee_read_shared on public.meeting_summaries for select to authenticated
  using (shared_at is not null and event_id in (select private.committee_events()));

grant select on public.activity_log to authenticated;
create policy committee_read on public.activity_log for select to authenticated
  using (event_id in (select private.committee_events()) or department_id in (select private.my_departments()));
