import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── Parsers ─────────────────────────────────────────────────────

function parseWorkRepos(): Record<string, string> {
  // Option 1: WORK_REPOS as JSON map  {"backend":"/path/to/backend", ...}
  const json = process.env.WORK_REPOS;
  if (json) {
    try {
      const parsed = JSON.parse(json);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, string>;
      }
    } catch {
      throw new Error('WORK_REPOS must be valid JSON: {"name": "/path", ...}');
    }
  }

  // Option 2: single repo from WORK_REPO_PATH (backward compat)
  const single = process.env.WORK_REPO_PATH;
  if (single) return { default: single };

  return {};
}

function parseExtraArgs(): string[] {
  const raw = process.env.CLAUDE_EXTRA_ARGS;
  if (!raw) return [];
  return raw.split(/\s+/).filter(Boolean);
}

// ── Config ──────────────────────────────────────────────────────

export const CONFIG = {
  telegram: {
    botToken: process.env.TELEGRAM_BOT_TOKEN!,
    userId: Number(process.env.TELEGRAM_USER_ID!),
  },
  paths: {
    workRepos: parseWorkRepos(),
    defaultRepo: process.env.DEFAULT_REPO || 'default',
    obsidianVault: process.env.OBSIDIAN_VAULT_PATH!,
    outputDir: '50 - Claude',
    db: path.resolve(__dirname, '..', 'data', 'clawy.db'),
  },
  schedule: {
    promptCron: process.env.PROMPT_CRON || '0 0 * * *',
    morningCron: process.env.MORNING_CRON || '0 8 * * *',
    limitCutoffHour: Number(process.env.LIMIT_CUTOFF_HOUR || 7),
  },
  claude: {
    model: process.env.CLAUDE_MODEL || undefined,
    maxTurns: Number(process.env.CLAUDE_MAX_TURNS || 50),
    timeoutMs: Number(process.env.TASK_TIMEOUT_MS || 7_200_000),
    extraArgs: parseExtraArgs(),
    maxRateLimitRetries: Number(process.env.MAX_RATE_LIMIT_RETRIES || 3),
  },
};

// ── Validate required env vars ──────────────────────────────────

const required: [string, unknown][] = [
  ['TELEGRAM_BOT_TOKEN', CONFIG.telegram.botToken],
  ['TELEGRAM_USER_ID', CONFIG.telegram.userId],
  ['OBSIDIAN_VAULT_PATH', CONFIG.paths.obsidianVault],
];

for (const [name, value] of required) {
  if (!value || value === 'undefined' || (typeof value === 'number' && isNaN(value))) {
    throw new Error(`Missing required env var: ${name}`);
  }
}

if (Object.keys(CONFIG.paths.workRepos).length === 0) {
  throw new Error('No work repos configured. Set WORK_REPOS (JSON) or WORK_REPO_PATH.');
}

// ── Repo helpers ────────────────────────────────────────────────

/** Look up a repo path by name. Falls back to default, then first repo. */
export function getRepoPath(name?: string): string {
  const repos = CONFIG.paths.workRepos;
  if (name && repos[name]) return repos[name];
  if (repos[CONFIG.paths.defaultRepo]) return repos[CONFIG.paths.defaultRepo];
  return Object.values(repos)[0];
}

/** All configured repo names. */
export function getRepoNames(): string[] {
  return Object.keys(CONFIG.paths.workRepos);
}
