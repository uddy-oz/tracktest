begin;
set local lock_timeout = '3s';

-- Discovery returns only information intentionally shown before membership.
create function public.get_public_arena_room_summaries(target_room_ids uuid[])
returns table(
  room_id uuid, mode text, status text, album_id text, album_name text, artist_name text,
  artwork_url text, max_players integer, expires_at timestamptz,
  player_count integer, host_display_name text, host_is_guest boolean, viewer_is_member boolean
)
language sql stable security definer set search_path = ''
as $$
  select r.id, r.mode, r.status, r.album_id, r.album_name, r.artist_name, r.artwork_url,
    r.max_players, coalesce(r.expires_at, r.created_at + interval '2 hours'),
    coalesce(roster.n,0) + case when roster.host_name is null then 1 else 0 end,
    coalesce(roster.host_name,'Arena host'),
    coalesce(u.is_anonymous,false),
    coalesce(roster.viewer_is_member,false) or coalesce(r.host_user_id=auth.uid(),false)
  from public.arena_rooms r
  left join auth.users u on u.id=r.host_user_id
  cross join lateral (
    select count(distinct p.user_id)::integer n,
      max(coalesce(nullif(p.display_name,''),'Arena host')) filter (where p.user_id=r.host_user_id) host_name,
      bool_or(p.user_id=auth.uid()) viewer_is_member
    from public.arena_room_players p
    where p.room_id=r.id and p.left_at is null
      and coalesce(p.result_status,'active') not in ('left','forfeit','cancelled')
  ) roster
  where cardinality(target_room_ids) between 1 and 100 and r.id=any(target_room_ids)
    and r.is_private=false and (
      (r.status='waiting' and coalesce(r.expires_at,r.created_at + interval '2 hours') > statement_timestamp())
      or (r.status in ('starting','active') and (roster.viewer_is_member or r.host_user_id=auth.uid()))
    );
$$;
revoke all on function public.get_public_arena_room_summaries(uuid[]) from public, anon, authenticated;
grant execute on function public.get_public_arena_room_summaries(uuid[]) to anon, authenticated;
notify pgrst, 'reload schema';
commit;
