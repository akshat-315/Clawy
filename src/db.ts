import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from './config.js';

// ── Types ────────────────────────────────────────────────────────

export interface Task {
  id: number;
  thread_id: string;
  description: string;
  status: 'queued' | 'running' | 'completed' | 'partial' | 'failed';
  priority: number;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  output_file: string | null;
  tokens_used: number;
  session_number: number;
  error: string | null;
}

export interface Run {
  id: number;
  task_id: number;
  started_at: string;
  completed_at: string | null;
  status: string | null;
  tokens_used: number;
  output: string | null;
  checkpoint: string | null;
  error: string | null;
}

// ── Setup ────────────────────────────────────────────────────────

// Ensure the data/ directory exists before opening the DB
fs.mkdirSync(path.dirname(CONFIG.paths.db), { recursive: true });

const db = new Database(CONFIG.paths.db);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS tasks (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id       TEXT    NOT NULL,
    description     TEXT    NOT NULL,
    status          TEXT    DEFAULT 'queued'
                            CHECK(status IN ('queued','running','completed','partial','failed')),
    priority        INTEGER DEFAULT 0,
    created_at      TEXT    DEFAULT (datetime('now')),
    started_at      TEXT,
    completed_at    TEXT,
    output_file     TEXT,
    tokens_used     INTEGER DEFAULT 0,
    session_number  INTEGER DEFAULT 1,
    error           TEXT
  );

  CREATE TABLE IF NOT EXISTS runs (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id         INTEGER NOT NULL REFERENCES tasks(id),
    started_at      TEXT    DEFAULT (datetime('now')),
    completed_at    TEXT,
    status          TEXT,
    tokens_used     INTEGER DEFAULT 0,
    output          TEXT,
    checkpoint      TEXT,
    error           TEXT
  );
`);

// ── Prepared statements ──────────────────────────────────────────

const stmts = {
  insertTask: db.prepare(`
    INSERT INTO tasks (description, thread_id, session_number, priority)
    VALUES (?, ?, ?, ?)
  `),
  nextQueued: db.prepare(`
    SELECT * FROM tasks WHERE status = 'queued'
    ORDER BY priority DESC, created_at ASC LIMIT 1
  `),
  taskById: db.prepare(`SELECT * FROM tasks WHERE id = ?`),
  threadHistory: db.prepare(`
    SELECT * FROM tasks
    WHERE thread_id = ? AND status IN ('completed', 'partial')
    ORDER BY session_number ASC
  `),
  latestThread: db.prepare(`
    SELECT * FROM tasks
    WHERE thread_id LIKE ? AND status IN ('completed', 'partial')
    ORDER BY created_at DESC LIMIT 1
  `),
  // "Tonight" = anything created today or started since yesterday
  tonightsTasks: db.prepare(`
    SELECT * FROM tasks
    WHERE date(created_at) = date('now')
       OR (started_at IS NOT NULL AND date(started_at) >= date('now', '-1 day'))
    ORDER BY created_at DESC
  `),
  insertRun: db.prepare(`INSERT INTO runs (task_id) VALUES (?)`),
  latestRun: db.prepare(`
    SELECT * FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1
  `),
};

// ── Query helpers ────────────────────────────────────────────────

export function queueTask(
  description: string,
  threadId: string,
  sessionNumber = 1,
  priority = 0,
): number {
  const r = stmts.insertTask.run(description, threadId, sessionNumber, priority);
  return r.lastInsertRowid as number;
}

export function getTaskById(id: number): Task | undefined {
  return stmts.taskById.get(id) as Task | undefined;
}

export function getNextQueuedTask(): Task | undefined {
  return stmts.nextQueued.get() as Task | undefined;
}

/** Generic updater — pass only the columns you want to change. */
export function updateTask(id: number, updates: Partial<Task>): void {
  const cols = Object.keys(updates);
  const sql = `UPDATE tasks SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`;
  db.prepare(sql).run(...Object.values(updates), id);
}

/** All completed/partial tasks for this thread, oldest first. */
export function getThreadHistory(threadId: string): Task[] {
  return stmts.threadHistory.all(threadId) as Task[];
}

/** Fuzzy-find the most recent task whose thread_id contains `search`. */
export function findThread(search: string): Task | undefined {
  return stmts.latestThread.get(`%${search}%`) as Task | undefined;
}

/** Tasks from the current overnight window (for the morning summary). */
export function getTonightsTasks(): Task[] {
  return stmts.tonightsTasks.all() as Task[];
}

export function createRun(taskId: number): number {
  const r = stmts.insertRun.run(taskId);
  return r.lastInsertRowid as number;
}

export function updateRun(id: number, updates: Partial<Run>): void {
  const cols = Object.keys(updates);
  const sql = `UPDATE runs SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`;
  db.prepare(sql).run(...Object.values(updates), id);
}

/** Mark any "running" tasks as failed — they died with a previous process. */
export function recoverStaleTasks(): void {
  db.prepare(`
    UPDATE tasks SET status = 'failed', error = 'Process restarted'
    WHERE status = 'running'
  `).run();
}

export { db };
