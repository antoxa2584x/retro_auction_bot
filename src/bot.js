/**
 * Main entry point of the Telegram Auction Bot.
 * Initializes the bot, loads settings, registers handlers, and restores jobs.
 */
import schedule from 'node-schedule';
import { BOT_TOKEN, TZ, setBotUsername } from './config/env.js';
import { TelegramClient } from './services/telegram.js';
import { registerCallbackHandler } from './handlers/callbacks.js';
import { registerChannelPostHandler } from './handlers/channelPost.js';
import { registerAdminHandlers } from './handlers/admin.js';
import { restoreJobs } from './services/scheduler.js';
import { restoreAuctionKeyboards } from './utils/publish.js';
import { startWebServer } from './services/web.js';
import { flushHeldMessages } from './services/prefs.js';
import { q } from './services/db.js';
import { setLocale, setCurrency } from './services/i18n.js';
import { syncBotCommands } from './services/commands.js';
import { logInfo, logError, pruneOldLogs, LOG_RETENTION_DAYS } from './services/logger.js';

// Load global locale from DB
q.initDefaults();
const dbLocale = q.getSetting.get('LOCALE')?.value;
if (dbLocale) {
    setLocale(dbLocale);
}

// Load global currency from DB
const dbCurrency = q.getSetting.get('CURRENCY')?.value;
if (dbCurrency) {
    setCurrency(dbCurrency);
}

const bot = new TelegramClient(BOT_TOKEN);

// Every feature module adds its own callback_query/message listener, which is
// past Node's default of 10 and only triggers a spurious leak warning.
bot.setMaxListeners(30);

// Get and set bot username
bot.getMe().then((me) => {
    setBotUsername(me.username);
    console.log(`Bot username set to: @${me.username}`);
    // Put back buttons that running auctions lost while live. Only after the
    // username is known: the keyboard's deep links are built from it.
    restoreAuctionKeyboards(bot).catch(e => logError('auction_keyboard_sweep_failed', { error: e }));
}).catch((err) => {
    console.error('Error fetching bot info:', err.message);
});

// Rebuild the "/" menu on every start: the public list plus a chat-scoped one
// for each current admin, so /admin_panel stays invisible to regular users and
// a revoked admin loses it after a restart too.
syncBotCommands(bot);

// Handlers
registerCallbackHandler(bot);
registerChannelPostHandler(bot);
registerAdminHandlers(bot);

// Error handling
bot.on('polling_error', (error) => {
    console.error('Polling error:', error.code, error.message);
});

// Safety net: the client does not catch rejections thrown inside async
// event listeners. Without this an unhandled rejection (e.g. a user who
// blocked the bot mid-handler) would crash the whole process.
process.on('unhandledRejection', (reason) => {
    console.error('Unhandled promise rejection:', reason?.message || reason);
    // To disk as well: a rejection swallowed mid-handler is how an auction ends up
    // posted to the channel with no row behind it.
    logError('unhandled_rejection', { error: reason instanceof Error ? reason : { message: String(reason) } });
});

// Keep roughly a week of log files. Checked once a day rather than once a week so
// the window stays a week; a bot restarted more often than that would otherwise
// never reach its prune. Runs at startup too, in case the process was down.
pruneOldLogs();
schedule.scheduleJob('log-prune', '30 4 * * *', () => pruneOldLogs());

// Restore scheduled jobs
restoreJobs(bot);

// Send notifications still held back from when quiet hours deferred them
flushHeldMessages(bot).catch(e => console.error('Held message flush failed:', e.message));

// Read-only API for the website's /auctions page
startWebServer(bot);

// Last, so every listener above is in place before the first update arrives.
bot.startPolling();

console.log('Auction bot started. Timezone:', TZ);
logInfo('bot_started', { timezone: TZ, pid: process.pid, log_retention_days: LOG_RETENTION_DAYS });
