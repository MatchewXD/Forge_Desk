-- Forge #361: the phone's Watch later tab. The Watch List stays on the PC (it is not a sync mirror
-- table); the PC publishes just what the phone's list needs, and the phone's "Mark watched" taps run on
-- the PC, like the Review tab (20261201000001_review_remote.sql).
--
-- watch_later_snapshots: one row per workspace, written by the PC (watch_later_publish): the Watch
--   later list in Matt's order, each item only { videoId, source, title, channel, durationSeconds,
--   thumbnailUrl, url, savedAt } (no descriptions, summaries or Patreon feed links). pc_seen_at is the
--   PC's heartbeat.
-- watch_later_commands: "Mark watched" taps (watch_later_command). The id is made on the phone, so
--   sending the same tap twice is one command; a second tap for a video that already has one open
--   returns that one. The PC claims queued commands (watch_later_poll: queued -> accepted, each handed
--   out once), runs them through WatchRepository.watchLaterWatched and reports back
--   (watch_later_command_update: accepted -> done / failed). Anything not finished within 7 days
--   expires (the PC may be off for a weekend).
-- Clients may only SELECT (RLS: members of the workspace) and call the functions below. Additive only.

create table public.watch_later_snapshots (
  workspace_id  uuid primary key references public.workspaces(id) on delete cascade,
  items         jsonb not null default '[]',
  published_at  timestamptz,
  pc_seen_at    timestamptz
);

create table public.watch_later_commands (
  id            uuid primary key,
  workspace_id  uuid not null references public.workspaces(id) on delete cascade,
  video_id      text not null check (length(video_id) between 1 and 300),
  kind          text not null check (kind in ('watched')),
  status        text not null default 'queued' check (status in ('queued', 'accepted', 'done', 'failed', 'expired')),
  result        text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  created_by    uuid
);
create index watch_later_commands_open on public.watch_later_commands(workspace_id, status, created_at);
-- At most one open command per video: a double tap never queues two.
create unique index watch_later_commands_one_open on public.watch_later_commands(workspace_id, video_id)
  where status in ('queued', 'accepted');

alter table public.watch_later_snapshots enable row level security;
alter table public.watch_later_commands enable row level security;
create policy members_read on public.watch_later_snapshots for select to authenticated using (public.is_member(workspace_id));
create policy members_read on public.watch_later_commands for select to authenticated using (public.is_member(workspace_id));

-- Commands still open after 7 days expire (called by the functions below; not callable by clients).
create function public.watch_later_expire(ws uuid) returns void
language sql security definer set search_path = public as $$
  update public.watch_later_commands
     set status = 'expired', result = 'Expired: the PC didn''t pick it up within 7 days', updated_at = now()
   where workspace_id = ws and status in ('queued', 'accepted') and created_at < now() - interval '7 days'
$$;

