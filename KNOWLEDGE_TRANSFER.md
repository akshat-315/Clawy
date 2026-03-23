# Clawy — Knowledge Transfer

> **Night Shift Claude**: An automated overnight research assistant that takes tasks via Telegram, runs Claude Code against your codebases while you sleep, and saves structured findings to your Obsidian vault.

---

## Table of Contents

1. [What Clawy Does](#what-clawy-does)
2. [Architecture Overview](#architecture-overview)
3. [File-by-File Walkthrough](#file-by-file-walkthrough)
4. [Data Model](#data-model)
5. [Task Lifecycle](#task-lifecycle)
6. [Message Protocol](#message-protocol)
7. [Rate Limit Strategy](#rate-limit-strategy)
8. [Multi-Night Continuity](#multi-night-continuity)
9. [Multi-Repo Support](#multi-repo-support)
10. [Output Format](#output-format)
11. [Configuration Reference](#configuration-reference)
12. [Deployment](#deployment)
13. [Failure Modes & Recovery](#failure-modes--recovery)

---

## What Clawy Does

Clawy is a long-running Node.js process that:

1. **At midnight** — sends you a Telegram message asking what to research.
2. **When you reply** — spawns `claude --print` (Claude Code's non-interactive mode) against your codebase, with the task you described.
3. **While Claude runs** — sends you status updates via Telegram (pulling repo, running, hit rate limit, etc.).
4. **When Claude finishes** — writes the research output as an Obsidian-compatible markdown file with YAML frontmatter, git-commits it to your vault, and sends you a completion notification.
5. **If rate-limited** — sleeps until the limit resets, then resumes automatically (up to 3 retries).
6. **At 8am** — sends a morning summary of everything it did overnight.
7. **Multi-night** — if you say "continue", it loads the previous session's findings into context so Claude can build on them instead of starting fresh.

It's a single-user tool — only your Telegram user ID is allowed to interact with the bot.

---

## Architecture Overview

```
┌─────────────┐     Telegram      ┌──────────────┐
│  Your Phone │ ◄──────────────► │  telegram.ts  │  grammy bot + cron
│             │     messages      │              │
└─────────────┘                   └──────┬───────┘
                                         │
                                         │ parseMessage → executeTask
                                         ▼
                                  ┌──────────────┐
                                  │orchestrator.ts│  task lifecycle manager
                                  └──┬───┬───┬───┘
                                     │   │   │
                          ┌──────────┘   │   └──────────┐
                          ▼              ▼              ▼
                   ┌───────────┐  ┌──────────┐  ┌───────────┐
                   │ runner.ts │  │  db.ts   │  │ writer.ts │
                   │           │  │          │  │           │
                   │ spawns    │  │ SQLite   │  │ Obsidian  │
                   │ claude    │  │ tasks &  │  │ markdown  │
                   │ --print   │  │ runs     │  │ + git     │
                   └───────────┘  └──────────┘  └───────────┘
                        │
                        │ child_process.spawn
                        ▼
                   ┌───────────┐
                   │Claude Code│  runs against your work repo(s)
                   │  (CLI)    │
                   └───────────┘
```

**Key design decisions:**
- **Single-process, single-task**: Only one Claude instance runs at a time. Additional tasks are queued in SQLite and executed sequentially.
- **No web server**: Uses Telegram long-polling (not webhooks), so no ports to expose.
- **Crash recovery**: On startup, marks orphaned "running" tasks as failed and picks up any queued tasks left from a previous process.
- **Separation of concerns**: `telegram.ts` handles I/O, `orchestrator.ts` handles logic, `runner.ts` handles the Claude subprocess, `writer.ts` handles file output, `db.ts` handles persistence.

---

## File-by-File Walkthrough

### `src/index.ts` (4 lines)

The entry point. Does three things in order:
1. Imports `config.ts` — this triggers env var validation. If any required var is missing, the process crashes here with a clear error.
2. Imports `db.ts` — this triggers SQLite database creation (tables, WAL mode, etc.).
3. Calls `startBot()` from `telegram.ts` — starts the Telegram long-poll loop and cron schedules.

That's it. All real logic lives in the other modules.

---

### `src/config.ts` — Configuration & Validation

**What it does:** Reads `.env` (via `dotenv`), structures it into a typed `CONFIG` object, validates required vars, and exports repo-lookup helpers.

**Key sections:**

**`parseWorkRepos()`** (lines 9-28): Supports two formats:
- `WORK_REPOS='{"backend":"/path","frontend":"/path"}'` — JSON map for multi-repo setups.
- `WORK_REPO_PATH="/path"` — legacy single-repo mode, stored as `{default: path}`.

**`parseExtraArgs()`** (lines 30-34): Splits `CLAUDE_EXTRA_ARGS` by whitespace. Lets you pass arbitrary flags to `claude --print` (e.g., `--thinking-budget-tokens 5000`).

**`CONFIG` object** (lines 38-62): Frozen structure with four sections:
- `telegram` — bot token + authorized user ID.
- `paths` — repo map, vault path, output directory name, SQLite DB path.
- `schedule` — cron expressions for nightly prompt (default midnight) and morning summary (default 8am), plus the "give up" cutoff hour for rate limit waits (default 7am).
- `claude` — model override, max agentic turns (default 50), per-task timeout (default 2h), extra CLI args, max rate-limit retries (default 3).

**Validation** (lines 64-80): Crashes with a named error if any required env var is missing or if no work repos are configured.

**`getRepoPath(name?)`** (lines 85-90): Resolves a repo name to its filesystem path. Fallback chain: exact match → default repo → first repo in the map.

**`getRepoNames()`** (lines 93-95): Returns all configured repo names (used by telegram for `/repos` command and nightly prompt).

---

### `src/db.ts` — SQLite Persistence Layer

**What it does:** Manages the `tasks` and `runs` tables using `better-sqlite3` (synchronous SQLite).

**Setup** (lines 37-72):
- Creates `data/` directory if needed.
- Opens the DB with WAL mode (better concurrency) and foreign keys.
- `CREATE TABLE IF NOT EXISTS` — safe for repeated startups.

**Schema:**

**`tasks` table** — one row per task submission:
| Column | Purpose |
|---|---|
| `id` | Auto-increment PK |
| `thread_id` | Slug derived from description — groups multi-night sessions |
| `description` | The raw task text from the user |
| `status` | `queued` → `running` → `completed`/`partial`/`failed` |
| `priority` | 0-9, higher = run first (from `#p1` syntax) |
| `session_number` | Which night this is for a given thread (1, 2, 3...) |
| `output_file` | Absolute path to the markdown file in the vault |
| `tokens_used` | Total tokens consumed |
| `error` | Error message if something went wrong |

**`runs` table** — one row per Claude invocation (a task can have multiple runs if it gets rate-limited and retried):
| Column | Purpose |
|---|---|
| `task_id` | FK to tasks |
| `output` | First 10k chars of Claude's output (for DB-level debugging) |
| `checkpoint` | Reserved for future use (mid-run checkpointing) |

**Prepared statements** (lines 76-107): Pre-compiled for performance. Notable ones:
- `nextQueued` — picks the highest-priority, oldest queued task.
- `tonightsTasks` — anything created today OR started since yesterday (covers the overnight window).
- `threadHistory` — all completed/partial tasks for a thread, ordered by session number (used for multi-night context loading).
- `latestThread` — fuzzy-finds a thread by `LIKE %search%` (used for `"continue: auth stuff"` messages).

**`recoverStaleTasks()`** (lines 162-168): Called once at startup. Any tasks left in `running` status must have died with the previous process — marks them `failed` with error "Process restarted".

**`updateTask()` / `updateRun()`**: Generic partial-update helpers — build a dynamic `SET` clause from whatever keys you pass. This avoids having 10 different update functions.

---

### `src/runner.ts` — Claude Code Subprocess

**What it does:** Spawns `claude --print` as a child process, pipes the prompt via stdin, captures JSON output, and detects rate limits.

**`buildPrompt(task, previousContext?)`** (lines 27-57): Constructs the system prompt. Key parts:
- Rules block: be thorough, use file:line references, markdown output, read-only.
- If `previousContext` is provided (multi-night), injects it with instructions to build on — not repeat — the prior findings.
- Ends with `TASK: <description>`.

**`runClaude(prompt, cwd?)`** (lines 68-145): The core subprocess runner.

The spawn command is effectively:
```bash
claude --print --output-format json --max-turns 50 --dangerously-skip-permissions [--model X] [extra args...]
```

- `--print` — non-interactive mode, output to stdout.
- `--output-format json` — wraps the response in `{result, usage, cost_usd}`.
- `--dangerously-skip-permissions` — no interactive permission prompts (since there's no terminal).
- `cwd` — set to the target work repo so Claude can read its files.
- `FORCE_COLOR=0` — disables ANSI color codes in output (cleaner JSON parsing).
- Prompt goes to stdin (not as a CLI arg) to avoid shell escaping issues with long prompts.

**Output parsing** (lines 103-121): Tries to JSON.parse stdout. If that works, extracts `result` (the markdown) and `usage.total_tokens`. If JSON fails (partial output, error message), falls back to raw stdout.

**Token estimation** (line 116-117): If the JSON envelope has `cost_usd` but no `total_tokens`, does a rough estimate: `cost / 3 * 1M`. This assumes ~$3/M tokens which is ballpark for Opus.

**`ClaudeResult`** (lines 10-18): Every run produces this struct:
- `success` — true only if exit code 0, not rate-limited, and output is non-empty.
- `output` — the research markdown.
- `rateLimited` — true if any rate-limit pattern was detected.
- `resetTime` — when the limit resets (if parseable).
- `raw` — full stdout+stderr for debugging.

**Rate limit detection** (lines 150-162): Scans combined stdout+stderr for 7 regex patterns (`rate limit`, `429`, `too many requests`, etc.). Intentionally broad — better to false-positive (wait unnecessarily) than false-negative (lose output).

**`parseResetTime(text)`** (lines 171-193): Tries three formats:
1. Relative: `"resets in 3 hours"` → now + 3h.
2. Absolute: `"resets at 05:30"` → today at 05:30 (or tomorrow if that's past).
3. ISO: `"2026-03-24T03:30:00"` → direct parse.

Returns `null` if none match — the orchestrator treats unknown reset times as "give up".

---

### `src/orchestrator.ts` — The Brain

**What it does:** Manages the full lifecycle of a task from Telegram message to vault output. This is where the interesting logic lives.

**`parseMessage(text)`** (lines 65-110): Turns raw Telegram text into a structured `TaskInput`. Parsing order:

1. **Repo prefix**: `"in backend: research auth"` → extracts `repo="backend"`, continues parsing `"research auth"`. Only matches if the repo name is in the configured list (avoids false matches on messages that happen to start with "in").

2. **Continuation**: `"continue"` → finds the most recent partial task from tonight. `"continue: auth stuff"` → fuzzy-searches thread IDs for "auth-stuff". Returns the original description + thread ID so Claude picks up where it left off.

3. **Priority**: `"#p1 investigate caching"` → extracts priority 1, strips the tag.

4. **Default**: Everything else → new task, priority 0, thread ID = slugified description.

**`executeTask(input, onStatus)`** (lines 121-158): The public entry point. Responsibilities:
- **Mutex**: Uses a `running` boolean lock. If a task is already running, queues the new one in SQLite and returns immediately with status "Queued".
- **Queue drain**: In the `finally` block, checks for the next queued task and fires it off (fire-and-forget via `.catch(console.error)`). This creates a sequential execution chain.

**`_run(input, onStatus)`** (lines 181-285): The actual execution. Step by step:

1. **Resolve thread**: Compute `threadId` (slug), look up history (previous sessions), determine `sessionNumber`.
2. **Resolve repo**: `getRepoPath(input.repo)` → filesystem path.
3. **Queue in DB**: Insert a task row with status `queued`.
4. **Pull repo**: `git pull --ff-only` on the work repo.
5. **Mark running**: Update status in DB, create a `runs` row.
6. **Load context**: If this thread has previous sessions, read their output files and concatenate (capped at 50k chars — if over, only the latest session is used).
7. **Run Claude in a retry loop** (lines 217-245):
   ```
   while (true) {
     run claude
     if not rate limited → break
     if max retries hit → break
     if can wait for reset → sleep, then continue loop
     else → break
   }
   ```
   On retry, partial output from the previous run is fed back as context so Claude continues from where it stopped.
8. **Determine status**: `completed` if Claude succeeded, `partial` if there's output but Claude didn't finish cleanly, `failed` if no output at all.
9. **Write to vault**: Markdown file with frontmatter → git add → git commit → git push (push is best-effort).
10. **Update DB**: Final status, timestamps, token count, error.

**`recoverPendingTasks(onStatus)`** (lines 163-177): Called once at startup. Marks orphaned "running" tasks as failed, then picks up any queued tasks from a previous process lifetime.

**`maybeWaitForReset(result, onStatus)`** (lines 322-350): Decides whether to sleep until rate limit reset:
- Computes a cutoff time (default 7am). If the reset time is before the cutoff → sleeps (with 1min buffer), returns `true`.
- If reset time is after cutoff or unknown → returns `false` (give up, save what we have).
- The cutoff prevents clawy from sleeping into the morning when you're awake and might want to use Claude yourself.

**`formatMorningSummary()`** (lines 355-381): Builds a human-readable Telegram message:
```
Good morning. Night shift: 2/3 tasks completed.

✅ research the auth flow
   completed · 45,000 tokens
🔶 investigate caching layer
   partial · 30,000 tokens · session 2
❌ analyze test coverage
   failed
   ⚠️ Exit code 1

Reply "continue" to resume partial tasks tonight.
```

---

### `src/telegram.ts` — Telegram Interface

**What it does:** grammy bot + node-cron scheduling. Handles all user-facing I/O.

**Auth guard** (lines 31-34): Middleware that silently drops messages from any user ID that doesn't match `CONFIG.telegram.userId`. No error response — the bot is invisible to unauthorized users.

**Commands:**
- `/status` — shows tonight's tasks or "A task is currently running".
- `/history` — last 10 tasks with status icons.
- `/repos` — lists configured repos with "(default)" marker, plus usage hint.

**Message handler** (lines 86-131): The main flow:
1. Reject unrecognized `/commands`.
2. `parseMessage(text)` → `TaskInput`.
3. Reject descriptions under 3 chars.
4. Reply with acknowledgment (includes repo label if specified).
5. Call `executeTask(input, sendStatus)` — the `sendStatus` callback sends intermediate Telegram messages (pulling, running, rate limited, saved).
6. Send final completion notification with status icon, token count, and any errors.

**Cron jobs:**
- `scheduleNightlyPrompt()` — fires at `PROMPT_CRON` (default midnight). If multiple repos are configured, the message lists them with usage instructions.
- `scheduleMorningSummary()` — fires at `MORNING_CRON` (default 8am). Calls `formatMorningSummary()` and sends it.

**`startBot()`** (lines 170-202): Ties everything together:
1. Register cron jobs.
2. Start grammy long-polling.
3. On start: log config, call `recoverPendingTasks()`.
4. Register SIGINT/SIGTERM handlers for graceful shutdown.

---

### `src/writer.ts` — File Output & Git

**What it does:** Writes research output as Obsidian-compatible markdown, then git-commits it.

**`writeResearch(opts)`** (lines 55-98): Two paths:
- **New file** (session 1 or overwrite): Creates full markdown with YAML frontmatter (`title`, `thread_id`, `sessions`, `created`, `status`, `tokens_used`, `source: clawy`).
- **Continuation** (session N, file exists): Reads existing file, patches frontmatter fields (session count, date, status) via regex replace, appends a new `## Session N — date` section.

**`commitAndPush(filepath, message)`** (lines 103-125): Runs in the Obsidian vault:
1. `git add <relative-path>` — only stages the specific file.
2. `git commit -m "clawy: <title> (Session N)"`.
3. `git push` — best-effort, 30s timeout. Failure is logged but doesn't fail the task.

**`pullWorkRepo(repoPath)`** (lines 128-140): `git pull --ff-only` on the work repo before Claude starts. Fails gracefully (logs error, returns false).

**`slugify(text)` / `sanitizeFilename(name)`**: Utility functions used by the orchestrator and writer. `slugify` produces thread IDs (`"research the auth flow"` → `"research-the-auth-flow"`). `sanitizeFilename` strips characters invalid on Windows/Mac filesystems.

---

## Data Model

```
tasks (1) ←──── (N) runs
  │
  │ thread_id groups multi-night sessions
  │
  ├── Session 1: "research auth flow"      → auth-flow.md (created)
  ├── Session 2: "continue: auth flow"     → auth-flow.md (appended)
  └── Session 3: "continue"               → auth-flow.md (appended)
```

**Thread continuity** is managed by `thread_id` (a slug). When the user says "continue", the system finds the most recent task with a matching thread_id, loads its output file, and feeds it as context to Claude.

**Tasks vs Runs**: A task represents a user request. A run represents a single Claude invocation. Usually 1:1, but if rate-limited and retried, one task can span multiple logical runs (though currently only one `runs` row is created per task — the retry loop just re-uses the same run).

---

## Task Lifecycle

```
                User sends message
                       │
                       ▼
                 parseMessage()
                       │
                       ▼
              ┌─ executeTask() ─┐
              │                 │
         busy?│            not busy
              │                 │
              ▼                 ▼
         Queue in DB      ┌─ _run() ───────────────────────────────────┐
         (status:queued)  │                                            │
              │           │  1. queueTask() → status: queued           │
              │           │  2. pullWorkRepo()                         │
              │           │  3. updateTask() → status: running         │
              │           │  4. loadPreviousContext()                   │
              │           │  5. ┌─ retry loop ──────────────┐          │
              │           │     │  runClaude()               │          │
              │           │     │  if rate-limited:          │          │
              │           │     │    wait for reset          │          │
              │           │     │    retry (up to 3x)        │          │
              │           │     └────────────────────────────┘          │
              │           │  6. Determine status                       │
              │           │  7. writeResearch() + commitAndPush()      │
              │           │  8. updateTask() → status: completed/      │
              │           │                    partial/failed           │
              │           └────────────────────────────────────────────┘
              │                 │
              │                 ▼
              │           Check queue → pick next → executeTask()
              │                 │
              └─────────────────┘
```

---

## Message Protocol

Messages you can send to the bot:

| Message | Effect |
|---|---|
| `research the auth flow` | New task, default repo, priority 0 |
| `#p1 investigate caching` | New task, priority 1 (runs before p0) |
| `in backend: research auth` | New task targeting the "backend" repo |
| `in frontend: #p2 fix nav` | Priority 2 task targeting "frontend" repo |
| `continue` | Resume the most recent partial task from tonight |
| `continue: auth` | Resume the thread whose slug matches "auth" |
| `in backend: continue` | Continue, but run against the backend repo |
| `/status` | Show tonight's task statuses |
| `/history` | Show last 10 tasks with icons |
| `/repos` | List available repos |

---

## Rate Limit Strategy

The rate limit handling is designed for overnight usage where the process can afford to sleep for hours:

1. **Detection**: After every Claude run, stdout+stderr are scanned for 7 regex patterns (429, rate limit, usage limit, etc.).
2. **Reset time parsing**: Tries relative ("resets in 3 hours"), absolute ("resets at 05:30"), and ISO timestamp formats.
3. **Wait-or-stop decision**: If reset time is before the cutoff hour (default 7am) → sleep until reset + 1min buffer. If after cutoff or unknown → stop, save partial results.
4. **Retry loop**: Up to `MAX_RATE_LIMIT_RETRIES` (default 3) attempts. Each retry feeds partial output back as context.
5. **Pre-existing rate limit**: If you send a task while already rate-limited, Claude will fail immediately. The same detection + wait logic kicks in — it sleeps until reset, then runs the full task. You'll get a Telegram message like "Rate limit resets at 3:30 AM — waiting 180 min..."

---

## Multi-Night Continuity

When you say "continue" or "continue: <topic>":

1. `parseMessage` looks up the `thread_id` in the DB.
2. `_run` calls `getThreadHistory(threadId)` → all previous completed/partial tasks for this thread, ordered by session.
3. `loadPreviousContext` reads the output files from those sessions, strips YAML frontmatter, and concatenates them with `---` separators.
4. If total context exceeds 50k characters, only the most recent session is used (prevents prompt from getting too large).
5. The context is injected into the prompt with: *"PREVIOUS RESEARCH — build on this, don't repeat it."*
6. `writeResearch` appends a new `## Session N` section to the existing file and patches the frontmatter.

---

## Multi-Repo Support

Configure repos via `WORK_REPOS` env var (JSON):
```bash
WORK_REPOS='{"backend":"/home/akshat/projects/api","frontend":"/home/akshat/projects/web","infra":"/home/akshat/projects/terraform"}'
DEFAULT_REPO=backend
```

Or keep it simple with a single repo:
```bash
WORK_REPO_PATH=/home/akshat/projects/myapp
```

When a task targets a specific repo:
- `parseMessage` extracts the repo name from `"in <repo>: <task>"`.
- `_run` calls `getRepoPath(input.repo)` to resolve the filesystem path.
- `pullWorkRepo(repoPath)` pulls that specific repo.
- `runClaude(prompt, repoPath)` sets `cwd` to that repo so Claude sees its files.

The Obsidian output always goes to the same vault regardless of which repo was researched.

---

## Output Format

Files are written to `<OBSIDIAN_VAULT_PATH>/50 - Claude/<sanitized-title>.md`:

```markdown
---
title: "research the auth flow"
thread_id: research-the-auth-flow
sessions: 2
created: 2026-03-23
last_updated: 2026-03-24
status: completed
tokens_used: 45000
source: clawy
---

# research the auth flow

## Session 1 — 2026-03-23

<Claude's research output>

---

## Session 2 — 2026-03-24

<Claude's continued research>
```

The YAML frontmatter is Obsidian-compatible — you can use Dataview to query all clawy research:
```dataview
TABLE status, sessions, tokens_used
FROM "50 - Claude"
WHERE source = "clawy"
SORT last_updated DESC
```

---

## Configuration Reference

| Env Var | Required | Default | Description |
|---|---|---|---|
| `TELEGRAM_BOT_TOKEN` | Yes | — | From @BotFather |
| `TELEGRAM_USER_ID` | Yes | — | Your numeric Telegram ID |
| `OBSIDIAN_VAULT_PATH` | Yes | — | Absolute path to your Obsidian vault (must be a git repo) |
| `WORK_REPO_PATH` | One of these | — | Single repo path (legacy) |
| `WORK_REPOS` | One of these | — | JSON map: `{"name": "/path", ...}` |
| `DEFAULT_REPO` | No | `default` | Which repo to use when none specified |
| `CLAUDE_MODEL` | No | CLI default | Model ID (e.g., `claude-opus-4-6`) |
| `CLAUDE_EXTRA_ARGS` | No | — | Extra flags for `claude --print` (space-separated) |
| `CLAUDE_MAX_TURNS` | No | `50` | Max agentic turns per run |
| `TASK_TIMEOUT_MS` | No | `7200000` | Per-task timeout (2h) |
| `MAX_RATE_LIMIT_RETRIES` | No | `3` | Max times to wait + retry on rate limit |
| `PROMPT_CRON` | No | `0 0 * * *` | When to send the nightly prompt |
| `MORNING_CRON` | No | `0 8 * * *` | When to send the morning summary |
| `LIMIT_CUTOFF_HOUR` | No | `7` | Stop waiting for rate limits after this hour |

---

## Deployment

### Local (development)
```bash
cp .env.example .env   # fill in your values
npm install
npm run dev             # tsx — no build step, auto-reloads
```

### VPS with systemd (recommended)
```bash
# Build
npm run build

# Install service
sudo cp clawy.service /etc/systemd/system/
# Edit the service file: set User, WorkingDirectory, EnvironmentFile
sudo systemctl daemon-reload
sudo systemctl enable --now clawy

# Logs
journalctl -u clawy -f

# Restart after code changes
npm run build && sudo systemctl restart clawy
```

The systemd service:
- Auto-starts on boot (`WantedBy=multi-user.target`).
- Restarts on crash after 10s (`Restart=on-failure`).
- Loads env from the `.env` file (`EnvironmentFile`).
- **Survives SSH disconnect** — this is the answer to "will it persist if I close SSH?"

### VPS with tmux (quick & dirty)
```bash
tmux new -s clawy
npm run build && npm start
# Ctrl+B, D to detach
# tmux attach -t clawy to reconnect
```

### VPS with screen
```bash
screen -S clawy
npm run build && npm start
# Ctrl+A, D to detach
# screen -r clawy to reconnect
```

---

## Failure Modes & Recovery

| Scenario | What happens |
|---|---|
| **Claude exits non-zero** | Task marked `failed`, error message saved. You're notified via Telegram. |
| **Rate limited mid-task** | Partial output saved. Sleeps until reset. Retries with partial output as context. Up to 3 retries. |
| **Rate limited before task starts** | Same as above — Claude fails immediately, rate limit detected, waits for reset, then runs the full task. |
| **Reset time unknown** | Task stops, partial output saved (if any). Marked `partial`. |
| **Reset time after cutoff (7am)** | Same — stops, saves partial. Avoids sleeping into daytime. |
| **Process crashes mid-task** | On next startup, `recoverStaleTasks()` marks the orphaned task as `failed`. Any queued tasks are picked up and executed. |
| **Git push fails** | Logged as warning. Local commit is preserved. Push can be done manually later. |
| **Git pull fails** | Logged as error. Task still runs against the existing local state. |
| **Task queued while another runs** | Queued in SQLite. Automatically picked up when the current task finishes (via the queue drain in `executeTask`'s `finally` block). |
| **Multiple tasks queued** | Executed one at a time, highest priority first, oldest first within same priority. |
