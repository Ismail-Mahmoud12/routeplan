begin;

create table if not exists public.profiles (
    id uuid primary key references auth.users(id) on delete cascade,
    display_name text not null,
    role text not null check (role in ('company','courier'))
);

create table if not exists public.workspaces (
    owner uuid primary key references public.profiles(id) on delete cascade,
    payload jsonb not null check (jsonb_typeof(payload) = 'object'),
    updated_at timestamptz not null default now()
);

create table if not exists public.assignments (
    id bigint generated always as identity primary key,
    owner uuid not null references public.profiles(id) on delete cascade,
    driver_email text not null check (driver_email = lower(driver_email) and driver_email <> ''),
    payload jsonb not null check (jsonb_typeof(payload) = 'object'),
    created_at timestamptz not null default now()
);
create index if not exists assignments_driver_idx on public.assignments(driver_email);
create index if not exists assignments_owner_idx on public.assignments(owner);

alter table public.profiles enable row level security;
alter table public.workspaces enable row level security;
alter table public.assignments enable row level security;

revoke all on public.profiles, public.workspaces, public.assignments from anon, authenticated;
grant select on public.profiles, public.workspaces, public.assignments to authenticated;

drop policy if exists routeplan_profile on public.profiles;
create policy routeplan_profile on public.profiles to authenticated
    using (id = (select auth.uid()));
drop policy if exists routeplan_workspace on public.workspaces;
create policy routeplan_workspace on public.workspaces to authenticated
    using (owner = (select auth.uid()));

create or replace function public.routeplan_verified_email()
returns text language sql stable security definer set search_path = ''
as $$
    select lower(u.email) from auth.users u
    join public.profiles p on p.id = u.id
    where u.id = (select auth.uid()) and u.email_confirmed_at is not null
      and p.role = 'courier';
$$;
revoke all on function public.routeplan_verified_email() from public;
grant execute on function public.routeplan_verified_email() to authenticated;

drop policy if exists routeplan_assignments on public.assignments;
create policy routeplan_assignments on public.assignments to authenticated
    using (owner = (select auth.uid()) or driver_email = (select public.routeplan_verified_email()));

create or replace function public.routeplan_new_profile()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
    if new.raw_user_meta_data->>'role' in ('company', 'courier') then
        insert into public.profiles(id, display_name, role)
        values (new.id, left(coalesce(nullif(new.raw_user_meta_data->>'display_name',''), 'Routeplan user'), 180),
                new.raw_user_meta_data->>'role')
        on conflict (id) do nothing;
    end if;
    return new;
end;
$$;
drop trigger if exists routeplan_new_profile on auth.users;
create trigger routeplan_new_profile after insert on auth.users
for each row execute function public.routeplan_new_profile();
revoke all on function public.routeplan_new_profile() from public;

create or replace function public.save_routeplan_workspace(workspace_payload jsonb, dispatched_routes jsonb default null)
returns void language plpgsql security definer set search_path = ''
as $$
declare
    account_id uuid := auth.uid();
    account_role text;
begin
    select p.role into account_role from public.profiles p join auth.users u on u.id = p.id
    where p.id = account_id and u.email_confirmed_at is not null;
    if account_role is null then
        raise exception 'Verified account required' using errcode = '42501';
    end if;
    if dispatched_routes is not null and account_role <> 'company' then
        raise exception 'Company account required' using errcode = '42501';
    end if;
    insert into public.workspaces(owner, payload) values (account_id, workspace_payload)
    on conflict (owner) do update set payload = excluded.payload, updated_at = now();
    if dispatched_routes is not null then
        delete from public.assignments where owner = account_id;
        insert into public.assignments(owner, driver_email, payload)
        select account_id, lower(item->>'driver_email'), item
        from jsonb_array_elements(dispatched_routes) item;
    end if;
end;
$$;
revoke all on function public.save_routeplan_workspace(jsonb,jsonb) from public;
grant execute on function public.save_routeplan_workspace(jsonb,jsonb) to authenticated;
commit;
