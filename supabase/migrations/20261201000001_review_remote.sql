-- Forge #358: the phone's Review tab. Review and merge Claude Code's finished work from the phone; the
-- merge itself always runs on the PC.
--
-- review_snapshots: one row per workspace, written by the PC (review_publish): the items in Review with
--   what git knows about their branches (branch name, files with +/- counts, a capped diff per file,
--   the reviewer verdict, the merge-queue state). No repo paths: a project name is enough on the phone.
--   The PC's heartbeat (pc_seen_at) lives here too, so the phone can say "PC offline?".
-- review_commands: Merge / Send back / Retry merge taps from the phone (review_command). The id is made
--   on the phone, so sending the same tap twice is one command; a second Merge for a task that already
--   has one open returns that one. The PC claims queued commands (review_poll: queued -> accepted, each
--   handed out once), runs them through the Review page's own code and reports back
--   (review_command_update: accepted / running -> running / done / failed). Anything not finished
--   within 24 hours expires.
-- Clients may only SELECT (RLS: members of the workspace) and call the functions below. Additive only.

create table public.review_snapshots (
  workspace_id  uuid primary key references public.workspaces(id) on delete cascade,
  items         jsonb not null default '[]',
  published_at  timestamptz,
  pc_seen_at    timestamptz
);

create table public.review_commands (
  id            uuid primary key,
  workspace_id  uuid not null references public.workspaces(id) on delete cascade,
  task_uid      uuid not null,
  kind          text not null check (kind in ('merge', 'send_back', 'retry')),
  note          text,
  status        text not null default 'queued' check (status in ('queued', 'accepted', 'running', 'done', 'failed', 'expired')),
  result        text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  created_by    uuid
);
create index review_commands_open on public.review_commands(workspace_id, status, created_at);
-- At most one open merge (or retry) per task: a second tap can never queue a second merge.
create unique index review_commands_one_merge on public.review_commands(workspace_id, task_uid)
  where kind in ('merge', 'retry') and status in ('queued', 'accepted', 'running');

alter table public.review_snapshots enable row level security;
alter table public.review_commands enable row level security;
create policy members_read on public.review_snapshots for select to authenticated using (public.is_member(workspace_id));
create policy members_read on public.review_commands for select to authenticated using (public.is_member(workspace_id));

-- Commands still open after 24 hours expire (called by the functions below; not callable by clients).
create function public.review_expire(ws uuid) returns void
language sql security definer set search_path = public as $$
  update public.review_commands
     set status = 'expired', result = 'Expired: not finished within 24 hours', updated_at = now()
   where workspace_id = ws and status in ('queued', 'accepted', 'running') and created_at < now() - interval '24 hours'
$$;

