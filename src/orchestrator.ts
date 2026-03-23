/**
 * orchestrator.ts — the brain of clawy.
 *
 * Manages the full task lifecycle:
 *   1. Parse user message → TaskInput (with optional repo target)
 *   2. Queue task in DB
 *   3. Pull work repo
 *   4. Load previous context (multi-night continuity)
 *   5. Run Claude Code (with rate-limit retry loop)
 *   6. Write output to Obsidian vault & git commit
 *   7. Generate morning summary
 */
import fs from 'node:fs';
import { CONFIG, getRepoPath, getRepoNames } from './config.js';
import * as db from './db.js';
import { runClaude, buildPrompt, type ClaudeResult } from './runner.js';
import {
  writeResearch,
  commitAndPush,
  pullWorkRepo,
  slugify,
} from './writer.js';

// ── Types ────────────────────────────────────────────────────────

export interface TaskInput {
  description: string;
  threadId?: string;   // set when continuing a previous thread
  priority?: number;
  repo?: string;       // which work repo to target
}

export interface TaskResult {
  taskId: number;
  threadId: string;
  status: 'completed' | 'partial' | 'failed';
  outputFile: string | null;
  tokensUsed: number;
  error: string | null;
}

/** Callback for sending status updates back to the user (via Telegram). */
export type StatusCallback = (msg: string) => void;

// ── Lock — only one task runs at a time ──────────────────────────

let running = false;

export function isRunning(): boolean {
  return running;
}

// ── Message parsing ──────────────────────────────────────────────

/**
 * Turn a raw Telegram message into a structured TaskInput.
 *
 * Recognizes:
 *   "in backend: research auth"  → repo=backend, task="research auth"
 *   "continue"                   → resume the most recent partial/completed thread
 *   "continue: auth stuff"       → resume a thread matching "auth stuff"
 *   "#p1 some task"              → new task with priority 1
 *   anything else                → new task, priority 0
 */
