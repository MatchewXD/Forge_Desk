-- Forge Desk sync: the Supabase (Postgres) side (Forge #300, docs/SYNC_PLAN.md sections 3, 5, 6).
--
-- One mirror table per synced SQLite table (src/shared/sync/tables.ts): the same columns, with local
-- integer references replaced by uids (parent_id -> parent_uid, ...), plus workspace_id, field_clocks
-- (the HLC of the last accepted write per column or column group), server_seq (one global sequence,
-- bumped on every change), deleted_at (tombstone) and updated_by. Clients only SELECT (through RLS)
-- and call three functions: ensure_workspace(), sync_push(), sync_pull(). Nothing else is writable.
-- Additive changes only in later migrations (an older client must keep syncing).
--
-- Expects what every Supabase project has: the roles anon and authenticated and auth.uid().

-- ---------- workspaces ----------

create table public.workspaces (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  created_at  timestamptz not null default now()
);

create table public.workspace_members (
  workspace_id  uuid not null references public.workspaces(id) on delete cascade,
  user_id       uuid not null,
  role          text not null default 'owner' check (role in ('owner', 'member')),
  created_at    timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

-- security definer: reads workspace_members past its own RLS. The one membership check everything uses.
create function public.is_member(ws uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.workspace_members where workspace_id = ws and user_id = auth.uid())
$$;

-- The caller's workspace, created on first use ("Personal", owner). Team invites don't exist yet.
create function public.ensure_workspace() returns uuid
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  ws uuid;
begin
  if me is null then raise exception 'not signed in' using errcode = '42501'; end if;
  select workspace_id into ws from public.workspace_members where user_id = me order by created_at limit 1;
  if ws is null then
    insert into public.workspaces (name) values ('Personal') returning id into ws;
    insert into public.workspace_members (workspace_id, user_id, role) values (ws, me, 'owner');
  end if;
  return ws;
end $$;

-- ---------- sync bookkeeping ----------

create sequence public.sync_seq;

-- The server's schema version (compared with SYNC_SCHEMA_VERSION in src/shared/sync/tables.ts).
create table public.sync_meta (
  id              integer primary key check (id = 1),
  schema_version  integer not null
);
insert into public.sync_meta (id, schema_version) values (1, 1);

-- Which tables sync_push / sync_pull handle, in push order (parents first), their uid references
-- (column -> table), clock groups (columns that win or lose together) and append-only ones.
create table public.sync_tables (
  name         text primary key,
  ord          integer not null,
  columns      text[] not null,
  refs         jsonb not null default '{}',
  groups       jsonb not null default '{}',
  append_only  boolean not null default false
);

-- ---------- mirror tables ----------

create table public.work_types (
  uid uuid primary key, workspace_id uuid not null references public.workspaces(id),
  name text, color text, sort_order bigint, created_at text,
  field_clocks jsonb not null default '{}', server_seq bigint not null default 0, deleted_at timestamptz, updated_by uuid
);

create table public.tasks (
  uid uuid primary key, workspace_id uuid not null references public.workspaces(id),
  number bigint,
  parent_uid uuid, level text check (level in ('vision','project','milestone','task','microtask')), title text, description text,
  status text, deadline text, priority text, recurrence text, assignee text, daily_minimum bigint, finish_by text,
  work_type_uid uuid, sort_order bigint, created_at text, updated_at text, completed_at text,
  field_clocks jsonb not null default '{}', server_seq bigint not null default 0, deleted_at timestamptz, updated_by uuid
);
create index tasks_parent on public.tasks(parent_uid);

create table public.task_completions (
  uid uuid primary key, workspace_id uuid not null references public.workspaces(id),
  task_uid uuid, occurrence_date text, completed_at text,
  field_clocks jsonb not null default '{}', server_seq bigint not null default 0, deleted_at timestamptz, updated_by uuid
);
-- Completing the same occurrence on two devices logs it once.
create unique index task_completions_once on public.task_completions(workspace_id, task_uid, occurrence_date)
  where deleted_at is null and occurrence_date is not null;

create table public.task_notes (
  uid uuid primary key, workspace_id uuid not null references public.workspaces(id),
  task_uid uuid, created_at text, author text, text text,
  field_clocks jsonb not null default '{}', server_seq bigint not null default 0, deleted_at timestamptz, updated_by uuid
);

create table public.time_categories (
  uid uuid primary key, workspace_id uuid not null references public.workspaces(id),
  client text, name text, task_uid uuid, source text, created_at text,
  field_clocks jsonb not null default '{}', server_seq bigint not null default 0, deleted_at timestamptz, updated_by uuid
);

create table public.time_entries (
  uid uuid primary key, workspace_id uuid not null references public.workspaces(id),
  task_uid uuid, started_at text, ended_at text, note text, source text, work_type_uid uuid, category_uid uuid,
  tags text, billable bigint, import_project text, import_client text, import_task text, import_key text,
  created_at text, updated_at text,
  field_clocks jsonb not null default '{}', server_seq bigint not null default 0, deleted_at timestamptz, updated_by uuid
);

create table public.up_next (
  uid uuid primary key, workspace_id uuid not null references public.workspaces(id),
  task_uid uuid, position bigint, added_at text,
  field_clocks jsonb not null default '{}', server_seq bigint not null default 0, deleted_at timestamptz, updated_by uuid
);

create table public.countdowns (
  uid uuid primary key, workspace_id uuid not null references public.workspaces(id),
  title text, root_uid uuid, target_date text, sort_order bigint, created_at text, updated_at text,
  field_clocks jsonb not null default '{}', server_seq bigint not null default 0, deleted_at timestamptz, updated_by uuid
);

create table public.ideas (
  uid uuid primary key, workspace_id uuid not null references public.workspaces(id),
  title text, body text, status text, project_uid uuid, inbox bigint, task_uid uuid, added_by text, created_at text, updated_at text,
  field_clocks jsonb not null default '{}', server_seq bigint not null default 0, deleted_at timestamptz, updated_by uuid
);

create table public.idea_tags (
  uid uuid primary key, workspace_id uuid not null references public.workspaces(id),
  idea_uid uuid, tag text,
  field_clocks jsonb not null default '{}', server_seq bigint not null default 0, deleted_at timestamptz, updated_by uuid
);

insert into public.sync_tables (name, ord, columns, refs, groups, append_only) values
  ('work_types', 1, '{name,color,sort_order,created_at}', '{}', '{}', false),
  ('tasks', 2,
   '{number,parent_uid,level,title,description,status,deadline,priority,recurrence,assignee,daily_minimum,finish_by,work_type_uid,sort_order,created_at,updated_at,completed_at}',
   '{"parent_uid":"tasks","work_type_uid":"work_types"}',
   -- A move (parent + position) and completion (status + completed_at) each win or lose as a whole.
   '{"parent_uid":"g_move","sort_order":"g_move","status":"g_status","completed_at":"g_status"}', false),
  ('task_completions', 3, '{task_uid,occurrence_date,completed_at}', '{"task_uid":"tasks"}', '{}', true),
  ('task_notes', 4, '{task_uid,created_at,author,text}', '{"task_uid":"tasks"}', '{}', true),
  ('time_categories', 5, '{client,name,task_uid,source,created_at}', '{"task_uid":"tasks"}', '{}', false),
  ('time_entries', 6,
   '{task_uid,started_at,ended_at,note,source,work_type_uid,category_uid,tags,billable,import_project,import_client,import_task,import_key,created_at,updated_at}',
   '{"task_uid":"tasks","work_type_uid":"work_types","category_uid":"time_categories"}', '{}', false),
  ('up_next', 7, '{task_uid,position,added_at}', '{"task_uid":"tasks"}', '{}', false),
  ('countdowns', 8, '{title,root_uid,target_date,sort_order,created_at,updated_at}', '{"root_uid":"tasks"}', '{}', false),
  ('ideas', 9, '{title,body,status,project_uid,inbox,task_uid,added_by,created_at,updated_at}', '{"project_uid":"tasks","task_uid":"tasks"}', '{}', false),
  ('idea_tags', 10, '{idea_uid,tag}', '{"idea_uid":"ideas"}', '{}', false);

-- server_seq on every insert and update: sync_pull hands out rows changed after a device's last pull.
create function public.sync_bump_seq() returns trigger language plpgsql as $$
begin
  new.server_seq := nextval('public.sync_seq');
  return new;
end $$;

-- Notes and the completion log are append-only here too: only the tombstone / bookkeeping may change,
-- and nothing is ever hard-deleted.
create function public.sync_append_only() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception '% is append-only', tg_table_name; end if;
  if (to_jsonb(new) - '{field_clocks,server_seq,deleted_at,updated_by}'::text[])
     is distinct from (to_jsonb(old) - '{field_clocks,server_seq,deleted_at,updated_by}'::text[]) then
    raise exception '% is append-only', tg_table_name;
  end if;
  return new;
end $$;

do $$
declare t text;
begin
  for t in select name from public.sync_tables loop
    execute format('create trigger sync_seq before insert or update on public.%I for each row execute function public.sync_bump_seq()', t);
    execute format('create index %I on public.%I(workspace_id, server_seq)', t || '_seq', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy members_read on public.%I for select to authenticated using (public.is_member(workspace_id))', t);
  end loop;
end $$;
create trigger sync_append_only before update or delete on public.task_notes for each row execute function public.sync_append_only();
create trigger sync_append_only before update or delete on public.task_completions for each row execute function public.sync_append_only();

-- ---------- rules that can break across devices ----------

-- Level rules and no cycles (the server refuses such a move; the device gets the server's row back).
create function public.sync_check_task(u uuid, ws uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  t record;
  p record;
  cur uuid;
  hops integer := 0;
  levels text[] := '{vision,project,milestone,task,microtask}';
begin
  select * into t from public.tasks where uid = u;
  if t.deleted_at is not null then return; end if;
  if t.parent_uid is null then
    if t.level is distinct from 'vision' then raise exception 'a % needs a parent', t.level; end if;
    return;
  end if;
  select * into p from public.tasks where uid = t.parent_uid and workspace_id = ws;
  if p.uid is null or p.deleted_at is not null then raise exception 'the parent is missing or deleted'; end if;
  if array_position(levels, p.level) is distinct from array_position(levels, t.level) - 1 then
    raise exception 'a % can''t be under a %', t.level, p.level;
  end if;
  cur := t.parent_uid;
  while cur is not null loop
    if cur = u then raise exception 'that move would make a cycle'; end if;
    hops := hops + 1;
    if hops > 10 then raise exception 'that move would make a cycle'; end if;
    select parent_uid into cur from public.tasks where uid = cur;
  end loop;
end $$;

-- One running timer per workspace: the earlier one is stopped at the later one's start.
create function public.sync_one_running_timer(ws uuid, h text) returns void
language plpgsql security definer set search_path = public as $$
declare
  latest text;
begin
  select started_at into latest from public.time_entries
    where workspace_id = ws and deleted_at is null and ended_at is null order by started_at collate "C" desc, uid desc limit 1;
  if latest is null then return; end if;
  update public.time_entries
     set ended_at = latest, field_clocks = field_clocks || jsonb_build_object('ended_at', h)
   where workspace_id = ws and deleted_at is null and ended_at is null
     and uid <> (select uid from public.time_entries
                  where workspace_id = ws and deleted_at is null and ended_at is null order by started_at collate "C" desc, uid desc limit 1);
end $$;

-- ---------- the two sync RPCs ----------

-- Apply a device's changes (its outbox, parents first). Each change:
--   { "table", "uid", "op": "upsert" | "delete", "hlc", "values": { column: value, ... } }
-- values use the server's column names (uids for references); unknown keys are ignored. Per column
-- (or clock group) the incoming value is kept only if its HLC is not older than the stored one;
-- delete wins over any later edit; references must point at live rows of the same workspace.
-- Returns one result per change: { uid, table, status: accepted | partial | duplicate | rejected,
-- reason?, lost?: [columns], current?: the server's row }.
-- security definer (clients can't write the tables directly); membership is checked here.
create function public.sync_push(ws uuid, changes jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  ch jsonb;
  results jsonb := '[]';
  meta public.sync_tables;
  tbl text;
  u uuid;
  op text;
  h text;
  vals jsonb;
  cur jsonb;
  refcol text;
  reftbl text;
  live boolean;
  col text;
  ckey text;
  took text[];
  lost text[];
  clocks jsonb;
  dup uuid;
begin
  if me is null or not public.is_member(ws) then
    raise exception 'not a member of this workspace' using errcode = '42501';
  end if;
  for ch in select value from jsonb_array_elements(changes) loop
    tbl := ch->>'table';
    u := null;
    begin
      u := (ch->>'uid')::uuid;
      op := ch->>'op';
      h := ch->>'hlc';
      select * into meta from public.sync_tables where name = tbl;
      if meta.name is null then raise exception 'unknown table %', tbl; end if;
      if h is null or h = '' then raise exception 'missing hlc'; end if;
      vals := (select coalesce(jsonb_object_agg(k, v), '{}') from jsonb_each(coalesce(ch->'values', '{}')) as e(k, v)
                where k = any(meta.columns));
      execute format('select to_jsonb(t) from public.%I t where uid = $1', tbl) into cur using u;
      if cur is not null and (cur->>'workspace_id')::uuid <> ws then raise exception 'that row belongs to another workspace'; end if;

      if op = 'delete' then
        if cur is not null and cur->>'deleted_at' is null then
          execute format('update public.%I set deleted_at = now(), updated_by = $2, field_clocks = field_clocks || jsonb_build_object(''_deleted'', $3::text) where uid = $1', tbl)
            using u, me, h;
        end if;
        results := results || jsonb_build_object('uid', u, 'table', tbl, 'status', 'accepted');
        continue;
      elsif op is distinct from 'upsert' then
        raise exception 'unknown op %', op;
      end if;

      if cur is not null and cur->>'deleted_at' is not null then
        results := results || jsonb_build_object('uid', u, 'table', tbl, 'status', 'rejected', 'reason', 'deleted', 'lost', vals, 'current', cur);
        continue;
      end if;
      for refcol, reftbl in select key, value #>> '{}' from jsonb_each(meta.refs) loop
        if vals ? refcol and vals->>refcol is not null then
          execute format('select deleted_at is null from public.%I where uid = $1 and workspace_id = $2', reftbl)
            into live using (vals->>refcol)::uuid, ws;
          if live is distinct from true then
            raise exception '% points at a missing or deleted row', refcol;
          end if;
        end if;
      end loop;

      if cur is null then
        if tbl = 'task_completions' then
          select uid into dup from public.task_completions
            where workspace_id = ws and task_uid = (vals->>'task_uid')::uuid and occurrence_date = vals->>'occurrence_date' and deleted_at is null;
          if dup is not null then
            results := results || jsonb_build_object('uid', u, 'table', tbl, 'status', 'duplicate', 'current', (select to_jsonb(c) from public.task_completions c where uid = dup));
            continue;
          end if;
        end if;
        clocks := (select coalesce(jsonb_object_agg(coalesce(meta.groups->>k, k), h), '{}') from jsonb_object_keys(vals) as k);
        execute format('insert into public.%I select * from jsonb_populate_record(null::public.%I, $1)', tbl, tbl)
          using vals || jsonb_build_object('uid', u, 'workspace_id', ws, 'field_clocks', clocks, 'updated_by', me);
        took := array(select jsonb_object_keys(vals));
        lost := '{}';
      else
        took := '{}';
        lost := '{}';
        for col in select jsonb_object_keys(vals) loop
          ckey := coalesce(meta.groups->>col, col);
          -- HLC text compares in time order byte by byte (fixed-width parts), hence collate "C".
          if cur->'field_clocks'->>ckey is null or h collate "C" >= (cur->'field_clocks'->>ckey) collate "C" then
            took := took || col;
          else
            lost := lost || col;
          end if;
        end loop;
        if meta.append_only and exists (select 1 from unnest(took) c where vals->c is distinct from cur->c) then
          raise exception '% is append-only', tbl;
        end if;
        if cardinality(took) > 0 and not meta.append_only then
          clocks := (select jsonb_object_agg(coalesce(meta.groups->>c, c), h) from unnest(took) as c);
          execute format('update public.%I set (%s) = (select %s from jsonb_populate_record(null::public.%I, $1)), field_clocks = field_clocks || $2, updated_by = $3 where uid = $4',
                         tbl,
                         (select string_agg(quote_ident(c), ', ') from unnest(took) c),
                         (select string_agg(quote_ident(c), ', ') from unnest(took) c),
                         tbl)
            using vals, clocks, me, u;
        end if;
      end if;

      if tbl = 'tasks' then perform public.sync_check_task(u, ws); end if;
      if tbl = 'time_entries' then perform public.sync_one_running_timer(ws, h); end if;

      if cardinality(lost) > 0 then
        execute format('select to_jsonb(t) from public.%I t where uid = $1', tbl) into cur using u;
        results := results || jsonb_build_object('uid', u, 'table', tbl, 'status', case when cardinality(took) > 0 then 'partial' else 'rejected' end,
                                                 'reason', 'a newer edit is already there', 'lost', to_jsonb(lost), 'current', cur);
      else
        results := results || jsonb_build_object('uid', u, 'table', tbl, 'status', 'accepted');
      end if;
    exception when others then
      -- This change only (its own subtransaction): report it and carry on with the rest.
      if u is not null and tbl is not null and exists (select 1 from public.sync_tables where name = tbl) then
        execute format('select to_jsonb(t) from public.%I t where uid = $1', tbl) into cur using u;
      else
        cur := null;
      end if;
      results := results || jsonb_strip_nulls(jsonb_build_object('uid', u, 'table', tbl, 'status', 'rejected', 'reason', sqlerrm, 'current', cur));
    end;
  end loop;
  return results;
end $$;

-- Rows (including tombstones) changed after `since`, in server_seq order, at most `lim`.
-- Returns { rows: [{ table, seq, row }], next_seq, more }. Security invoker: RLS applies.
create function public.sync_pull(ws uuid, since bigint default 0, lim integer default 500) returns jsonb
language plpgsql stable security invoker set search_path = public as $$
declare
  q text;
  out jsonb;
  n integer;
  last bigint;
begin
  if not public.is_member(ws) then raise exception 'not a member of this workspace' using errcode = '42501'; end if;
  select string_agg(format('select %L as tbl, server_seq as seq, to_jsonb(t) as row from public.%I t where workspace_id = $1 and server_seq > $2', name, name), ' union all ' order by ord)
    into q from public.sync_tables;
  execute format('select coalesce(jsonb_agg(jsonb_build_object(''table'', tbl, ''seq'', seq, ''row'', row) order by seq), ''[]''), count(*), max(seq) from (select * from (%s) x order by seq limit $3) y', q)
    into out, n, last using ws, since, lim + 1;
  if n > lim then
    out := out - lim;
    last := (out->(lim - 1)->>'seq')::bigint;
  end if;
  return jsonb_build_object('rows', out, 'next_seq', coalesce(last, since), 'more', n > lim);
end $$;

-- ---------- RLS + grants: authenticated may read (RLS) and call the RPCs; anon gets nothing ----------

alter table public.workspaces enable row level security;
alter table public.workspace_members enable row level security;
alter table public.sync_meta enable row level security;
alter table public.sync_tables enable row level security;
create policy members_read on public.workspaces for select to authenticated using (public.is_member(id));
create policy own_rows on public.workspace_members for select to authenticated using (user_id = auth.uid());
create policy anyone_signed_in on public.sync_meta for select to authenticated using (true);
create policy anyone_signed_in on public.sync_tables for select to authenticated using (true);

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;
grant usage on schema public to authenticated;
grant select on all tables in schema public to authenticated;
grant execute on function public.is_member(uuid), public.ensure_workspace(), public.sync_push(uuid, jsonb), public.sync_pull(uuid, bigint, integer) to authenticated;
