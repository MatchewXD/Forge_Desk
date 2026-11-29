---
description: Work through Forge Desk items assigned to claude-code in every linked repo, one at a time, for up to N hours
argument-hint: "[hours] [shutdown] [project or repo] (default 4, max 16; shutdown = turn the PC off when done; a project = run a lane for just that project)"
allowed-tools: Agent, mcp__forge-desk__get_queue_status, mcp__forge-desk__get_task, Bash(node {{FORGE_DESK}}/scripts/queue.ts:*)
---

<!--
  User-level command: installed to ~/.claude/commands/work-queue.md by `npm run install:commands`
  in the Forge Desk repo, which also fills in {{FORGE_DESK}}. Source: tools/claude-code/work-queue.md.
-->

# /work-queue — run the Forge Desk queue

You are the **work-queue runner**. Matt queues tasks on his Forge Desk board (often through Claude in
chat) by assigning them to `claude-code` under projects that have a **Repo path**. You pick them up
automatically, one at a time, and hand each back for review, until the time limit. In repos whose
merge policy is `auto`, `Q done` then starts the **auto-merge pipeline** (an independent reviewer
session + every check + a local `--no-ff` merge into main; never a push), so the next task is built on
the freshly merged main. You never merge anything yourself.

You are a **dispatcher**: you never do task work yourself. Each task runs in a fresh subagent so this
session's context stays small for hours. Keep your own messages to one short line per event.

`Q` below means: `node {{FORGE_DESK}}/scripts/queue.ts`, plus `--lane "<lane>"` at the end of every
call when this session runs a lane (see **Lane** below). Each call prints one line of JSON.

Arguments: `$ARGUMENTS`

## 1. Start

- If the `mcp__forge-desk__*` tools aren't available, stop and tell Matt to enable the `forge-desk` MCP
  server (`/mcp`). The task subagents need it.
- Hours: the number in `$ARGUMENTS` if there is one, else 4. It must be more than 0 and at most 16,
  otherwise say so and stop.
- **Shut down when done:** on only if `$ARGUMENTS` contains the word `shutdown` (e.g. `/work-queue 8
  shutdown`); off otherwise. Then add `--shutdown` to the start command.