-- The phone: queue a command. Returns the command row (an existing one for a repeated id, or the open
-- command of that video).
create function public.watch_later_command(ws uuid, cmd_id uuid, cmd_video text, cmd_kind text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  c public.watch_later_commands;
begin
  if me is null or not public.is_member(ws) then
    raise exception 'not a member of this workspace' using errcode = '42501';
  end if;
  if cmd_kind is null or cmd_kind not in ('watched') then raise exception 'unknown command %', cmd_kind; end if;
  if coalesce(btrim(cmd_video), '') = '' or length(cmd_video) > 300 then raise exception 'which video?'; end if;
  select * into c from public.watch_later_commands where id = cmd_id;
  if found then
    if c.workspace_id <> ws then raise exception 'that command belongs to another workspace'; end if;
    return to_jsonb(c);
  end if;
  perform public.watch_later_expire(ws);
  select * into c from public.watch_later_commands
   where workspace_id = ws and video_id = cmd_video and status in ('queued', 'accepted')
   order by created_at limit 1;
  if found then return to_jsonb(c); end if;
  begin
    insert into public.watch_later_commands (id, workspace_id, video_id, kind, created_by)
    values (cmd_id, ws, cmd_video, cmd_kind, me)
    returning * into c;
  exception when unique_violation then
    -- Two taps at the same moment: the other one won.
    select * into c from public.watch_later_commands
     where workspace_id = ws and video_id = cmd_video and status in ('queued', 'accepted')
     order by created_at limit 1;
  end;
  return to_jsonb(c);
end $$;

-- The PC: heartbeat, expire old commands, and claim up to `lim` queued ones (queued -> accepted, so
-- each command is handed out exactly once). Returns the claimed commands, oldest first.
create function public.watch_later_poll(ws uuid, lim integer default 20) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  out jsonb;
begin
  if auth.uid() is null or not public.is_member(ws) then
    raise exception 'not a member of this workspace' using errcode = '42501';
  end if;
  perform public.watch_later_expire(ws);
  insert into public.watch_later_snapshots (workspace_id, pc_seen_at) values (ws, now())
    on conflict (workspace_id) do update set pc_seen_at = now();
  with claimed as (
    update public.watch_later_commands
       set status = 'accepted', updated_at = now()
     where id in (select id from public.watch_later_commands
                   where workspace_id = ws and status = 'queued'
                   order by created_at limit greatest(1, least(lim, 50))
                   for update skip locked)
    returning *
  )
  select coalesce(jsonb_agg(to_jsonb(claimed) order by created_at), '[]') into out from claimed;
  return out;
end $$;

-- The PC: report the result. Only an accepted command changes; a finished or expired one is returned
-- as it is.
create function public.watch_later_command_update(ws uuid, cmd_id uuid, cmd_status text, cmd_result text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c public.watch_later_commands;
begin
  if auth.uid() is null or not public.is_member(ws) then
    raise exception 'not a member of this workspace' using errcode = '42501';
  end if;
  if cmd_status is null or cmd_status not in ('done', 'failed') then raise exception 'unknown status %', cmd_status; end if;
  update public.watch_later_commands
     set status = cmd_status, result = left(cmd_result, 2000), updated_at = now()
   where id = cmd_id and workspace_id = ws and status = 'accepted'
  returning * into c;
  if not found then
    select * into c from public.watch_later_commands where id = cmd_id and workspace_id = ws;
    if not found then raise exception 'no such command'; end if;
  end if;
  return to_jsonb(c);
end $$;

-- The PC: replace the workspace's Watch later snapshot (and heartbeat).
create function public.watch_later_publish(ws uuid, items jsonb) returns integer
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or not public.is_member(ws) then
    raise exception 'not a member of this workspace' using errcode = '42501';
  end if;
  if jsonb_typeof(items) is distinct from 'array' then raise exception 'items must be an array'; end if;
  if octet_length(items::text) > 1000000 then raise exception 'the watch later snapshot is too big'; end if;
  insert into public.watch_later_snapshots (workspace_id, items, published_at, pc_seen_at) values (ws, items, now(), now())
    on conflict (workspace_id) do update set items = excluded.items, published_at = now(), pc_seen_at = now();
  return jsonb_array_length(items);
end $$;

-- ---------- grants: authenticated may read (RLS) and call the four functions; anon gets nothing ----------

revoke all on public.watch_later_snapshots, public.watch_later_commands from anon, authenticated;
grant select on public.watch_later_snapshots, public.watch_later_commands to authenticated;
revoke all on function public.watch_later_expire(uuid) from public, anon, authenticated;
revoke all on function public.watch_later_command(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.watch_later_poll(uuid, integer) from public, anon, authenticated;
revoke all on function public.watch_later_command_update(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.watch_later_publish(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.watch_later_command(uuid, uuid, text, text), public.watch_later_poll(uuid, integer),
  public.watch_later_command_update(uuid, uuid, text, text), public.watch_later_publish(uuid, jsonb) to authenticated;
