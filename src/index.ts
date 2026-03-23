/**
 * index.ts — entry point for clawy (Night Shift Claude).
 *
 * Just wires everything together and starts the Telegram bot.
 * All the real logic lives in orchestrator.ts and telegram.ts.
 */
import './config.js';  // validates env vars on import
import './db.js';      // initializes the database on import
import { startBot } from './telegram.js';

console.log('[clawy] Starting Night Shift Claude...');
startBot();
