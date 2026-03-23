/**
 * runner.ts — spawns Claude Code in non-interactive (--print) mode,
 * captures structured JSON output, and detects rate-limit errors.
 */
import { spawn } from 'node:child_process';
import { CONFIG, getRepoPath } from './config.js';

// ── Types ────────────────────────────────────────────────────────

export interface ClaudeResult {
  success: boolean;
  output: string;       // the research content Claude produced
  tokensUsed: number;
  rateLimited: boolean;
  resetTime: Date | null; // when the limit resets (if we could parse it)
  error: string | null;
  raw: string;           // full stdout+stderr for debugging
}

// ── Prompt builder ───────────────────────────────────────────────

/**
 * Builds the prompt that gets piped into Claude Code's stdin.
 * If `previousContext` is provided (multi-night continuity),
 * it's injected so Claude can build on prior findings.
 */
export function buildPrompt(task: string, previousContext?: string): string {
  let prompt = `You are a research assistant investigating a codebase.

RULES:
- Be thorough and systematic in your research.
- Start with a TL;DR summary (2-4 sentences).
- Include file paths with line numbers when referencing code (file:line).
- Include relevant code snippets.
- Note concerns, edge cases, or recommendations.
- Write in clear, readable markdown.
- Do NOT modify any files — read only.

`;

  if (previousContext) {
    prompt += `PREVIOUS RESEARCH (from earlier sessions — build on this, don't repeat it):
---
${previousContext}
---

Continue and deepen the research above. Focus on areas not yet covered.

`;
  }

  prompt += `TASK: ${task}

Write your findings as a comprehensive markdown document.`;

  return prompt;
}

// ── Claude Code runner ───────────────────────────────────────────

/**
 * Spawns `claude --print` as a child process, pipes the prompt via stdin,
 * and returns structured results.
 *
 * @param prompt  The research prompt
 * @param cwd     Working directory (repo path). Falls back to default repo.
 */
export async function runClaude(prompt: string, cwd?: string): Promise<ClaudeResult> {
  return new Promise((resolve) => {
    const args = [
      '--print',
      '--output-format', 'json',
      '--max-turns', String(CONFIG.claude.maxTurns),
      '--dangerously-skip-permissions',
    ];

    if (CONFIG.claude.model) {
      args.push('--model', CONFIG.claude.model);
    }

    // Extra args from CLAUDE_EXTRA_ARGS (e.g., --thinking-budget-tokens 5000)
    if (CONFIG.claude.extraArgs.length > 0) {
      args.push(...CONFIG.claude.extraArgs);
    }

    const child = spawn('claude', args, {
      cwd: cwd || getRepoPath(),
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: CONFIG.claude.timeoutMs,
      env: { ...process.env, FORCE_COLOR: '0' },
    });

    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });

    // Pipe the prompt into stdin and close it so Claude starts processing
    child.stdin?.write(prompt);
    child.stdin?.end();

    child.on('close', (code) => {
      const combined = stdout + '\n' + stderr;
      const rateLimited = detectRateLimit(combined);
      const resetTime = rateLimited ? parseResetTime(combined) : null;

      let output = '';
      let tokensUsed = 0;

      // Claude Code --output-format json wraps the result in a JSON envelope
      try {
        const json = JSON.parse(stdout);
        output = json.result || '';
        // Token count: try the usage field, fall back to cost estimate
        tokensUsed = json.usage?.total_tokens
          ?? (json.cost_usd ? Math.round(json.cost_usd / 3 * 1_000_000) : 0);
      } catch {
        // JSON parse failed — maybe partial output, maybe plain text
        output = stdout.trim();
      }

      resolve({
        success: code === 0 && !rateLimited && output.length > 0,
        output,
        tokensUsed,
        rateLimited,
        resetTime,
        error: code !== 0 ? (stderr.trim() || `Exit code ${code}`) : null,
        raw: combined,
      });
    });

    child.on('error', (err) => {
      resolve({
        success: false,
        output: '',
        tokensUsed: 0,
        rateLimited: false,
        resetTime: null,
        error: `Spawn error: ${err.message}`,
        raw: '',
      });
    });
  });
}

// ── Rate-limit detection ─────────────────────────────────────────

const RATE_LIMIT_PATTERNS = [
  /rate.?limit/i,
  /usage.?limit/i,
  /limit.?exceeded/i,
  /too.?many.?requests/i,
  /quota.?exceeded/i,
  /try.?again.?later/i,
  /429/,
];

function detectRateLimit(text: string): boolean {
  return RATE_LIMIT_PATTERNS.some((p) => p.test(text));
}

/**
 * Try to figure out *when* the limit resets by scanning the error text.
 * Handles three formats:
 *   1. "resets in 3 hours"   → relative offset
 *   2. "resets at 05:30"     → absolute time today/tomorrow
 *   3. ISO timestamp         → direct parse
 */
export function parseResetTime(text: string): Date | null {
  // 1. Relative: "resets in N hours/minutes"
  const rel = text.match(/resets?\s+in\s+(\d+)\s*(hour|minute|min|hr)s?/i);
  if (rel) {
    const n = parseInt(rel[1]);
    const ms = rel[2].toLowerCase().startsWith('h') ? n * 3_600_000 : n * 60_000;
    return new Date(Date.now() + ms);
  }

  // 2. Absolute: "resets at HH:MM"
  const abs = text.match(/resets?\s+at\s+(\d{1,2}):(\d{2})/i);
  if (abs) {
    const d = new Date();
    d.setHours(parseInt(abs[1]), parseInt(abs[2]), 0, 0);
    if (d <= new Date()) d.setDate(d.getDate() + 1); // must be in the future
    return d;
  }

  // 3. ISO timestamp anywhere in the text
  const iso = text.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/);
  if (iso) return new Date(iso[1]);

  return null;
}
