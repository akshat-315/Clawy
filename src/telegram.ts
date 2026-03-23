/**
 * telegram.ts — Telegram bot (grammy) + cron scheduling.
 *
 * Responsibilities:
 *   - Midnight prompt: "What should I work on tonight?"
 *   - Accept task messages from the user → orchestrator
 *   - Morning summary at 8am
 *   - /status, /history, and /repos commands
 *   - Reject messages from anyone except the configured user ID
 */
import { Bot } from 'grammy';
import cron from 'node-cron';
import { CONFIG, getRepoNames } from './config.js';
import {
  parseMessage,
  executeTask,
  formatMorningSummary,
  isRunning,
  recoverPendingTasks,
} from './orchestrator.js';
import { getTonightsTasks } from './db.js';

// ── Bot setup ────────────────────────────────────────────────────

const bot = new Bot(CONFIG.telegram.botToken);

/**
 * Auth guard — only allow messages from the configured user.
 * This is a single-user tool; everyone else gets ignored silently.
 */
bot.use(async (ctx, next) => {
  if (ctx.from?.id !== CONFIG.telegram.userId) return;
  await next();
});

// ── Commands ─────────────────────────────────────────────────────

bot.command('status', async (ctx) => {
  if (isRunning()) {
    await ctx.reply('A task is currently running. I\'ll notify you when it\'s done.');
    return;
  }

  const tasks = getTonightsTasks();
  if (tasks.length === 0) {
    await ctx.reply('No tasks tonight. Send me something to research!');
    return;
  }

  let msg = 'Tonight\'s tasks:\n\n';
  for (const t of tasks) {
    msg += `• [${t.status}] ${t.description.slice(0, 50)}\n`;
  }
  await ctx.reply(msg);
});

bot.command('history', async (ctx) => {
  const tasks = getTonightsTasks();
  if (tasks.length === 0) {
    await ctx.reply('No recent tasks.');
    return;
  }

  let msg = 'Recent tasks:\n\n';
  for (const t of tasks.slice(0, 10)) {
    const icon = t.status === 'completed' ? '✅' : t.status === 'partial' ? '🔶' : '❌';
    msg += `${icon} ${t.description.slice(0, 50)}\n`;
    msg += `   Session ${t.session_number} · ${t.status}\n\n`;
  }
  await ctx.reply(msg);
});

bot.command('repos', async (ctx) => {
  const repos = getRepoNames();
  let msg = `Available repos (${repos.length}):\n\n`;
  for (const name of repos) {
    const isDefault = name === CONFIG.paths.defaultRepo;
    msg += `• ${name}${isDefault ? ' (default)' : ''}\n`;
  }
  msg += '\nUsage: "in <repo>: <task>"';
  await ctx.reply(msg);
});

// ── Message handler (this is where tasks come in) ────────────────

bot.on('message:text', async (ctx) => {
  const text = ctx.message.text;

  // Ignore if it looks like an unrecognized command
  if (text.startsWith('/')) {
    await ctx.reply('Unknown command. Available: /status, /history, /repos');
    return;
  }

  // Parse the message into a task
  const input = parseMessage(text);

  if (!input.description || input.description.length < 3) {
    await ctx.reply('Task too short — tell me more about what to research.');
    return;
  }

  const isContinuation = !!input.threadId && /^continue/i.test(text);
  const repoLabel = input.repo ? ` [${input.repo}]` : '';

  await ctx.reply(
    isContinuation
      ? `Continuing thread: "${input.description.slice(0, 50)}..."${repoLabel} — I'll update you when done.`
      : `Got it. Working on: "${input.description.slice(0, 50)}..."${repoLabel} — this may take a while.`,
  );

  // Execute (async — status updates come back via sendStatus)
  const sendStatus = (msg: string) => {
    ctx.reply(msg).catch(console.error);
  };

  try {
    const result = await executeTask(input, sendStatus);

    // Final notification
    const icon = result.status === 'completed' ? '✅' : result.status === 'partial' ? '🔶' : '❌';
    let summary = `${icon} Done: ${result.status}`;
    if (result.tokensUsed) summary += ` · ${result.tokensUsed.toLocaleString()} tokens`;
    if (result.outputFile) summary += `\n📄 Saved to vault.`;
    if (result.error) summary += `\n⚠️ ${result.error}`;
    await ctx.reply(summary);
  } catch (err) {
    console.error('[telegram] task execution error:', err);
    await ctx.reply(`Something went wrong: ${(err as Error).message}`);
  }
});

// ── Cron jobs ────────────────────────────────────────────────────

/** Send the nightly "what should I work on?" prompt. */
function scheduleNightlyPrompt() {
  cron.schedule(CONFIG.schedule.promptCron, async () => {
    try {
      const repos = getRepoNames();
      const repoList = repos.length > 1
        ? `\n\nAvailable repos: ${repos.join(', ')}\nPrefix with "in <repo>: " to target a specific repo.`
        : '';

      await bot.api.sendMessage(
        CONFIG.telegram.userId,
        '🌙 Night shift reporting for duty. What should I work on tonight?\n\n' +
        'Send a task, or reply "continue" to resume previous research.' +
        repoList,
      );
    } catch (err) {
      console.error('[cron] failed to send nightly prompt:', err);
    }
  });
}

/** Send the morning summary. */
function scheduleMorningSummary() {
  cron.schedule(CONFIG.schedule.morningCron, async () => {
    try {
      const summary = formatMorningSummary();
      await bot.api.sendMessage(CONFIG.telegram.userId, summary);
    } catch (err) {
      console.error('[cron] failed to send morning summary:', err);
    }
  });
}

// ── Exports ──────────────────────────────────────────────────────

export function startBot() {
  // Start cron schedules
  scheduleNightlyPrompt();
  scheduleMorningSummary();

  // Start long-polling (no webhook setup needed)
  bot.start({
    onStart: () => {
      const repos = getRepoNames();
      console.log('[clawy] Bot is running. Waiting for tasks...');
      console.log(`[clawy] Nightly prompt: ${CONFIG.schedule.promptCron}`);
      console.log(`[clawy] Morning summary: ${CONFIG.schedule.morningCron}`);
      console.log(`[clawy] Repos: ${repos.join(', ')}`);
      console.log(`[clawy] Model: ${CONFIG.claude.model || '(default)'}`);
      console.log(`[clawy] Vault output: ${CONFIG.paths.obsidianVault}/${CONFIG.paths.outputDir}`);

      // Recover any tasks that were queued before a restart
      const sendStatus = (msg: string) => {
        bot.api.sendMessage(CONFIG.telegram.userId, msg).catch(console.error);
      };
      recoverPendingTasks(sendStatus).catch(console.error);
    },
  });

  // Graceful shutdown
  const stop = () => {
    console.log('[clawy] Shutting down...');
    bot.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
