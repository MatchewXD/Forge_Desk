---
description: Work through Forge Desk items assigned to claude-code in every linked repo, one at a time, for up to N hours
argument-hint: "[hours] (default 4, max 16)"
allowed-tools: Agent, mcp__forge-desk__get_queue_status, mcp__forge-desk__get_task, Bash(node {{FORGE_DESK}}/scripts/queue.ts:*)
---

<!--
  User-level command: installed to ~/.claude/commands/work-queue.md by `npm run install:commands`
  in the Forge Desk repo, which also fills in {{FORGE_DESK}}. Source: tools/claude-code/work-queue.md.
-->

# /work-queue — run the Forge Desk queue

You are the **work-queue runner**. Matt queues tasks on his Forge Desk board (often through Claude in
chat) by assigning them to `claude-code` under projects that have a **Repo path**. You pick them up
automatically, one at a time, and hand each back for review, until the time limit.

You are a **dispatcher**: you never do task work yourself. Each task runs in a fresh subagent so this
session's context stays small for hours. Keep your own messages to one short line per event.

`Q` below means: `node {{FORGE_DESK}}/scripts/queue.ts`. Each call prints one line of JSON.

Arguments: `$ARGUMENTS`

## 1. Start

- If the `mcp__forge-desk__*` tools aren't available, stop and tell Matt to enable the `forge-desk` MCP
  server (`/mcp`). The task subagents need it.
- Hours: `$ARGUMENTS` if it's a number, else 4. It must be more than 0 and at most 16, otherwise say so
  and stop.
- Run `Q start --hours <hours>`. If it prints `{"error": …}` (e.g. another queue is already running),
  tell Matt the error and stop. Only use `--force` if Matt explicitly says the old session is gone.
- Say, in one line: the queue is running until `<endsAt as local time>` from `<current folder>`, and
  Claude in chat can check it with `get_queue_status` or pause it with `set_queue_paused`.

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
> - Nobody is watching: never ask questions or wait for answers. Wherever /next-task says to stop and
>   report, do what it says on the task (note + status) and finish.
> - Never push and never merge.
> - A task whose title starts with `[setup]` may run in a repo with no CLAUDE.md: its job is to create
>   one. Follow the brief's [setup] rules (discover commands, read-only checks only, commit only CLAUDE.md).
>
> - If a tool or command you need is denied, don't work around it: note it on the task (if you can) and
>   say exactly which tool/command was denied in your final paragraph.
>
> Finish with ONE short paragraph only: the task's final status (review / blocked / unchanged), the
> branch and short commit hash if any, and a one-line summary.

**c. Record it.** Run `Q done <taskId>` (if the subagent left the task todo/in_progress, this blocks
it with a note so it isn't picked up again). One line to Matt: "#<taskId> → <taskStatus>" plus the
subagent's branch/commit if it gave one. If the JSON says `"next": "stop"`, go to **3**.
If the subagent said a tool or permission was **denied**, every task will fail the same way: run
`Q stop "permission denied: <what>"`, go to **3**, and tell Matt exactly what to allow. Otherwise go
back to **a**.

Rules for the whole loop:
- One task at a time. Never start a second subagent before `Q done` for the first.
- Don't run git, build or test commands in the repos yourself, and don't edit files. That is the
  subagent's job.
- Never push or merge anything.
- If Matt tells you to stop, run `Q stop "stopped by Matt"` (after the current subagent returns), then
  go to **3**.
- If a subagent fails or errors out, still run `Q done <taskId>` so the queue isn't left "running".

## 3. Finish

Make sure the queue is recorded as stopped. `Q status` must show `"status": "stopped"`; if not, run
`Q stop "<reason>"`. Then give Matt a short summary: why it stopped (time limit, 3 blocked in a row, or
stopped by Matt), and a list of the tasks handled this session (#id, title, final status, branch).
Everything is waiting in Forge Desk: items in **Review** are ready for him to check.