export function parseMessage(text: string): TaskInput {
  let trimmed = text.trim();

  // --- Extract repo prefix: "in <repo>: <task>" ---
  let repo: string | undefined;
  const repoMatch = trimmed.match(/^in\s+([\w-]+)\s*:\s*([\s\S]+)$/i);
  if (repoMatch) {
    const repoName = repoMatch[1].toLowerCase();
    const knownRepos = getRepoNames();
    if (knownRepos.includes(repoName)) {
      repo = repoName;
      trimmed = repoMatch[2].trim();
    }
    // If repo name doesn't match any known repo, treat whole thing as description
  }

  // --- Continuation? ---
  const contMatch = trimmed.match(/^continue\s*:?\s*(.+)?$/i);
  if (contMatch) {
    const search = contMatch[1]?.trim();

    if (search) {
      // "continue: <topic>" — find a matching thread
      const prev = db.findThread(slugify(search));
      if (prev) {
        return { description: prev.description, threadId: prev.thread_id, repo };
      }
      // Nothing found — treat the whole thing as a new task
    } else {
      // Bare "continue" — pick the most recent overnight task
      const tonight = db.getTonightsTasks();
      const recent = tonight.find((t) => t.status === 'partial') ?? tonight[0];
      if (recent) {
        return { description: recent.description, threadId: recent.thread_id, repo };
      }
    }
  }

  // --- New task ---
  let priority = 0;
  const pMatch = trimmed.match(/#p(\d)/i);
  if (pMatch) priority = parseInt(pMatch[1]);

  const description = trimmed.replace(/#p\d/gi, '').trim();
  return { description, threadId: slugify(description), priority, repo };
}

// ── Core execution ───────────────────────────────────────────────

/**
 * Execute a single task end-to-end:
 *   pull repo → build prompt → run Claude → handle limits → write output.
 *
 * `onStatus` is called at each milestone so the Telegram bot can
 * relay progress to the user.
 */
export async function executeTask(
  input: TaskInput,
  onStatus: StatusCallback = () => {},
): Promise<TaskResult> {
  if (running) {
    // Already busy — queue for later
    const threadId = input.threadId || slugify(input.description);
    const id = db.queueTask(input.description, threadId, 1, input.priority ?? 0);
    onStatus(`Queued (another task is running). ID: ${id}`);
    return {
      taskId: id,
      threadId,
      status: 'failed',
      outputFile: null,
      tokensUsed: 0,
      error: 'Queued — will run after current task',
    };
  }

  running = true;

  try {
    return await _run(input, onStatus);
  } finally {
    running = false;

    // If there's another task in the queue, kick it off
    const next = db.getNextQueuedTask();
    if (next) {
      onStatus(`Starting next queued task: "${next.description.slice(0, 50)}..."`);
      // Fire-and-forget so we don't block the current caller
      executeTask(
        { description: next.description, threadId: next.thread_id },
        onStatus,
      ).catch(console.error);
    }
  }
}

/**
 * Check for tasks that were queued before a process restart and re-execute them.
 * Called once at startup.
 */
export async function recoverPendingTasks(onStatus: StatusCallback): Promise<void> {
  // Also mark any "running" tasks as failed (they died with the old process)
  db.recoverStaleTasks();

  const next = db.getNextQueuedTask();
  if (!next) return;

  console.log(`[clawy] Recovering queued task: "${next.description}"`);
  onStatus(`Recovering queued task from before restart: "${next.description.slice(0, 50)}..."`);
  executeTask(
    { description: next.description, threadId: next.thread_id },
    onStatus,
  ).catch(console.error);
}

// ── Internal execution logic ─────────────────────────────────────

async function _run(input: TaskInput, onStatus: StatusCallback): Promise<TaskResult> {
  const threadId = input.threadId || slugify(input.description);
  const history = db.getThreadHistory(threadId);
  const sessionNumber = history.length + 1;
  const title = cleanTitle(input.description);
  const repoPath = getRepoPath(input.repo);
  const repoLabel = input.repo ? ` [${input.repo}]` : '';

  // 1. Queue in DB
  const taskId = db.queueTask(
    input.description,
    threadId,
    sessionNumber,
    input.priority ?? 0,
  );

  // 2. Pull latest code
  onStatus(`Pulling latest${repoLabel}...`);
  pullWorkRepo(repoPath);

  // 3. Mark running
  db.updateTask(taskId, { status: 'running', started_at: new Date().toISOString() });
  const runId = db.createRun(taskId);

  // 4. Load previous research for multi-night continuity
  const previousContext = loadPreviousContext(history);

  // 5. Build prompt & run Claude with rate-limit retry loop
  onStatus(`Running Claude Code${repoLabel} — this may take a while...`);
  const basePrompt = buildPrompt(input.description, previousContext);

  let output = '';
  let tokens = 0;
  let lastResult: ClaudeResult;
  let attempts = 0;

  while (true) {
    // On retry, include partial output as context so Claude continues
    const prompt = attempts === 0
      ? basePrompt
      : buildPrompt(input.description, output || previousContext);

    lastResult = await runClaude(prompt, repoPath);

    // Accumulate output
    if (lastResult.output) {
      output = output
        ? output + '\n\n---\n\n*Resumed after rate limit reset:*\n\n' + lastResult.output
        : lastResult.output;
    }
    tokens += lastResult.tokensUsed;

    // Not rate limited → done (success or other failure)
    if (!lastResult.rateLimited) break;

    attempts++;
    if (attempts >= CONFIG.claude.maxRateLimitRetries) {
      onStatus(`Hit rate limit ${attempts} times — saving what we have.`);
      break;
    }

    // Can we wait for the reset?
    const waited = await maybeWaitForReset(lastResult, onStatus);
    if (!waited) break; // Can't wait (too late or unknown reset time)
  }

  // 6. Determine final status
  const status: 'completed' | 'partial' | 'failed' =
    lastResult!.success ? 'completed' :
    output.length > 0 ? 'partial' :
    'failed';

  // 7. Write to Obsidian vault
  let outputFile: string | null = null;
  if (output) {
    outputFile = writeResearch({
      threadId,
      title,
      content: output,
      sessionNumber,
      status: status === 'failed' ? 'partial' : status,
      tokensUsed: tokens,
    });
    commitAndPush(outputFile, `clawy: ${title} (Session ${sessionNumber})`);
    onStatus(`Research saved to vault: ${title}`);
  }

  // 8. Update DB records
  db.updateTask(taskId, {
    status,
    completed_at: new Date().toISOString(),
    output_file: outputFile,
    tokens_used: tokens,
    error: lastResult!.error,
  });
  db.updateRun(runId, {
    status,
    completed_at: new Date().toISOString(),
    tokens_used: tokens,
    output: output.slice(0, 10_000),  // truncate for DB storage
    error: lastResult!.error,
  });

  return { taskId, threadId, status, outputFile, tokensUsed: tokens, error: lastResult!.error };
}

// ── Multi-night continuity ───────────────────────────────────────

/**
 * Load the output files from previous sessions of this thread.
 * If the combined context is too large (>50k chars), only use the latest session.
 */
function loadPreviousContext(history: db.Task[]): string | undefined {
  if (history.length === 0) return undefined;

  const chunks: string[] = [];
  for (const task of history) {
    if (task.output_file && fs.existsSync(task.output_file)) {
      const raw = fs.readFileSync(task.output_file, 'utf-8');
      // Strip YAML frontmatter so we only send the actual content
      const stripped = raw.replace(/^---[\s\S]*?---\n*/, '');
      chunks.push(stripped);
    }
  }

  if (chunks.length === 0) return undefined;

  const full = chunks.join('\n\n---\n\n');
  // If context is massive, only keep the most recent session
  return full.length > 50_000 ? chunks[chunks.length - 1] : full;
}

// ── Rate-limit handling ──────────────────────────────────────────

/**
 * Decides whether to wait for the rate limit to reset.
 *
 * Logic:
 *   - If resetTime is before the cutoff hour (default 7am) → sleep, return true.
 *   - If resetTime is unknown or after cutoff → return false (give up).
 */
async function maybeWaitForReset(
  result: ClaudeResult,
  onStatus: StatusCallback,
): Promise<boolean> {
  const now = new Date();

  // Build the cutoff time (e.g., 7am today or tomorrow)
  const cutoff = new Date(now);
  cutoff.setHours(CONFIG.schedule.limitCutoffHour, 0, 0, 0);
  if (cutoff <= now) cutoff.setDate(cutoff.getDate() + 1);

  if (!result.resetTime || result.resetTime >= cutoff) {
    onStatus(
      result.resetTime
        ? `Rate limit resets at ${result.resetTime.toLocaleTimeString()} — after ${CONFIG.schedule.limitCutoffHour}:00, stopping.`
        : 'Rate limited — couldn\'t determine reset time, stopping.',
    );
    return false;
  }

  // Sleep until reset + 1 minute buffer
  const waitMs = result.resetTime.getTime() - now.getTime() + 60_000;
  const waitMin = Math.round(waitMs / 60_000);
  onStatus(`Rate limit resets at ${result.resetTime.toLocaleTimeString()} — waiting ${waitMin} min...`);

  await sleep(waitMs);
  onStatus('Resuming after rate limit reset...');
  return true;
}

// ── Morning summary ──────────────────────────────────────────────

/** Build a human-readable summary of tonight's work for the Telegram morning message. */
export function formatMorningSummary(): string {
  const tasks = db.getTonightsTasks();

  if (tasks.length === 0) {
    return 'No tasks were run overnight.';
  }

  const completed = tasks.filter((t) => t.status === 'completed').length;
  let msg = `Good morning. Night shift: ${completed}/${tasks.length} tasks completed.\n\n`;

  for (const t of tasks) {
    const icon = t.status === 'completed' ? '✅' : t.status === 'partial' ? '🔶' : '❌';
    msg += `${icon} ${t.description.slice(0, 60)}\n`;
    msg += `   ${t.status}`;
    if (t.tokens_used) msg += ` · ${t.tokens_used.toLocaleString()} tokens`;
    if (t.session_number > 1) msg += ` · session ${t.session_number}`;
    msg += '\n';
    if (t.error) msg += `   ⚠️ ${t.error}\n`;
  }

  const hasPartial = tasks.some((t) => t.status === 'partial');
  if (hasPartial) {
    msg += '\nReply "continue" to resume partial tasks tonight.';
  }

  return msg.trim();
}

// ── Utilities ────────────────────────────────────────────────────

function cleanTitle(description: string): string {
  return description
    .replace(/[#@]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
