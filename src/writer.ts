/**
 * writer.ts — writes research output as Obsidian-friendly markdown
 * into the vault's "50 - Claude" directory, then git-commits it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { CONFIG } from './config.js';

const OUTPUT_DIR = path.join(CONFIG.paths.obsidianVault, CONFIG.paths.outputDir);

// Make sure the output directory exists at startup
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

// ── Helpers ──────────────────────────────────────────────────────

/** Strip characters that are invalid in filenames. */
export function sanitizeFilename(name: string): string {
  return name
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

/** Turn a description into a URL-friendly thread ID. */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
}

// ── Write research to Obsidian vault ─────────────────────────────

export interface WriteOpts {
  threadId: string;
  title: string;
  content: string;
  sessionNumber: number;
  status: 'completed' | 'partial';
  tokensUsed: number;
}

/**
 * Writes (or appends to) a markdown file in the output directory.
 *
 * - Session 1 → creates a new file with frontmatter.
 * - Session N (multi-night) → appends a new session section
 *   to the existing file and updates frontmatter.
 * - Same session re-write (rate-limit resume) → overwrites
 *   when the file already exists but session numbers match.
 */
export function writeResearch(opts: WriteOpts): string {
  const filename = sanitizeFilename(opts.title) + '.md';
  const filepath = path.join(OUTPUT_DIR, filename);
  const date = new Date().toISOString().split('T')[0];

  const fileExists = fs.existsSync(filepath);

  // Multi-night continuation: append a new session section
  if (opts.sessionNumber > 1 && fileExists) {
    let existing = fs.readFileSync(filepath, 'utf-8');

    // Patch frontmatter fields
    existing = existing
      .replace(/sessions:\s*\d+/, `sessions: ${opts.sessionNumber}`)
      .replace(/last_updated:\s*.+/, `last_updated: ${date}`)
      .replace(/status:\s*.+/, `status: ${opts.status}`);

    const section = `\n\n---\n\n## Session ${opts.sessionNumber} — ${date}\n\n${opts.content}\n`;
    fs.writeFileSync(filepath, existing + section);
    return filepath;
  }

  // New file (or overwrite for same-session re-run after rate-limit resume)
  const md = `---
title: "${opts.title}"
thread_id: ${opts.threadId}
sessions: ${opts.sessionNumber}
created: ${date}
last_updated: ${date}
status: ${opts.status}
tokens_used: ${opts.tokensUsed}
source: clawy
---

# ${opts.title}

## Session ${opts.sessionNumber} — ${date}

${opts.content}
`;

  fs.writeFileSync(filepath, md);
  return filepath;
}

// ── Git operations ───────────────────────────────────────────────

/** Stage, commit, and (try to) push the research file. */
export function commitAndPush(filepath: string, message: string): boolean {
  const vault = CONFIG.paths.obsidianVault;
  const rel = path.relative(vault, filepath);

  try {
    execSync(`git add "${rel}"`, { cwd: vault, stdio: 'pipe' });
    // Escape double quotes in the commit message
    const safe = message.replace(/"/g, '\\"');
    execSync(`git commit -m "${safe}"`, { cwd: vault, stdio: 'pipe' });
  } catch (err) {
    console.error('[writer] git commit failed:', (err as Error).message);
    return false;
  }

  // Push is best-effort — the local commit is what matters
  try {
    execSync('git push', { cwd: vault, stdio: 'pipe', timeout: 30_000 });
  } catch {
    console.warn('[writer] git push failed — commit is saved locally');
  }

  return true;
}

/** Pull latest changes in a work repo before starting research. */
export function pullWorkRepo(repoPath: string): boolean {
  try {
    execSync('git pull --ff-only', {
      cwd: repoPath,
      stdio: 'pipe',
      timeout: 60_000,
    });
    return true;
  } catch (err) {
    console.error('[writer] work repo pull failed:', (err as Error).message);
    return false;
  }
}
