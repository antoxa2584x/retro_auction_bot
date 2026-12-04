/**
 * Per-user notification preferences and quiet hours.
 *
 * Optional notifications (outbid, the 30-minute warning, new-lot alerts and
 * broadcasts) go through deliver() instead of bot.sendMessage directly. It drops
 * the ones a user switched off, and holds the rest back while the user's quiet
 * hours are on, to be sent by flushDeferred() once they end. Messages the user
 * can't do without — winning, support replies, bans, reminders they set on a lot
 * themselves — are sent as before and never pass through here.
 */
import schedule from 'node-schedule';
import { formatInTimeZone } from 'date-fns-tz';
import { db, q } from './db.js';
import { TZ } from '../config/env.js';
import { truncateCaption } from '../utils/utils.js';

/**
 * The kinds deliver() knows, mapped to their user_prefs column. These are also
 * the only columns togglePref may touch.
 */
export const PREF_KINDS = {
    outbid: 'outbid',
    reminder: 'reminders',
    alert: 'alerts',
    broadcast: 'broadcasts'
};

/**
 * Quiet-hour windows offered in the settings, as [start, end) hours in the bot's
 * timezone. A free-form picker would be two more screens for little gain.
 */
export const QUIET_PRESETS = [[22, 8], [23, 8], [0, 9]];

/** Held messages kept per user; older ones are dropped first. */
const MAX_DEFERRED_PER_USER = 30;

/**
 * A user's preferences, with defaults for users who never opened the settings.
 *
 * @param {number} userId
 * @returns {{outbid: number, reminders: number, alerts: number, broadcasts: number, quiet_start: ?number, quiet_end: ?number}}
 */
export function getPrefs(userId) {
    const row = q.getUserPrefs.get(userId);
    return {
        outbid: row?.outbid ?? 1,
        reminders: row?.reminders ?? 1,
        alerts: row?.alerts ?? 1,
        broadcasts: row?.broadcasts ?? 1,
        quiet_start: row?.quiet_start ?? null,
        quiet_end: row?.quiet_end ?? null
    };
}

/**
 * Whether the hour falls inside a [start, end) window, which may wrap past
 * midnight (22 → 8).
 */
function inWindow(hour, start, end) {
    if (start === end) return false;
    return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

/**
 * Whether the user's quiet hours are on right now.
 *
 * @param {Object} prefs - From getPrefs().
 * @param {Date} [now]
 * @returns {boolean}
 */
export function isQuietNow(prefs, now = new Date()) {
    if (prefs.quiet_start === null || prefs.quiet_end === null) return false;
    const hour = Number(formatInTimeZone(now, TZ, 'H'));
    return inWindow(hour, prefs.quiet_start, prefs.quiet_end);
}

function send(bot, userId, { text, photoId, replyMarkup }) {
    const opts = { parse_mode: 'HTML', ...(replyMarkup ? { reply_markup: replyMarkup } : {}) };
    return photoId
        ? bot.sendPhoto(userId, photoId, { caption: truncateCaption(text), ...opts })
        : bot.sendMessage(userId, text, opts);
}

/**
 * Sends an optional notification, honouring the user's preferences.
 *
 * Send errors are rethrown so callers that retry on a rate limit (broadcast)
 * still can; everyone else catches them as they did before.
 *
 * @param {TelegramBot} bot
 * @param {number} userId
 * @param {'outbid'|'reminder'|'alert'|'broadcast'} kind
 * @param {{text: string, photoId?: string, replyMarkup?: Object, dedupeKey?: string}} message
 * @returns {Promise<'sent'|'deferred'|'skipped'>}
 */
export async function deliver(bot, userId, kind, message) {
    const prefs = getPrefs(userId);
    if (!prefs[PREF_KINDS[kind]]) return 'skipped';

    if (isQuietNow(prefs)) {
        // "30 minutes left" is useless by morning, when the lot is long over.
        if (kind === 'reminder') return 'skipped';
        deferMessage(userId, kind, message);
        return 'deferred';
    }

    await send(bot, userId, message);
    return 'sent';
}

const deferMessage = db.transaction((userId, kind, message) => {
    if (message.dedupeKey) q.deleteDeferredByKey.run(userId, message.dedupeKey);
    q.insertDeferred.run({
        user_id: userId,
        kind,
        dedupe_key: message.dedupeKey || null,
        text: message.text,
        photo_id: message.photoId || null,
        reply_markup: message.replyMarkup ? JSON.stringify(message.replyMarkup) : null
    });
    q.trimDeferred.run({ user_id: userId, limit: MAX_DEFERRED_PER_USER });
});

/**
 * Whether a held message is still worth sending. An outbid or new-lot alert
 * for a lot that has ended since only invites a bid that can't be placed, and
 * an outbid is old news once the user has taken the lead back.
 */
function stillRelevant(row) {
    const m = /^(outbid|alert):(-?\d+):(\d+)$/.exec(row.dedupe_key || '');
    if (!m) return true;
    const a = q.getAuction.get(Number(m[2]), Number(m[3]));
    if (!a || a.status !== 'active') return false;
    return m[1] !== 'outbid' || a.leader_id !== row.user_id;
}

/**
 * Same test as the scheduler's: the library doesn't reliably put the 429 on
 * response.status, but the message always says so.
 */
function isRateLimit(err) {
    return err.response?.status === 429 || err.response?.statusCode === 429
        || String(err.message || '').includes('Too Many Requests');
}

let flushing = false;

/**
 * Sends the messages held for every user whose quiet hours are over. Runs on a
 * timer; a user who switched a kind off in the meantime doesn't get it.
 *
 * @param {TelegramBot} bot
 */
export async function flushDeferred(bot) {
    if (flushing) return;
    flushing = true;
    try {
        for (const { user_id: userId } of q.getDeferredUsers.all()) {
            const prefs = getPrefs(userId);
            if (isQuietNow(prefs)) continue;

            for (const row of q.getDeferredForUser.all(userId)) {
                if (!prefs[PREF_KINDS[row.kind]] || !stillRelevant(row)) {
                    q.deleteDeferred.run(row.id);
                    continue;
                }
                try {
                    await send(bot, userId, {
                        text: row.text,
                        photoId: row.photo_id,
                        replyMarkup: row.reply_markup ? JSON.parse(row.reply_markup) : undefined
                    });
                } catch (err) {
                    // Rate-limited: leave the rest for the next run.
                    if (isRateLimit(err)) return;
                    // Anything else (blocked the bot, chat gone) won't fix itself.
                    console.error(`Failed to send held message ${row.id} to ${userId}:`, err.message);
                }
                q.deleteDeferred.run(row.id);
                // Stay well under Telegram's per-bot rate limit.
                await new Promise(r => setTimeout(r, 50));
            }
        }
    } finally {
        flushing = false;
    }
}

/**
 * Starts the job that sends held messages. Every 5 minutes, so a quiet-hours
 * window ending on the hour is flushed within minutes of it.
 *
 * @param {TelegramBot} bot
 */
export function startDeferredFlush(bot) {
    const run = () => flushDeferred(bot).catch(e => console.error('Deferred flush failed:', e.message));
    schedule.scheduleJob('deferred-flush', '*/5 * * * *', run);
    run();
}
