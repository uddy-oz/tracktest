begin;
set local lock_timeout = '3s';

-- Owner lookup avoids reciprocal arena_rooms / arena_room_players RLS.
create function arena_private.can_read_arena_roster(target_room_id uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select auth.uid() is not null and (
    exists(select 1 from public.arena_rooms r where r.id=target_room_id and r.host_user_id=auth.uid())
    or exists (
      select 1 from public.arena_room_players p
      where p.room_id=target_room_id and p.user_id=auth.uid() and p.left_at is null
        and coalesce(p.result_status,'active') not in ('left','forfeit','cancelled')
    )
  );
$$;
revoke all on function arena_private.can_read_arena_roster(uuid) from public, anon, authenticated;
grant execute on function arena_private.can_read_arena_roster(uuid) to authenticated;

-- Existing policies and game RPCs check the caller's own membership only.
create or replace function public.is_arena_room_player(target_room_id uuid, target_user_id uuid)
returns boolean
language sql security definer set search_path = ''
as $$
  select coalesce(target_user_id=auth.uid(),false) and exists(
    select 1 from public.arena_room_players p
    where p.room_id=target_room_id and p.user_id=target_user_id
  );
$$;
revoke all on function public.is_arena_room_player(uuid,uuid) from public, anon;
grant execute on function public.is_arena_room_player(uuid,uuid) to authenticated;

-- Restrictive policies also constrain any older permissive SELECT policies.
create policy arena_roster_members_only on public.arena_room_players
  as restrictive for select to authenticated
  using (user_id=(select auth.uid()) or arena_private.can_read_arena_roster(room_id));
drop policy if exists "Authenticated users can read arena room players" on public.arena_room_players;
create policy arena_roster_enrolled_read on public.arena_room_players
  for select to authenticated using (true);
revoke select on public.arena_room_players from public, anon;

-- Former participants retain their own rows and normal profile history,
-- but no longer receive the changing private room snapshot or Realtime feed.
create policy arena_private_room_members_only on public.arena_rooms
  as restrictive for select to authenticated
  using (is_private is false or arena_private.can_read_arena_roster(id));

notify pgrst, 'reload schema';
commit;