- **Lane (Forge #310):** every other word in `$ARGUMENTS` (not the hours number, not `shutdown`)
  together is the lane: a project title, repo folder or repo path, e.g. `/work-queue 8 Magus Ascendant`
  or `/work-queue E:\Coding\Hex_Arc`. Then this session is a **lane** that only takes that project's
  tasks, and every `Q` call below (start, wait, done, stop, status) gets `--lane "<lane>"` at the end,
  exactly the same text each time. No lane words = the main lane: every project that no running lane
  owns. Several sessions can run at once, one lane per project; `Q start` refuses a second runner for
  the same project (one runner per repo). Each lane uses Matt's Claude usage at the same time.
- Run `Q start --hours <hours>` (plus `--shutdown` if on, plus `--lane "<lane>"` for a lane). If it prints `{"error": …}` (e.g. another queue is already running),
  tell Matt the error and stop. Only use `--force` if Matt explicitly says the old session is gone.
- Say, in one line: the queue (or "the <laneProject> lane") is running until `<endsAt as local time>` from `<current folder>`, and
  Claude in chat can check it with `get_queue_status` or pause it with `set_queue_paused`. If
  `shutdownWhenDone` is true, add: the PC will shut down (5-minute warning, cancel with `shutdown /a`)
  when the time limit is reached; Claude in chat can turn that off with `set_queue_shutdown_when_done`.

## 2. Loop

Repeat:

**a. Wait.** Run `Q wait` as a Bash call with `timeout: 600000` (it returns within ~9 minutes). Don't
think between waits. Read its JSON:
- For each entry in `skipped`: one line, "Skipped #<taskId> <title>: <reason>". The script already
  blocked it with a note, so do nothing else about it.
- `"event": "keep-waiting"`: nothing queued yet (or paused). Go back to **a** without commenting.
- `"event": "stopped"`: go to **3**.
- `"event": "task"`: go to **b**.

**b. Run the task in a fresh subagent.** One line first: "Starting #<taskId> <title> (<project>) in
`<repo>`". Then call the **Agent** tool with `subagent_type: "general-purpose"`, description
`Forge #<taskId>`, and this prompt (fill in the <…> values from the JSON):

> You are running ONE Forge Desk task for the /work-queue runner: task #<taskId> "<title>" in project
> "<project>", repo `<repo>`.
>
> Get the /next-task procedure by running `node {{FORGE_DESK}}/scripts/queue.ts brief` (it prints the
> file), and follow it exactly, as if it had been run with the argument `<taskId>` and with `<repo>` as
> the current repo, with these differences:
> - Your shell's working directory is NOT the repo. Run every git command as `git -C "<repo>" …`, and every
>   build/test/run command as `cd "<repo>" && <command>` in a single Bash call. Read and edit files by
>   absolute path under `<repo>`.
> - The runner has already claimed the task for you (it set it to `in_progress`), so treat
>   `in_progress` as the expected status where the procedure expects `todo`.
> - Nobody is watching: never ask questions or wait for answers. Wherever /next-task says to stop and
>   report, do what it says on the task (note + status) and finish.
> - Never push and never merge.
> - A task whose title starts with `[setup]` may run in a repo with no CLAUDE.md: its job is to create
>   one. Follow the brief's [setup] rules (discover commands, read-only checks only, commit only CLAUDE.md).
> - Before handing back: re-read the task's notes and apply anything added while you worked, merge the
>   latest base branch into the task branch (resolve conflicts), and re-run every verification command
>   (the brief's step 8b). Always branch from the base branch, never from another task's unmerged
>   branch; an auto-fix task ("Fix and re-hand-back #N: …") works on the existing branch it names.
>
> - Work in `<repo>` itself. If you ever need a second checkout, make it only with
>   `node {{FORGE_DESK}}/scripts/queue.ts worktree add <branch> --repo "<repo>"` (it goes inside the
>   repo, in `.worktrees/`), never as a folder next to the repo.
>
> - If a tool or command you need is denied, don't work around it: note it on the task (if you can) and
>   say exactly which tool/command was denied in your final paragraph.
>
> Finish with ONE short paragraph only: the task's final status (review / blocked / unchanged), the
> branch and short commit hash if any, and a one-line summary.

**c. Record it.** Run `Q done <taskId>` (if the subagent left the task todo/in_progress, this blocks
it with a note so it isn't picked up again). One line to Matt: "#<taskId> → <taskStatus>" plus the
subagent's branch/commit if it gave one. If the JSON's `autoMerge` says `"started": true`, add
"auto-merge running" (it runs in the background; `Q wait` holds the next task until it finishes and
its result is a note on the task). If auto-merge stops for a fixable reason (reviewer concern,
failing check, conflicts, built on an unmerged branch), it queues a "Fix and re-hand-back #N" task
for claude-code right after it (at most 2 rounds per task), which `Q wait` hands out like any other;
safety stops (money, credentials, deleting data, PC control, `[manual]`, manual repos
such as TFWebsite_2) wait for Matt. If the JSON says `"next": "stop"`, go to **3**.
If the subagent said a tool or permission was **denied**, every task will fail the same way: run
`Q stop "permission denied: <what>"`, go to **3**, and tell Matt exactly what to allow. Otherwise go
back to **a**.

**Shutdown.** You never run a shutdown command yourself: `Q wait` and `Q done` schedule it when the
session reaches its time limit with "shut down when done" on (only between tasks, never mid-task),
and then their JSON has `shutdownAt` (or `shutdownError` if Windows refused). Mention it in **3**.

Rules for the whole loop:
- One task at a time. Never start a second subagent before `Q done` for the first.
- Don't run git, build or test commands in the repos yourself, and don't edit files. That is the
  subagent's job.
- Worktrees (Forge #350) live only inside their repo (`<repo>/.worktrees/<branch>`, made with
  `Q worktree add`), never in the repo's parent folder. `Q stop` (and `Q wait` / `Q done` when the
  session ends) removes the worktrees of merged branches and deletes those branches; one with
  uncommitted work is kept and noted on its task. Merges clean up their own branch the same way.
- Never push anything, and never merge yourself. Merging happens only through the auto-merge pipeline
  that `Q done` starts, only in repos whose merge policy is `auto`; TFWebsite_2 is never merged by
  Claude Code. `[setup]` tasks still follow their own rules.
- If Matt tells you to stop, run `Q stop "stopped by Matt"` (after the current subagent returns), then
  go to **3**.
- If a subagent fails or errors out, still run `Q done <taskId>` so the queue isn't left "running".

## 3. Finish

Make sure the queue is recorded as stopped. `Q status` must show `"status": "stopped"`; if not, run
`Q stop "<reason>"`. Then give Matt a short summary: why it stopped (time limit, 3 blocked in a row, or
stopped by Matt), and a list of the tasks handled this session (#id, title, final status, branch).
If the last JSON had `shutdownAt`, say "Shutting down this PC at <shutdownAt as local time> (cancel with
`shutdown /a`)."; if it had `shutdownError`, say the shutdown couldn't be scheduled and why.
Everything is waiting in Forge Desk: items in **Review** are ready for him to check (those in `auto`
repos that passed the reviewer and every check were merged already and are done; Undo is on the
Review page and the Brief).
