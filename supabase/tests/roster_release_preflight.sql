-- Read-only release contract. Run before either roster privacy migration.
with target_tables as (
  select c.oid, n.nspname as schema_name, c.relname as table_name,
         c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) as owner
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where (n.nspname, c.relname) in (
    ('public', 'arena_rooms'), ('public', 'arena_room_players'),
    ('public', 'profiles'), ('public', 'quiz_results'), ('public', 'player_achievements'),
    ('arena_private', 'runtime_controls'), ('auth', 'users')
  )
), columns as (
  select t.schema_name, t.table_name, a.attname, a.attnotnull,
         format_type(a.atttypid, a.atttypmod) as data_type
  from target_tables t join pg_catalog.pg_attribute a on a.attrelid = t.oid
  where a.attnum > 0 and not a.attisdropped
    and (t.schema_name <> 'auth' or a.attname in ('id', 'is_anonymous'))
), policies as (
  select p.schemaname, p.tablename, p.policyname, p.permissive, p.roles, p.cmd, p.qual, p.with_check
  from pg_catalog.pg_policies p
  join target_tables t on (t.schema_name, t.table_name) = (p.schemaname, p.tablename)
  where t.schema_name <> 'auth'
), access_rules as (
  select t.schema_name, t.table_name, r.role_name, t.owner, t.relrowsecurity, t.relforcerowsecurity,
         has_table_privilege(r.role_name, t.oid, 'SELECT') as can_read,
         has_table_privilege(r.role_name, t.oid, 'INSERT') as can_insert,
         has_table_privilege(r.role_name, t.oid, 'UPDATE') as can_update,
         has_table_privilege(r.role_name, t.oid, 'DELETE') as can_delete
  from target_tables t cross join (values ('anon'), ('authenticated'), ('service_role')) r(role_name)
), functions as (
  select n.nspname as schema_name, p.proname as function_name,
         pg_get_function_identity_arguments(p.oid) as signature,
         pg_get_userbyid(p.proowner) as owner,
         pg_get_functiondef(p.oid) as definition,
         has_function_privilege('anon', p.oid, 'EXECUTE') as anon_executes,
         has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_executes
  from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where p.prokind = 'f' and (n.nspname, p.proname) in (
    ('auth', 'uid'),
    ('public', 'is_arena_room_player'), ('public', 'create_friends_room'),
    ('public', 'join_public_arena_room'), ('public', 'join_arena_room_by_invite'),
    ('public', 'get_arena_invite'), ('public', 'leave_arena_room'),
    ('public', 'set_arena_lobby_ready'), ('public', 'stage_arena_question_set'),
    ('public', 'get_arena_question_audio')
  )
), indexes as (
  select i.schemaname, i.tablename, i.indexname, i.indexdef
  from pg_catalog.pg_indexes i
  join target_tables t on (t.schema_name, t.table_name) = (i.schemaname, i.tablename)
  where i.tablename in ('arena_rooms', 'arena_room_players')
), publications as (
  select schemaname, tablename
  from pg_catalog.pg_publication_tables
  where pubname = 'supabase_realtime' and schemaname = 'public'
    and tablename in ('arena_rooms', 'arena_room_players')
)
select jsonb_build_object(
  'tables', (select count(*) from target_tables),
  'columns', (select md5(string_agg(to_jsonb(c)::text, E'\n' order by to_jsonb(c)::text collate "C")) from columns c),
  'policies', (select md5(string_agg(to_jsonb(p)::text, E'\n' order by to_jsonb(p)::text collate "C")) from policies p),
  'access_rules', (select md5(string_agg(to_jsonb(a)::text, E'\n' order by to_jsonb(a)::text collate "C")) from access_rules a),
  'functions', (select md5(string_agg(to_jsonb(f)::text, E'\n' order by to_jsonb(f)::text collate "C")) from functions f),
  'function_count', (select count(*) from functions),
  'indexes', (select md5(string_agg(to_jsonb(i)::text, E'\n' order by to_jsonb(i)::text collate "C")) from indexes i),
  'publications', (select jsonb_agg(tablename order by tablename) from publications),
  'summary_absent', to_regprocedure('public.get_public_arena_room_summaries(uuid[])') is null,
  'restriction_absent', to_regprocedure('arena_private.can_read_arena_roster(uuid)') is null
) as contract;
