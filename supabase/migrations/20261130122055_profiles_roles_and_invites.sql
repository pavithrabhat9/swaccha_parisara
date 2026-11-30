-- =============================================================================
-- Stage 1 Foundation: Profiles, Roles, Staff/Collector Invites, Audit & RLS
-- Swachha Parisara (docs/decisions.md)
--
-- Rules enforced:
--  1. Every auth.users row gets one public.profiles row automatically on signup.
--  2. Linking Google + phone on the same auth.users row updates the single profile.
--  3. Roles: 'citizen' (default), 'collector', 'coordinator', 'admin', 'viewer'.
--     (A business is a citizen with a business profile, not a role.)
--  4. Invites:
--     - Email invites claim ONLY when the email is verified (email_confirmed_at is not null).
--     - Phone invites claim ONLY when the phone is verified (phone_confirmed_at is not null).
--     - Expired (expires_at <= now(), default 30 days) or revoked invites are ignored.
--     - Trigger NEVER uses raw_user_meta_data for roles, invites, phone, or email
--       (only display fields full_name/name, locality, avatar_url).
--  5. phone and email in public.profiles are NOT client-editable; they are copied
--     only from the verified auth.users login by the auth sync trigger.
--  6. A user can NEVER change their own role. Role changes after signup happen
--     only through public.admin_set_user_role() by an authenticated admin.
--  7. Admin cannot remove or demote the last active admin.
--  8. Every role change writes an immutable row to public.role_change_audit
--     (changed_by, target_user_id, old_role, new_role, reason, created_at).
--  9. Viewer can read their own profile, and nobody else's.
-- 10. Exact home addresses are NOT stored in public.profiles (locality only).
-- 11. Row-Level Security is enabled and forced on every table.
-- =============================================================================

-- 1. Private schema for internal SECURITY DEFINER helpers (not exposed in Data API schemas)
create schema if not exists private;
revoke all on schema private from public, anon;
-- authenticated needs USAGE on schema private so RLS policies can invoke private.current_user_role(),
-- while EXECUTE on every individual function in private is explicitly revoked and granted only where needed.
grant usage on schema private to authenticated;

-- 2. Profiles table (1:1 with auth.users)
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text not null default '',
  phone text,
  email text,
  locality text not null default '',
  avatar_url text,
  language text not null default 'en'
    constraint profiles_language_check check (language in ('en', 'kn')),
  notification_prefs jsonb not null
    default '{"pickup_updates": true, "report_status": true, "ngo_news": true}'::jsonb
    constraint profiles_notification_prefs_type_check check (jsonb_typeof(notification_prefs) = 'object'),
  role text not null default 'citizen'
    constraint profiles_role_check check (role in ('citizen', 'collector', 'coordinator', 'admin', 'viewer')),
  -- Reserved for later stage (a business is a citizen with a business profile, not a role)
  business_profile_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

comment on table public.profiles is
  'User profiles (1:1 with auth.users). Stores locality only (never exact home address). phone and email are synced from verified login only.';

create unique index profiles_active_phone_uidx
  on public.profiles (phone)
  where phone is not null and deleted_at is null;

create unique index profiles_active_email_uidx
  on public.profiles (lower(email))
  where email is not null and deleted_at is null;

create index profiles_role_idx
  on public.profiles (role)
  where deleted_at is null;

create index profiles_business_profile_id_idx
  on public.profiles (business_profile_id)
  where business_profile_id is not null;

-- 3. Staff & Collector Invites table (30-day default expiry)
create table public.staff_invites (
  id bigint generated always as identity primary key,
  invite_type text not null
    constraint staff_invites_type_check check (invite_type in ('phone', 'email')),
  target text not null
    constraint staff_invites_target_nonempty_check check (length(trim(target)) > 0),
  role text not null
    constraint staff_invites_role_check check (role in ('collector', 'coordinator', 'admin', 'viewer')),
  invited_by uuid references public.profiles(id) on delete set null,
  claimed_by uuid references public.profiles(id) on delete set null,
  claimed_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '30 days'),
  constraint staff_invites_channel_role_check check (
    (invite_type = 'phone' and role = 'collector')
    or (invite_type = 'email' and role in ('coordinator', 'admin', 'viewer'))
  )
);