-- The phone: queue a command. Returns the command row (an existing one for a repeated id, or the open
-- merge of that task for a second Merge / Retry tap).
create function public.review_command(ws uuid, cmd_id uuid, cmd_task uuid, cmd_kind text, cmd_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  c public.review_commands;
begin
  if me is null or not public.is_member(ws) then
    raise exception 'not a member of this workspace' using errcode = '42501';
  end if;
  if cmd_kind is null or cmd_kind not in ('merge', 'send_back', 'retry') then raise exception 'unknown command %', cmd_kind; end if;
  if cmd_kind = 'send_back' and coalesce(btrim(cmd_note), '') = '' then raise exception 'say what needs changing'; end if;
  if length(coalesce(cmd_note, '')) > 4000 then raise exception 'the note is too long (4000 characters at most)'; end if;
  select * into c from public.review_commands where id = cmd_id;
  if found then
    if c.workspace_id <> ws then raise exception 'that command belongs to another workspace'; end if;
    return to_jsonb(c);
  end if;
  perform public.review_expire(ws);
  if cmd_kind in ('merge', 'retry') then
    select * into c from public.review_commands
     where workspace_id = ws and task_uid = cmd_task and kind in ('merge', 'retry') and status in ('queued', 'accepted', 'running')
     order by created_at limit 1;
    if found then return to_jsonb(c); end if;
  end if;
  begin
    insert into public.review_commands (id, workspace_id, task_uid, kind, note, created_by)
    values (cmd_id, ws, cmd_task, cmd_kind, nullif(btrim(cmd_note), ''), me)
    returning * into c;
  exception when unique_violation then
    -- Two taps at the same moment: the other one won.
    select * into c from public.review_commands
     where workspace_id = ws and task_uid = cmd_task and kind in ('merge', 'retry') and status in ('queued', 'accepted', 'running')
     order by created_at limit 1;
  end;
  return to_jsonb(c);
end $$;

-- The PC: heartbeat, expire old commands, and claim up to `lim` queued ones (queued -> accepted, so
-- each command is handed out exactly once). Returns the claimed commands, oldest first.
create function public.review_poll(ws uuid, lim integer default 10) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  out jsonb;
begin
  if auth.uid() is null or not public.is_member(ws) then
    raise exception 'not a member of this workspace' using errcode = '42501';
  end if;
  perform public.review_expire(ws);
  insert into public.review_snapshots (workspace_id, pc_seen_at) values (ws, now())
    on conflict (workspace_id) do update set pc_seen_at = now();
  with claimed as (
    update public.review_commands
       set status = 'accepted', updated_at = now()
     where id in (select id from public.review_commands
                   where workspace_id = ws and status = 'queued'
                   order by created_at limit greatest(1, least(lim, 50))
                   for update skip locked)
    returning *
  )
  select coalesce(jsonb_agg(to_jsonb(claimed) order by created_at), '[]') into out from claimed;
  return out;
end $$;

-- The PC: report progress / the result. Only an open command (accepted / running) changes; a finished
-- or expired one is returned as it is.
create function public.review_command_update(ws uuid, cmd_id uuid, cmd_status text, cmd_result text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c public.review_commands;
begin
  if auth.uid() is null or not public.is_member(ws) then
    raise exception 'not a member of this workspace' using errcode = '42501';
  end if;
  if cmd_status is null or cmd_status not in ('accepted', 'running', 'done', 'failed') then raise exception 'unknown status %', cmd_status; end if;
  update public.review_commands
     set status = cmd_status, result = left(cmd_result, 2000), updated_at = now()
   where id = cmd_id and workspace_id = ws and status in ('accepted', 'running')
  returning * into c;
  if not found then
    select * into c from public.review_commands where id = cmd_id and workspace_id = ws;
    if not found then raise exception 'no such command'; end if;
  end if;
  return to_jsonb(c);
end $$;

-- The PC: replace the workspace's Review snapshot (and heartbeat).
create function public.review_publish(ws uuid, items jsonb) returns integer
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or not public.is_member(ws) then
    raise exception 'not a member of this workspace' using errcode = '42501';
  end if;
  if jsonb_typeof(items) is distinct from 'array' then raise exception 'items must be an array'; end if;
  if octet_length(items::text) > 4000000 then raise exception 'the review snapshot is too big'; end if;
  insert into public.review_snapshots (workspace_id, items, published_at, pc_seen_at) values (ws, items, now(), now())
    on conflict (workspace_id) do update set items = excluded.items, published_at = now(), pc_seen_at = now();
  return jsonb_array_length(items);
end $$;

-- ---------- grants: authenticated may read (RLS) and call the four functions; anon gets nothing ----------

revoke all on public.review_snapshots, public.review_commands from anon, authenticated;
grant select on public.review_snapshots, public.review_commands to authenticated;
revoke all on function public.review_expire(uuid) from public, anon, authenticated;
revoke all on function public.review_command(uuid, uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.review_poll(uuid, integer) from public, anon, authenticated;
revoke all on function public.review_command_update(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.review_publish(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.review_command(uuid, uuid, uuid, text, text), public.review_poll(uuid, integer),
  public.review_command_update(uuid, uuid, text, text), public.review_publish(uuid, jsonb) to authenticated;
