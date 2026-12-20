-- Meeting Notes: initial schema.
-- Schema only. No meeting content, names or email addresses belong in this file.

create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Who may use the site. The address is a row (added by the local setup
-- script), so it never appears in the public repository.
-- ---------------------------------------------------------------------------
create table private.allowed_emails (
  email text primary key check (email = lower(email)),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table private.allowed_emails enable row level security;
revoke all on private.allowed_emails from public, anon, authenticated;
grant select, insert, update, delete on private.allowed_emails to service_role;

create function private.is_owner() returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from private.allowed_emails a
    where a.email = lower(coalesce((select auth.jwt()) ->> 'email', ''))
  );
$$;
revoke all on function private.is_owner() from public, anon;
grant execute on function private.is_owner() to authenticated, service_role;

create function private.set_updated_at() returns trigger
language plpgsql set search_path = ''
as $$
begin
  new.updated_at := clock_timestamp();
  return new;
end $$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table public.events (
  id uuid primary key default gen_random_uuid(),
  name text not null check (btrim(name) <> ''),
  short_name text not null default '',       -- used in the printed minutes
  year smallint,
  notes text not null default '',
  checklist_title text not null default 'Checklist',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.meetings (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete restrict,
  title text not null check (btrim(title) <> ''),
  meeting_date date not null,
  start_time time,
  location text not null default '',
  source_note text not null default '',      -- e.g. which document the points follow
  present text not null default '',
  absent text not null default '',
  started text not null default '',
  ended text not null default '',
  note_taker text not null default '',
  status text not null default 'upcoming'
    check (status in ('upcoming', 'in_progress', 'done')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index meetings_event_id_idx on public.meetings(event_id);
create index meetings_date_idx on public.meetings(meeting_date desc);

create table public.agenda_items (
  id uuid primary key default gen_random_uuid(),
  meeting_id uuid not null references public.meetings(id) on delete cascade,
  position integer not null,
  letter text not null,
  title text not null,
  refs text not null default '',
  flag text not null default '',
  -- [[group title, [[reference, text], ...]], ...]
  talking_points jsonb not null default '[]' check (jsonb_typeof(talking_points) = 'array'),
  -- [[field key, label], ...]
  field_defs jsonb not null default '[]' check (jsonb_typeof(field_defs) = 'array'),
  kind text not null default 'normal' check (kind in ('normal', 'roster', 'checklist')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint agenda_items_position_key unique (meeting_id, position) deferrable initially immediate
);

create table public.item_notes (
  id uuid primary key default gen_random_uuid(),
  agenda_item_id uuid not null unique references public.agenda_items(id) on delete cascade,
  raw_text text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Safety copies of notes: earlier text, and the losing side when two devices
-- edited the same box.
create table public.item_note_versions (
  id uuid primary key default gen_random_uuid(),
  agenda_item_id uuid not null references public.agenda_items(id) on delete cascade,
  raw_text text not null,
  reason text not null default 'edit' check (reason in ('edit', 'conflict')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index item_note_versions_item_idx on public.item_note_versions(agenda_item_id, created_at desc);

create table public.item_field_values (
  id uuid primary key default gen_random_uuid(),
  agenda_item_id uuid not null references public.agenda_items(id) on delete cascade,
  field_key text not null,
  value text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (agenda_item_id, field_key)         -- also serves as the foreign key index
);

create table public.roster_entries (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  position integer not null,
  role_name text not null,
  oversight_group text not null default '',
  overseer text not null default '',
  assistant text not null default '',
  status text not null default ''
    check (status in ('', 'Recommended', 'Selected', 'Invited', 'Accepted', 'Not needed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (event_id, role_name)
);
create index roster_entries_event_idx on public.roster_entries(event_id, position);

create table public.checklist_entries (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  position integer not null,
  section text not null default '',
  text text not null,
  ref text not null default '',
  done boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index checklist_entries_event_idx on public.checklist_entries(event_id, position);

create table public.action_items (
  id uuid primary key default gen_random_uuid(),
  meeting_id uuid not null references public.meetings(id) on delete cascade,
  agenda_item_id uuid references public.agenda_items(id) on delete cascade,
  owner text not null default 'Unassigned',
  text text not null,
  done boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique nulls not distinct (meeting_id, agenda_item_id, owner, text)
);
create index action_items_agenda_item_idx on public.action_items(agenda_item_id);
create index action_items_open_idx on public.action_items(meeting_id) where not done;

-- ---------------------------------------------------------------------------
-- Keep an earlier copy of notes at most once a minute, or whenever a change
-- removes a chunk of text (for example, select-all and delete).
-- ---------------------------------------------------------------------------
create function private.keep_note_version() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if btrim(old.raw_text) <> '' and new.raw_text is distinct from old.raw_text and (
       length(new.raw_text) < length(old.raw_text) - 20
       or not exists (
         select 1 from public.item_note_versions v
         where v.agenda_item_id = old.agenda_item_id
           and v.created_at > now() - interval '1 minute')
     ) then
    insert into public.item_note_versions (agenda_item_id, raw_text)
    values (old.agenda_item_id, old.raw_text);
  end if;
  return new;
end $$;
create trigger keep_note_version before update on public.item_notes
  for each row execute function private.keep_note_version();

-- ---------------------------------------------------------------------------
-- Replace a meeting's action items with the ones now in the notes.
-- A line that is unchanged keeps its row, so its "done" tick survives.
-- Runs as the caller, so row level security still applies.
-- p_items: [{"agenda_item_id": uuid, "owner": text, "text": text}, ...]
-- ---------------------------------------------------------------------------
create function public.sync_action_items(p_meeting_id uuid, p_items jsonb) returns integer
language plpgsql security invoker set search_path = ''
as $$
declare n integer;
begin
  delete from public.action_items a
  where a.meeting_id = p_meeting_id and not a.done
    and not exists (
      select 1 from jsonb_to_recordset(p_items) as x(agenda_item_id uuid, owner text, text text)
      where x.agenda_item_id = a.agenda_item_id and x.owner = a.owner and x.text = a.text);

  insert into public.action_items (meeting_id, agenda_item_id, owner, text)
  select distinct p_meeting_id, i.id, x.owner, x.text
  from jsonb_to_recordset(p_items) as x(agenda_item_id uuid, owner text, text text)
  join public.agenda_items i on i.id = x.agenda_item_id and i.meeting_id = p_meeting_id
  on conflict do nothing;

  select count(*) into n from public.action_items where meeting_id = p_meeting_id;
  return n;
end $$;
revoke all on function public.sync_action_items(uuid, jsonb) from public, anon;
grant execute on function public.sync_action_items(uuid, jsonb) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Same rules on every table: updated_at trigger, row level security, and
-- access for the owner only. Anonymous callers have no privileges at all.
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array[
    'events', 'meetings', 'agenda_items', 'item_notes', 'item_note_versions',
    'item_field_values', 'roster_entries', 'checklist_entries', 'action_items']
  loop
    execute format('create trigger set_updated_at before update on public.%I
      for each row execute function private.set_updated_at()', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated, service_role', t);
    execute format('create policy owner_only on public.%I for all to authenticated
      using ((select private.is_owner())) with check ((select private.is_owner()))', t);
  end loop;
end $$;
create trigger set_updated_at before update on private.allowed_emails
  for each row execute function private.set_updated_at();