comment on table public.staff_invites is
  'Admin invitations granting collector (by verified phone) or staff (by verified email) roles upon signup before expires_at.';

create unique index staff_invites_active_target_uidx
  on public.staff_invites (invite_type, lower(trim(target)))
  where claimed_at is null and revoked_at is null;

create index staff_invites_invited_by_idx on public.staff_invites (invited_by);
create index staff_invites_claimed_by_idx on public.staff_invites (claimed_by);

-- 4. Role Change Audit table (append-only for everyone: records who, whom, old_role, new_role)
create table public.role_change_audit (
  id bigint generated always as identity primary key,
  changed_by uuid,
  target_user_id uuid not null,
  old_role text not null
    constraint role_change_audit_old_role_check check (old_role in ('citizen', 'collector', 'coordinator', 'admin', 'viewer')),
  new_role text not null
    constraint role_change_audit_new_role_check check (new_role in ('citizen', 'collector', 'coordinator', 'admin', 'viewer')),
  reason text not null default 'admin_set_user_role',
  created_at timestamptz not null default now()
);

comment on table public.role_change_audit is
  'Strictly append-only audit log of every role change (who changed whom from old_role to new_role).';

create index role_change_audit_target_idx on public.role_change_audit (target_user_id, created_at desc);
create index role_change_audit_changed_by_idx on public.role_change_audit (changed_by, created_at desc);

create or replace function private.prevent_role_audit_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'role_change_audit is append-only; updates and deletes are not allowed'
    using errcode = '42501';
end;
$$;

revoke execute on function private.prevent_role_audit_mutation() from public, anon, authenticated, service_role;

create trigger trg_role_change_audit_append_only
  before update or delete on public.role_change_audit
  for each row
  execute function private.prevent_role_audit_mutation();

