-- =============================================================================
-- Stage 1 Follow-up: Merge profiles_select_own and profiles_select_staff into
-- a single permissive SELECT policy on public.profiles so Supabase db advisors
-- reports zero multiple_permissive_policies performance warnings.
-- =============================================================================

drop policy if exists profiles_select_own on public.profiles;
drop policy if exists profiles_select_staff on public.profiles;

create policy profiles_select
  on public.profiles
  for select
  to authenticated
  using (
    (
      (select auth.uid()) = id
      and (select private.current_user_role()) in ('citizen', 'collector', 'coordinator', 'admin', 'viewer')
    )
    or (select private.current_user_role()) in ('coordinator', 'admin')
  );

-- Re-confirm PUBLIC and anon cannot execute admin_set_user_role
revoke execute on function public.admin_set_user_role(uuid, text) from public, anon;
grant execute on function public.admin_set_user_role(uuid, text) to authenticated;
