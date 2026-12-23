-- Committee workspace, part 1: who is on an event and what each person may reach.
-- Schema only. No names, addresses or meeting content belong in this file.
--
-- Three kinds of access:
--   owner       listed in private.allowed_emails: everything, including meetings and raw notes
--   committee   a member of an event: the committee pages of that event only
--   department  a member limited to the departments linked in member_departments

alter table public.events add column start_date date, add column end_date date,
  add constraint events_dates_check check (end_date is null or (start_date is not null and end_date >= start_date));

create table public.members (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  position integer not null default 0,
  display_name text not null check (btrim(display_name) <> ''),
  role_title text not null default '',
  group_key text not null default 'other' check (group_key in ('coordinator', 'program', 'rooming', 'other')),
  access text not null default 'committee' check (access in ('owner', 'committee', 'department')),
  confirmed_at timestamptz,                  -- when the person said "Yes, that's me"
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, event_id)
);
create index members_event_idx on public.members(event_id, position);

-- Sign-in addresses are kept apart from members so that only the owner can read them.
create table public.member_logins (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null,
  member_id uuid not null unique,
  email text not null check (email = lower(btrim(email)) and email like '%_@_%'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (member_id, event_id) references public.members(id, event_id) on delete cascade,
  unique (event_id, email)
);
create index member_logins_email_idx on public.member_logins(email);

create table public.departments (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  position integer not null default 0,
  name text not null check (btrim(name) <> ''),
  group_key text not null default 'other' check (group_key in ('coordinator', 'program', 'rooming', 'other')),
  note text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, event_id),
  unique (event_id, name)
);

create table public.member_departments (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null,
  member_id uuid not null,
  department_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (member_id, event_id) references public.members(id, event_id) on delete cascade,
  foreign key (department_id, event_id) references public.departments(id, event_id) on delete cascade,
  unique (member_id, department_id)
);
create index member_departments_department_idx on public.member_departments(department_id);

-- ---------------------------------------------------------------------------
-- Who is calling. The address counts only once the account has confirmed it.
-- ---------------------------------------------------------------------------
create function private.current_email() returns text
language sql stable security definer set search_path = ''
as $$
  select lower(u.email) from auth.users u
  where u.id = (select auth.uid()) and u.email_confirmed_at is not null;
$$;

create or replace function private.is_owner() returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from private.allowed_emails a where a.email = (select private.current_email()));
$$;

-- Events whose committee pages the caller may use.
create function private.committee_events() returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select e.id from public.events e where (select private.is_owner())
  union
  select m.event_id from public.members m join public.member_logins l on l.member_id = m.id
  where l.email = (select private.current_email()) and m.access in ('owner', 'committee');
$$;

-- Events the caller belongs to in any way.
create function private.my_events() returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select private.committee_events()
  union
  select m.event_id from public.members m join public.member_logins l on l.member_id = m.id
  where l.email = (select private.current_email());
$$;

-- Departments the caller may see and manage: every one on his committee's
-- events, or only the linked ones for a department overseer.
create function private.my_departments() returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select d.id from public.departments d where d.event_id in (select private.committee_events())
  union
  select x.department_id from public.member_departments x
  join public.member_logins l on l.member_id = x.member_id
  where l.email = (select private.current_email());
$$;

-- The caller's own member row on an event, used to sign everything he does.
create function private.my_member_id(p_event_id uuid) returns uuid
language sql stable security definer set search_path = ''
as $$
  select m.id from public.members m left join public.member_logins l on l.member_id = m.id
  where m.event_id = p_event_id
    and (l.email = (select private.current_email()) or (m.access = 'owner' and (select private.is_owner())))
  order by coalesce(l.email = (select private.current_email()), false) desc
  limit 1;
$$;

do $$
declare f text;
begin
  foreach f in array array['current_email()', 'committee_events()', 'my_events()', 'my_departments()', 'my_member_id(uuid)'] loop
    execute format('revoke all on function private.%s from public, anon', f);
    execute format('grant execute on function private.%s to authenticated, service_role', f);
  end loop;
end $$;

-- A new or changed address means a different person may be signing in, so ask again.
create function private.reset_confirmation() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.email = old.email then return null; end if;
  update public.members set confirmed_at = null where id = coalesce(new.member_id, old.member_id);
  return null;
end $$;
create trigger reset_confirmation after insert or update or delete on public.member_logins
  for each row execute function private.reset_confirmation();

-- ---------------------------------------------------------------------------
-- What the page asks right after sign-in. Returns nothing about other events.
-- ---------------------------------------------------------------------------
create function public.my_access() returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'owner', private.is_owner(),
    -- First name of the person to ask when someone is not on the list.
    'contact', (select split_part(m.display_name, ' ', 1) from public.members m where m.access = 'owner' order by m.created_at limit 1),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', e.id, 'name', e.name, 'short_name', e.short_name, 'checklist_title', e.checklist_title,
        'start_date', e.start_date, 'end_date', e.end_date,
        'member', (select jsonb_build_object('id', m.id, 'display_name', m.display_name, 'role_title', m.role_title,
            'group_key', m.group_key, 'access', m.access, 'confirmed_at', m.confirmed_at)
          from public.members m where m.id = private.my_member_id(e.id)))
        order by e.start_date desc nulls last, e.created_at desc)
      from public.events e where e.id in (select private.my_events())), '[]'::jsonb));
$$;

create function public.confirm_me(p_member_id uuid, p_display_name text) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if btrim(coalesce(p_display_name, '')) = '' then raise exception 'A name is needed'; end if;
  update public.members m set display_name = left(btrim(p_display_name), 80), confirmed_at = now()
  where m.id = p_member_id and exists (
    select 1 from public.member_logins l where l.member_id = m.id and l.email = (select private.current_email()));
  if not found then raise exception 'Not your entry'; end if;
end $$;
revoke all on function public.my_access(), public.confirm_me(uuid, text) from public, anon;
grant execute on function public.my_access(), public.confirm_me(uuid, text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- New accounts may come only from Google. This keeps strangers from opening a
-- password account with someone else's address. Switched on in the Auth settings.
-- ---------------------------------------------------------------------------
create function private.before_user_created(event jsonb) returns jsonb
language sql immutable set search_path = ''
as $$
  select case when event -> 'user' -> 'app_metadata' ->> 'provider' = 'google' then '{}'::jsonb
    else jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', 'Please use Sign in with Google.')) end;
$$;
revoke all on function private.before_user_created(jsonb) from public, anon, authenticated;
grant usage on schema private to supabase_auth_admin;
grant execute on function private.before_user_created(jsonb) to supabase_auth_admin;

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['members', 'member_logins', 'departments', 'member_departments'] loop
    execute format('create trigger set_updated_at before update on public.%I
      for each row execute function private.set_updated_at()', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated, service_role', t);
    execute format('create policy owner_only on public.%I for all to authenticated
      using ((select private.is_owner())) with check ((select private.is_owner()))', t);
  end loop;
end $$;
-- member_logins and member_departments stay with the owner alone.
create policy member_read on public.members for select to authenticated
  using (event_id in (select private.my_events()));
create policy member_read on public.departments for select to authenticated
  using (event_id in (select private.committee_events()) or id in (select private.my_departments()));
create policy committee_add on public.departments for insert to authenticated
  with check (event_id in (select private.committee_events()));
create policy committee_edit on public.departments for update to authenticated
  using (event_id in (select private.committee_events())) with check (event_id in (select private.committee_events()));