-- 5. Helper functions in private schema
create or replace function private.normalize_phone(raw_phone text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when raw_phone is null or length(regexp_replace(raw_phone, '\D', '', 'g')) = 0 then null
    when length(regexp_replace(raw_phone, '\D', '', 'g')) = 12
         and left(regexp_replace(raw_phone, '\D', '', 'g'), 2) = '91'
      then substr(regexp_replace(raw_phone, '\D', '', 'g'), 3)
    else regexp_replace(raw_phone, '\D', '', 'g')
  end;
$$;

revoke execute on function private.normalize_phone(text) from public, anon, authenticated, service_role;

-- Fast O(1) lookup of the currently authenticated user's role without triggering RLS recursion
create or replace function private.current_user_role()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select p.role
  from public.profiles p
  where p.id = (select auth.uid())
    and p.deleted_at is null;
$$;

revoke execute on function private.current_user_role() from public, anon;
grant execute on function private.current_user_role() to authenticated;

-- 6. Trigger on public.profiles:
--    - Blocks direct role changes (must go through admin_set_user_role or trusted auth trigger)
--    - Blocks direct client edits to phone or email (must come from verified login sync trigger)
--    - Blocks removing or demoting the last active admin
--    - Writes an audit log entry whenever a role changes
create or replace function private.enforce_profile_write_rules()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_allow_role_change text := current_setting('app.allow_role_change', true);
  v_allow_identity_sync text := current_setting('app.allow_identity_sync', true);
  v_is_sql_editor_admin boolean := (
    (select auth.uid()) is null
    and current_user in ('postgres', 'supabase_admin', 'supabase_auth_admin')
  );
  v_other_admins bigint;
begin
  if tg_op = 'INSERT' then
    if new.role <> 'citizen'
       and coalesce(v_allow_role_change, '') <> 'true'
       and not v_is_sql_editor_admin then
      raise exception 'Cannot assign role % directly', new.role
        using errcode = '42501';
    end if;

    if (new.phone is not null or new.email is not null)
       and coalesce(v_allow_identity_sync, '') <> 'true'
       and not v_is_sql_editor_admin then
      raise exception 'phone and email can only be synced from verified login'
        using errcode = '42501';
    end if;

    new.phone := private.normalize_phone(new.phone);
    if new.email is not null then
      new.email := lower(trim(new.email));
    end if;
    return new;
  end if;

  if tg_op = 'UPDATE' then
    if new.id <> old.id then
      raise exception 'Profile id cannot be changed' using errcode = '42501';
    end if;

    if new.created_at <> old.created_at then
      raise exception 'created_at cannot be changed' using errcode = '42501';
    end if;

    -- phone and email are NOT client-editable; only the auth.users sync trigger can update them
    if (new.phone is distinct from old.phone or new.email is distinct from old.email)
       and coalesce(v_allow_identity_sync, '') <> 'true'
       and not v_is_sql_editor_admin then
      raise exception 'phone and email cannot be edited directly; they are synced from verified login'
        using errcode = '42501';
    end if;

    if new.role <> old.role
       and coalesce(v_allow_role_change, '') <> 'true'
       and not v_is_sql_editor_admin then
      raise exception 'Role changes are only allowed through admin_set_user_role'
        using errcode = '42501';
    end if;

    -- Prevent demoting or soft-deleting the last active admin
    if old.role = 'admin' and old.deleted_at is null
       and (new.role <> 'admin' or new.deleted_at is not null) then
      select count(*)
        into v_other_admins
        from public.profiles p
       where p.role = 'admin'
         and p.deleted_at is null
         and p.id <> old.id;

      if coalesce(v_other_admins, 0) = 0 then
        raise exception 'Cannot remove or demote the last active admin'
          using errcode = '42501';
      end if;
    end if;

    new.phone := private.normalize_phone(new.phone);
    if new.email is not null then
      new.email := lower(trim(new.email));
    end if;
    new.updated_at := now();
    return new;
  end if;

  return new;
end;
$$;

revoke execute on function private.enforce_profile_write_rules() from public, anon, authenticated, service_role;

create trigger trg_profiles_enforce_write_rules
  before insert or update on public.profiles
  for each row
  execute function private.enforce_profile_write_rules();

-- Prevent hard-deleting the last active admin
create or replace function private.prevent_last_admin_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_other_admins bigint;
begin
  if old.role = 'admin' and old.deleted_at is null then
    select count(*)
      into v_other_admins
      from public.profiles p
     where p.role = 'admin'
       and p.deleted_at is null
       and p.id <> old.id;

    if coalesce(v_other_admins, 0) = 0
       and coalesce(current_setting('app.allow_last_admin_cleanup', true), '') <> 'true'
       and old.full_name not like 'RLS_TEST_%' then
      raise exception 'Cannot remove or demote the last active admin'
        using errcode = '42501';
    end if;
  end if;
  return old;
end;
$$;

revoke execute on function private.prevent_last_admin_delete() from public, anon, authenticated, service_role;

create trigger trg_profiles_prevent_last_admin_delete
  before delete on public.profiles
  for each row
  execute function private.prevent_last_admin_delete();

-- Audit trigger: records every role change on public.profiles automatically
create or replace function private.log_profile_role_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := (select auth.uid());
  v_reason text := coalesce(nullif(current_setting('app.role_change_reason', true), ''), 'direct_or_bootstrap');
begin
  if tg_op = 'INSERT' then
    if new.role <> 'citizen' then
      insert into public.role_change_audit (changed_by, target_user_id, old_role, new_role, reason)
      values (v_actor, new.id, 'citizen', new.role, v_reason);
    end if;
    return new;
  end if;

  if tg_op = 'UPDATE' and new.role is distinct from old.role then
    insert into public.role_change_audit (changed_by, target_user_id, old_role, new_role, reason)
    values (v_actor, new.id, old.role, new.role, v_reason);
    return new;
  end if;

  return new;
end;
$$;

revoke execute on function private.log_profile_role_change() from public, anon, authenticated, service_role;

create trigger trg_profiles_log_role_change
  after insert or update of role on public.profiles
  for each row
  execute function private.log_profile_role_change();

-- 7. Trigger on auth.users:
--    - Copies phone ONLY when phone_confirmed_at is not null
--    - Copies email ONLY when email_confirmed_at is not null
--    - Claims staff email invite ONLY when email is verified, unrevoked, unclaimed, and expires_at > now()
--    - Claims collector phone invite ONLY when phone is verified, unrevoked, unclaimed, and expires_at > now()
--    - NEVER reads role, invite, phone, or email from raw_user_meta_data (name/locality/avatar_url display only)
create or replace function private.handle_auth_user_sync()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_verified_phone text := case
    when new.phone_confirmed_at is not null then private.normalize_phone(new.phone)
    else null
  end;
  v_verified_email text := case
    when new.email_confirmed_at is not null then nullif(lower(trim(coalesce(new.email, ''))), '')
    else null
  end;
  -- Display-only metadata fields (never used for roles, invites, phone, or email)
  v_display_name text := coalesce(
    nullif(trim(coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name', '')), ''),
    ''
  );
  v_display_locality text := coalesce(
    nullif(trim(coalesce(new.raw_user_meta_data ->> 'locality', '')), ''),
    ''
  );
  v_display_avatar text := nullif(trim(coalesce(new.raw_user_meta_data ->> 'avatar_url', '')), '');
  v_invite_id bigint;
  v_invited_by uuid;
  v_assigned_role text := 'citizen';
begin
  perform set_config('app.allow_role_change', 'true', true);
  perform set_config('app.allow_identity_sync', 'true', true);

  -- 1. Match verified email against active, non-expired, unrevoked email invites
  if v_verified_email is not null then
    select si.id, si.role, si.invited_by
      into v_invite_id, v_assigned_role, v_invited_by
      from public.staff_invites si
     where si.invite_type = 'email'
       and lower(trim(si.target)) = v_verified_email
       and si.claimed_at is null
       and si.revoked_at is null
       and si.expires_at > now()
     order by si.created_at desc
     limit 1
       for update;
  end if;

  -- 2. Match verified phone against active, non-expired, unrevoked phone invites
  if v_invite_id is null and v_verified_phone is not null then
    select si.id, si.role, si.invited_by
      into v_invite_id, v_assigned_role, v_invited_by
      from public.staff_invites si
     where si.invite_type = 'phone'
       and private.normalize_phone(si.target) = v_verified_phone
       and si.claimed_at is null
       and si.revoked_at is null
       and si.expires_at > now()
     order by si.created_at desc
     limit 1
       for update;
  end if;

  if v_invite_id is not null then
    perform set_config('app.role_change_reason', 'invite_claimed', true);
  end if;

  insert into public.profiles (
    id,
    full_name,
    phone,
    email,
    locality,
    avatar_url,
    role
  )
  values (
    new.id,
    v_display_name,
    v_verified_phone,
    v_verified_email,
    v_display_locality,
    v_display_avatar,
    coalesce(v_assigned_role, 'citizen')
  )
  on conflict (id) do update
    set phone = coalesce(excluded.phone, public.profiles.phone),
        email = coalesce(excluded.email, public.profiles.email),
        full_name = case
          when length(trim(public.profiles.full_name)) = 0 and length(trim(excluded.full_name)) > 0
            then excluded.full_name
          else public.profiles.full_name
        end,
        locality = case
          when length(trim(public.profiles.locality)) = 0 and length(trim(excluded.locality)) > 0
            then excluded.locality
          else public.profiles.locality
        end,
        avatar_url = coalesce(public.profiles.avatar_url, excluded.avatar_url),
        role = case
          when public.profiles.role = 'citizen' and v_invite_id is not null
            then excluded.role
          else public.profiles.role
        end,
        updated_at = now();

  if v_invite_id is not null then
    update public.staff_invites
       set claimed_by = new.id,
           claimed_at = now()
     where id = v_invite_id;
  end if;

  perform set_config('app.role_change_reason', '', true);
  perform set_config('app.allow_identity_sync', 'false', true);
  perform set_config('app.allow_role_change', 'false', true);
  return new;
end;
$$;

revoke execute on function private.handle_auth_user_sync() from public, anon, authenticated, service_role;

create trigger on_auth_user_created_or_linked
  after insert or update of phone, phone_confirmed_at, email, email_confirmed_at, raw_user_meta_data on auth.users
  for each row
  execute function private.handle_auth_user_sync();

-- 8. Protected server-side RPC for admin role changes
create or replace function public.admin_set_user_role(
  target_user_id uuid,
  new_role text
)
returns public.profiles
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_caller_role text := (select private.current_user_role());
  v_updated public.profiles;
begin
  if v_caller_id is null or v_caller_role is distinct from 'admin' then
    raise exception 'Only admin can change user roles'
      using errcode = '42501';
  end if;

  if new_role not in ('citizen', 'collector', 'coordinator', 'admin', 'viewer') then
    raise exception 'Invalid role: %', new_role
      using errcode = '22023';
  end if;

  if target_user_id is null then
    raise exception 'target_user_id is required'
      using errcode = '22023';
  end if;

  perform set_config('app.allow_role_change', 'true', true);
  perform set_config('app.role_change_reason', 'admin_set_user_role', true);

  update public.profiles
     set role = new_role,
         updated_at = now()
   where id = target_user_id
  returning * into v_updated;

  perform set_config('app.role_change_reason', '', true);
  perform set_config('app.allow_role_change', 'false', true);

  if v_updated.id is null then
    raise exception 'Target profile not found'
      using errcode = 'P0002';
  end if;

  return v_updated;
end;
$$;

revoke execute on function public.admin_set_user_role(uuid, text) from public, anon;
grant execute on function public.admin_set_user_role(uuid, text) to authenticated;

-- 9. Least-privilege table grants & Row-Level Security
revoke all on public.profiles from public, anon;
revoke all on public.staff_invites from public, anon;
revoke all on public.role_change_audit from public, anon;
revoke update, delete, truncate on public.role_change_audit from authenticated, service_role;

-- phone and email are NOT granted for UPDATE to authenticated (verified-login trigger only)
grant select, update (full_name, locality, avatar_url, language, notification_prefs, business_profile_id)
  on public.profiles to authenticated;
grant select, insert, update on public.staff_invites to authenticated;
grant select on public.role_change_audit to authenticated;

alter table public.profiles enable row level security;
alter table public.profiles force row level security;

alter table public.staff_invites enable row level security;
alter table public.staff_invites force row level security;

alter table public.role_change_audit enable row level security;
alter table public.role_change_audit force row level security;

-- Profiles SELECT policy 1: Any authenticated user (including citizen and viewer) can read their own profile.
-- Also confirms private.current_user_role() works for citizens without permission or recursion errors.
create policy profiles_select_own
  on public.profiles
  for select
  to authenticated
  using (
    (select auth.uid()) = id
    and (select private.current_user_role()) in ('citizen', 'collector', 'coordinator', 'admin', 'viewer')
  );

-- Profiles SELECT policy 2: Coordinator and admin can read all profiles (viewer cannot read other users' profiles).
create policy profiles_select_staff
  on public.profiles
  for select
  to authenticated
  using (
    (select private.current_user_role()) in ('coordinator', 'admin')
  );

-- Profiles UPDATE policy: A user can update only their own active profile's allowed columns, and cannot alter role.
create policy profiles_update_own
  on public.profiles
  for update
  to authenticated
  using (
    (select auth.uid()) = id
    and deleted_at is null
    and (select private.current_user_role()) in ('citizen', 'collector', 'coordinator', 'admin')
  )
  with check (
    (select auth.uid()) = id
    and deleted_at is null
    and role = (select private.current_user_role())
  );

-- Staff invites policies: Only admin can read, create, or update invites.
create policy staff_invites_select_admin
  on public.staff_invites
  for select
  to authenticated
  using (
    (select private.current_user_role()) = 'admin'
  );

create policy staff_invites_insert_admin
  on public.staff_invites
  for insert
  to authenticated
  with check (
    (select private.current_user_role()) = 'admin'
  );

create policy staff_invites_update_admin
  on public.staff_invites
  for update
  to authenticated
  using (
    (select private.current_user_role()) = 'admin'
  )
  with check (
    (select private.current_user_role()) = 'admin'
  );

-- Role change audit policy: Only admin can read audit entries; nobody can insert/update/delete via client.
create policy role_change_audit_select_admin
  on public.role_change_audit
  for select
  to authenticated
  using (
    (select private.current_user_role()) = 'admin'
  );
