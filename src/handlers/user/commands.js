import { q } from '../../services/db.js';
import { getAuctionLink, truncateCaption, formatUserLinkById, userHref, safeEditMessage } from '../../utils/utils.js';
import { formatInTimeZone } from 'date-fns-tz';
import { TZ } from "../../config/env.js";
import { closeAuction } from "../../services/scheduler.js";
import { logAuctionNotFound } from '../../services/diagnostics.js';
import { t, getCurrency } from '../../services/i18n.js';
import { 
    confirmBidKb, 
    makeMyCarouselKb,
    makeMyLotsTabsKb,
    makeNotifyKb,
    makeUserMenuKb, 
    makeAdminRestartRequestKb,
    makeUserRestartCancelKb,
    makeUserRestartDurationKb,
    makeUserRestartTimeKb
} from '../../utils/keyboards.js';
import { registerUserPostHandlers, handleUserPostInput, beginUserPost } from './post.js';
import { registerSupportHandlers, handleSupportInput } from './support.js';
import { registerBanRequestHandlers, handleBanRequestInput } from './ban.js';
import { isBanned } from '../../services/bans.js';
import { parseAmount } from '../../utils/input.js';
import { isAwaitingAdminInput } from '../admin.js';
import { registerPrefsHandlers, handleAlertsInput, showAlertsScreen } from './prefs.js';
import { registerRatingHandlers, handleRatingInput, sellerRatingLine } from './ratings.js';
import { registerSecondChanceHandlers } from './secondChance.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8'));
const BOT_VERSION = packageJson.version;

/** @type {Map<number, {step: string, data: any}>} */
const restartSessions = new Map();

function formatMyAuctionCaption(a, userId) {
    const link = getAuctionLink(a.chat_id, a.message_id);
    const status = a.leader_id === userId ? t('bid.status_leading') : t('bid.status_outbid');
    const endDate = formatInTimeZone(new Date(a.end_at), TZ, 'dd.MM HH:mm');
    
    const isFinished = a.status === 'finished';
    const cur = getCurrency();
    let priceText;
    
    if (isFinished) {
        if (a.leader_id) {
            priceText = `${t('bid.winner_bid_label')}: <b>${a.current_price} ${cur}</b>`;
        } else {
            priceText = `${t('bid.no_bids')}`;
        }
    } else {
        const currentBidText = q.getSetting.get('AUCTION_CURRENT_BID_TEXT')?.value || t('bid.current_bid_label');
        if (a.leader_id) {
            priceText = `${currentBidText}: <b>${a.current_price} ${cur}</b>`;
        } else {
            priceText = `${t('bid.no_bids')}`;
        }
    }

    let caption = `🔹 <a href="${link}">${a.title}</a>\n` +
           `${priceText}\n` +
           `${t('admin.auction_end_date_text').replace(/^(🕘|📅)\s*/, '')}: <b>${endDate}</b>\n` +
           `Статус: ${status}`;

    if (isFinished && a.leader_id) {
        const winnerLink = formatUserLinkById(a.leader_id, { name: a.leader_name });
        caption += `\n${t('bid.winner_label')}: ${winnerLink}`;
    }

    return truncateCaption(caption);
}

function formatWonAuctionCaption(a) {
    const link = getAuctionLink(a.chat_id, a.message_id);
    const endDate = formatInTimeZone(new Date(a.end_at), TZ, 'dd.MM HH:mm');
    const caption = t('bid.won_item', {
        link: link,
        title: a.title,
        price: a.current_price,
        date: endDate
    });
    return truncateCaption(caption);
}

function formatWatchlistAuctionCaption(a) {
    const link = getAuctionLink(a.chat_id, a.message_id);
    const endDate = formatInTimeZone(new Date(a.end_at), TZ, 'dd.MM HH:mm');
    
    const isFinished = a.status === 'finished';
    const cur = getCurrency();
    let priceText;
    
    if (isFinished) {
        if (a.leader_id) {
            priceText = `${t('bid.winner_bid_label')}: <b>${a.current_price} ${cur}</b>`;
        } else {
            priceText = `${t('bid.no_bids')}`;
        }
    } else {
        const currentBidText = q.getSetting.get('AUCTION_CURRENT_BID_TEXT')?.value || t('bid.current_bid_label');
        if (a.leader_id) {
            priceText = `${currentBidText}: <b>${a.current_price} ${cur}</b>`;
        } else {
            priceText = `${t('bid.no_bids')}`;
        }
    }

    let caption = `🔔 <a href="${link}">${a.title}</a>\n` +
           `${priceText}\n` +
           `${t('admin.auction_end_date_text').replace(/^(🕘|📅)\s*/, '')}: <b>${endDate}</b>`;

    if (isFinished && a.leader_id) {
        const winnerLink = formatUserLinkById(a.leader_id, { name: a.leader_name });
        caption += `\n${t('bid.winner_label')}: ${winnerLink}`;
    }

    return truncateCaption(caption);
}

function formatCreatedAuctionCaption(a) {
    const link = getAuctionLink(a.chat_id, a.message_id);
    const endDate = formatInTimeZone(new Date(a.end_at), TZ, 'dd.MM HH:mm');
    let statusText = a.status === 'active' 
        ? t('bid.created_status_active', { date: endDate })
        : t('bid.created_status_finished', { date: endDate });

    const isFinished = a.status === 'finished';
    const cur = getCurrency();
    let priceText;
    
    if (isFinished) {
        if (a.leader_id) {
            priceText = `${t('bid.winner_bid_label')}: <b>${a.current_price} ${cur}</b>`;
        } else {
            priceText = `${t('bid.no_bids')}`;
        }
    } else {
        const currentBidText = q.getSetting.get('AUCTION_CURRENT_BID_TEXT')?.value || t('bid.current_bid_label');
        if (a.leader_id) {
            priceText = `${currentBidText}: <b>${a.current_price} ${cur}</b>`;
        } else {
            priceText = `${t('bid.no_bids')}`;
        }
    }

    let caption = `👨‍⚖ <a href="${link}">${a.title}</a>\n` +
           `${priceText}\n` +
           `Статус: ${statusText}`;

    if (isFinished && a.leader_id) {
        const winnerLink = formatUserLinkById(a.leader_id, { name: a.leader_name });
        caption += `\n${t('bid.winner_label')}: ${winnerLink}`;
    }

    caption += '\n\n' + formatLotStats(a);

    return truncateCaption(caption);
}

/**
 * How a lot did, for its seller: bids, bidders, watchers and, once sold, the
 * final price against the start price.
 */
function formatLotStats(a) {
    const { bids, watchers } = q.getAuctionStats.get({ chat_id: a.chat_id, message_id: a.message_id });
    let text = t('stats.lot', { bids, bidders: a.participants_count || 0, watchers });
    if (a.status === 'finished' && a.leader_id && a.min_bid > 0) {
        const uplift = Math.round((a.current_price - a.min_bid) / a.min_bid * 100);
        text += '\n' + t('stats.uplift', { start: a.min_bid, final: a.current_price, percent: uplift });
    }
    return text;
}

/**
 * Totals over everything the user posted, for the /my summary button.
 */
function formatSellerSummary(userId) {
    const s = q.getSellerSummary.get({ id: userId });
    const uplift = s.start_total > 0 ? Math.round((s.revenue - s.start_total) / s.start_total * 100) : 0;
    return t('stats.summary', {
        total: s.total,
        active: s.active,
        sold: s.sold,
        unsold: s.unsold,
        revenue: s.revenue,
        bids: s.bids,
        percent: uplift
    });
}

export function registerUserCommands(bot) {
    registerUserPostHandlers(bot);
    bot.on('message', async (msg) => {
        if (msg.chat.type !== 'private') return;
        if (msg.text?.startsWith('/')) return;
        // Input for an admin flow belongs to the admin listener alone.
        if (isAwaitingAdminInput(msg.from.id)) return;
        const handled = await handleUserPostInput(bot, msg);
        if (handled) return;

        const supportHandled = await handleSupportInput(bot, msg);
        if (supportHandled) return;

        const restartHandled = await handleUserRestartInput(bot, msg);
        if (restartHandled) return;

        const banRequestHandled = await handleBanRequestInput(bot, msg);
        if (banRequestHandled) return;

        // Optional, short-lived prompts go last so they never take a message
        // meant for one of the flows above.
        const ratingHandled = await handleRatingInput(bot, msg);
        if (ratingHandled) return;

        const alertsHandled = await handleAlertsInput(bot, msg);
        if (alertsHandled) return;
    });
    bot.onText(/^\/start(?:\s+(.+))?$/, async (msg, match) => {
        const payload = match[1];
        const chatId = msg.chat.id;
        bot.deleteMessage(chatId, msg.message_id).catch(() => {});
        if (payload && payload.startsWith('bid_')) {
            const parts = payload.split('_');
            if (parts.length === 3) {
                const targetChatId = -Math.abs(Number(parts[1]));
                const targetMessageId = Number(parts[2]);
                if (!Number.isFinite(targetChatId) || !Number.isFinite(targetMessageId)) {
                    logAuctionNotFound('bid_deep_link_unparsable', targetChatId, targetMessageId, { user_id: msg.from.id, payload });
                    return bot.sendMessage(chatId, t('bid.not_found'), { parse_mode: 'HTML' }).catch(() => {});
                }
                const row = q.getAuction.get(targetChatId, targetMessageId);
                if (!row) {
                    logAuctionNotFound('bid_deep_link', targetChatId, targetMessageId, { user_id: msg.from.id });
                    // message_id 0 is the placeholder a post carries until its
                    // keyboard is attached: the lot is real, its buttons just
                    // aren't wired to it yet, so don't send the user away.
                    const text = targetMessageId === 0 ? t('bid.still_publishing') : t('bid.not_found');
                    return bot.sendMessage(chatId, text, { parse_mode: 'HTML' }).catch(() => {});
                }
                const now = new Date();
                const end = new Date(row.end_at);
                if (now >= end || row.status !== 'active') {
                    await closeAuction(bot, targetChatId, targetMessageId).catch(e => console.error('closeAuction (bid deep-link) failed:', e.message));
                    return bot.sendMessage(chatId, t('bid.finished'), { parse_mode: 'HTML' }).catch(() => {});
                }
                if (isBanned(msg.from.id)) {
                    return bot.sendMessage(chatId, t('ban.banned_text'), { parse_mode: 'HTML' }).catch(() => {});
                }
                // No @username means the seller would have no handle to reach
                // the winner once the auction closes. Block it here rather than
                // offer a confirm button that the confbid handler will reject.
                if (!msg.from.username) {
                    return bot.sendMessage(chatId, t('bid.no_username_text'), { parse_mode: 'HTML' }).catch(() => {});
                }
                const newPrice = row.leader_id ? row.current_price + row.step : row.current_price;
                const messageText = t('bid.confirm_text', {
                    title: row.full_text || row.title,
                    price: newPrice
                }) + sellerRatingLine(row);
                const replyMarkup = confirmBidKb(targetChatId, targetMessageId, newPrice);
                if (row.photo_id) {
                    await bot.sendPhoto(chatId, row.photo_id, {
                        caption: truncateCaption(messageText),
                        parse_mode: 'HTML',
                        reply_markup: replyMarkup
                    });
                } else {
                    await bot.sendMessage(chatId, messageText, {
                        parse_mode: 'HTML',
                        reply_markup: replyMarkup
                    });
                }
            }
        } else if (payload && payload.startsWith('notify_')) {
            const parts = payload.split('_');
            if (parts.length === 3) {
                const targetChatId = -Math.abs(Number(parts[1]));
                const targetMessageId = Number(parts[2]);
                if (!Number.isFinite(targetChatId) || !Number.isFinite(targetMessageId)) {
                    logAuctionNotFound('notify_deep_link_unparsable', targetChatId, targetMessageId, { user_id: msg.from.id, payload });
                    return bot.sendMessage(chatId, t('bid.not_found'), { parse_mode: 'HTML' }).catch(() => {});
                }
                const row = q.getAuction.get(targetChatId, targetMessageId);
                if (!row) {
                    logAuctionNotFound('notify_deep_link', targetChatId, targetMessageId, { user_id: msg.from.id });
                    // message_id 0 is the placeholder a post carries until its
                    // keyboard is attached: the lot is real, its buttons just
                    // aren't wired to it yet, so don't send the user away.
                    const text = targetMessageId === 0 ? t('bid.still_publishing') : t('bid.not_found');
                    return bot.sendMessage(chatId, text, { parse_mode: 'HTML' }).catch(() => {});
                }
                const now = new Date();
                const end = new Date(row.end_at);
                if (now >= end || row.status !== 'active') {
                    await closeAuction(bot, targetChatId, targetMessageId).catch(e => console.error('closeAuction (notify deep-link) failed:', e.message));
                    return bot.sendMessage(chatId, t('bid.finished'), { parse_mode: 'HTML' }).catch(() => {});
                }
                const existing = q.getNotification.get(targetChatId, targetMessageId, msg.from.id);
                const text = existing 
                    ? t('admin.notify_already_set', { title: row.title, hours: existing.hours })
                    : t('admin.notify_welcome', { title: row.title, hours: 1 });
                await bot.sendMessage(chatId, text, {
                    parse_mode: 'HTML',
                    reply_markup: makeNotifyKb(targetChatId, targetMessageId, !!existing)
                });
            }
        } else if (payload === 'post' && msg.chat.type === 'private') {
            // "Add auction" button on the website's /auctions page.
            await beginUserPost(bot, chatId, msg.from);
        } else if (payload === 'alerts' && msg.chat.type === 'private') {
            // "Notify me" button on the website's sold items and finished lots.
            await showAlertsScreen(bot, chatId, msg.from.id);
        } else {
            await bot.sendMessage(chatId, t('bid.welcome'), { parse_mode: 'HTML' });
        }
    });
    bot.onText(/^\/about$/, async (msg) => {
        await bot.sendMessage(msg.chat.id, t('bid.about_text', { version: BOT_VERSION }), { parse_mode: 'HTML' });
    });
    bot.onText(/^\/menu$/, async (msg) => {
        bot.deleteMessage(msg.chat.id, msg.message_id).catch(() => {});
        await bot.sendMessage(msg.chat.id, t('bid.menu_header'), {
            parse_mode: 'HTML',
            reply_markup: makeUserMenuKb(q.countPendingAuctionsByUser.get(msg.from.id).count)
        });
    });
    /**
     * Opens an auction carousel on its first item, or says the list is empty.
     */
    async function sendAuctionCarousel(chatId, auctions, noItemsKey, prefix, formatter) {
        if (auctions.length === 0) {
            return bot.sendMessage(chatId, t(noItemsKey), { parse_mode: 'HTML' });
        }
        const a = auctions[0];
        const caption = formatter(a);
        const replyMarkup = makeMyCarouselKb(0, auctions.length, prefix, a);
        if (a.photo_id) {
            await bot.sendPhoto(chatId, a.photo_id, {
                caption,
                parse_mode: 'HTML',
                reply_markup: replyMarkup
            });
        } else {
            await bot.sendMessage(chatId, caption, {
                parse_mode: 'HTML',
                reply_markup: replyMarkup,
                link_preview_options: { is_disabled: true }
            });
        }
    }
    /**
     * The carousels a user can page through: where each one's lots come from,
     * what to say when it's empty and how a lot is captioned. The key is also
     * the callback prefix of its prev/next buttons.
     */
    const CAROUSELS = {
        my: { list: (u) => q.getParticipatingAuctions.all(u), empty: 'bid.no_my_active', format: (a, u) => formatMyAuctionCaption(a, u) },
        won: { list: (u) => q.getWonAuctions.all(u), empty: 'bid.no_won', format: (a) => formatWonAuctionCaption(a) },
        watchlist: { list: (u) => q.getWatchlistAuctions.all(u), empty: 'bid.no_watchlist', format: (a) => formatWatchlistAuctionCaption(a) },
        // Everything the user posted, from before /my had tabs: old messages still page through it.
        created: { list: (u) => q.getCreatedAuctions.all(u), empty: 'bid.no_created', format: (a) => formatCreatedAuctionCaption(a) },
        created_active: { list: (u) => q.getCreatedActiveAuctions.all(u), empty: 'bid.no_created_active', format: (a) => formatCreatedAuctionCaption(a) },
        created_finished: { list: (u) => q.getCreatedFinishedAuctions.all(u), empty: 'bid.no_created_finished', format: (a) => formatCreatedAuctionCaption(a) },
    };
    const CAROUSEL_NAV = new RegExp(`^(${Object.keys(CAROUSELS).join('|')})_(prev|next):(\\d+)$`);

    /** The /my tabs: the user's running, finished and still-in-review lots, with counts. */
    function myTabs(userId) {
        const { active, finished } = q.countCreatedAuctionsByStatus.get(userId);
        const drafts = q.countPendingAuctionsByUser.get(userId).count;
        return {
            text: t('bid.my_tabs_header'),
            opts: { parse_mode: 'HTML', reply_markup: makeMyLotsTabsKb({ active, finished, drafts }) }
        };
    }

    // Auctions the user posted, split into running, finished and awaiting review.
    bot.onText(/^\/my$/, async (msg) => {
        const { text, opts } = myTabs(msg.from.id);
        await bot.sendMessage(msg.chat.id, text, opts);
    });
    // Active auctions the user has bid on.
    bot.onText(/^\/bids$/, async (msg) => {
        const userId = msg.from.id;
        await sendAuctionCarousel(msg.chat.id, q.getParticipatingAuctions.all(userId),
            'bid.no_my_active', 'my', (a) => formatMyAuctionCaption(a, userId));
    });
    bot.on('callback_query', async (query) => {
        const { data, message, from } = query;
        const chatId = message.chat.id;
        const messageId = message.message_id;
        const userId = from.id;
        const carouselMatch = data.match(CAROUSEL_NAV);
        if (carouselMatch) {
            const [, prefix, action, index] = carouselMatch;
            const carousel = CAROUSELS[prefix];
            const currentIndex = parseInt(index, 10);
            const auctions = carousel.list(userId);
            if (auctions.length === 0) {
                await bot.answerCallbackQuery(query.id, { text: t(carousel.empty), show_alert: true }).catch(() => {});
                return bot.deleteMessage(chatId, messageId).catch(() => {});
            }
            let nextIndex;
            if (action === 'prev') {
                nextIndex = (currentIndex - 1 + auctions.length) % auctions.length;
            } else {
                nextIndex = (currentIndex + 1) % auctions.length;
            }
            const a = auctions[nextIndex];
            const caption = carousel.format(a, userId);
            const replyMarkup = makeMyCarouselKb(nextIndex, auctions.length, prefix, a);
            await bot.answerCallbackQuery(query.id).catch(() => {});
            try {
                if (a.photo_id) {
                    if (message.photo) {
                        await bot.editMessageMedia({
                            type: 'photo',
                            media: a.photo_id,
                            caption: caption,
                            parse_mode: 'HTML'
                        }, {
                            chat_id: chatId,
                            message_id: messageId,
                            reply_markup: replyMarkup
                        });
                    } else {
                        await bot.deleteMessage(chatId, messageId).catch(() => {});
                        await bot.sendPhoto(chatId, a.photo_id, {
                            caption,
                            parse_mode: 'HTML',
                            reply_markup: replyMarkup
                        });
                    }
                } else {
                    if (message.photo) {
                        await bot.deleteMessage(chatId, messageId).catch(() => {});
                        await bot.sendMessage(chatId, caption, {
                            parse_mode: 'HTML',
                            reply_markup: replyMarkup,
                            link_preview_options: { is_disabled: true }
                        });
                    } else {
                        await bot.editMessageText(caption, {
                            chat_id: chatId,
                            message_id: messageId,
                            parse_mode: 'HTML',
                            reply_markup: replyMarkup,
                            link_preview_options: { is_disabled: true }
                        });
                    }
                }
            } catch (err) {
                console.error('Error updating carousel:', err.message);
            }
            return;
        }
        if (data === 'created_summary') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            await bot.sendMessage(chatId, formatSellerSummary(userId), { parse_mode: 'HTML' });
            return;
        }
        if (data === 'menu_won' || data === 'menu_my' || data === 'menu_watchlist') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const prefix = data.slice('menu_'.length);
            const carousel = CAROUSELS[prefix];
            await sendAuctionCarousel(chatId, carousel.list(userId), carousel.empty, prefix, (a) => carousel.format(a, userId));
            return;
        }
        // The /my tabs, opened from the menu (edits it in place) or from a
        // carousel's back button (a photo can't turn into text, so it's replaced).
        if (data === 'menu_created' || data === 'my_tabs') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const { text, opts } = myTabs(userId);
            if (data === 'menu_created' && !message.photo) {
                await safeEditMessage(bot, chatId, messageId, text, opts)
                    .catch(() => bot.sendMessage(chatId, text, opts).catch(() => {}));
            } else {
                await bot.deleteMessage(chatId, messageId).catch(() => {});
                await bot.sendMessage(chatId, text, opts);
            }
            return;
        }
        const tabMatch = data.match(/^my_tab:(active|finished)$/);
        if (tabMatch) {
            const prefix = `created_${tabMatch[1]}`;
            const carousel = CAROUSELS[prefix];
            const auctions = carousel.list(userId);
            if (auctions.length === 0) {
                await bot.answerCallbackQuery(query.id, { text: t(carousel.empty), show_alert: true }).catch(() => {});
                return;
            }
            await bot.answerCallbackQuery(query.id).catch(() => {});
            await bot.deleteMessage(chatId, messageId).catch(() => {});
            await sendAuctionCarousel(chatId, auctions, carousel.empty, prefix, (a) => carousel.format(a, userId));
            return;
        }
        if (data.startsWith('request_restart:')) {
            const [, chatIdParam, messageIdParam] = data.split(':');
            const targetChatId = Number(chatIdParam);
            const targetMessageId = Number(messageIdParam);
            const row = q.getAuction.get(targetChatId, targetMessageId);
            if (!row) {
                logAuctionNotFound('request_restart', targetChatId, targetMessageId, { user_id: userId });
                return bot.answerCallbackQuery(query.id, { text: t('bid.not_found'), show_alert: true });
            }
            // A restart puts the lot back up for sale — same as submitting one.
            if (isBanned(userId)) {
                await bot.answerCallbackQuery(query.id, { text: t('ban.banned_alert_self'), show_alert: true }).catch(() => {});
                return;
            }

            await bot.answerCallbackQuery(query.id).catch(() => {});
            
            restartSessions.set(userId, {
                step: 'PRICE',
                data: {
                    userId,
                    chatId: targetChatId,
                    msgId: targetMessageId,
                    oldPrice: row.min_bid,
                    oldStep: row.step,
                    title: row.title
                }
            });

            await bot.sendMessage(chatId, t('admin.restart_step_min_bid', { price: row.min_bid }), {
                parse_mode: 'HTML',
                reply_markup: makeUserRestartCancelKb(true)
            });
            return;
        }

        if (data === 'restart_skip') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const session = restartSessions.get(userId);
            if (!session) return;

            if (session.step === 'PRICE') {
                session.data.min_bid = session.data.oldPrice;
                session.step = 'STEP';
                await bot.sendMessage(chatId, t('admin.restart_step_step', { step: session.data.oldStep }), {
                    parse_mode: 'HTML',
                    reply_markup: makeUserRestartCancelKb(true)
                });
            } else if (session.step === 'STEP') {
                session.data.step = session.data.oldStep;
                await goToRestartDurationStep(bot, chatId, session);
            }
            return;
        }

        if (data === 'restart_cancel') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            restartSessions.delete(userId);
            await bot.sendMessage(chatId, t('admin.restart_cancelled'), { parse_mode: 'HTML' });
            return;
        }

        if (data.startsWith('restart_dur:')) {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const session = restartSessions.get(userId);
            if (!session || session.step !== 'DURATION') return;

            session.data.duration_days = parseInt(data.split(':')[1]);
            await goToRestartTimeStep(bot, chatId, session);
            return;
        }

        if (data.startsWith('restart_time:')) {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const session = restartSessions.get(userId);
            if (!session || session.step !== 'TIME') return;

            session.data.hour = parseInt(data.split(':')[1]);

            // Consume the session synchronously BEFORE the slow admin-broadcast
            // await below, so a rapid double-tap can't send the request twice.
            const { data: d } = session;
            restartSessions.delete(userId);

            // Banned while the request was being filled in.
            if (isBanned(userId)) {
                await bot.sendMessage(chatId, t('ban.banned_text'), { parse_mode: 'HTML' });
                return;
            }

            // Drop the claim an earlier settled request left on this auction —
            // a rejection keeps it for good — so admins can act on this new one
            // instead of being told it was "already processed".
            q.reopenRestartRequest.run(d.chatId, d.msgId);

            const userName = from.first_name + (from.last_name ? ' ' + from.last_name : '');

            // Keep it for the admin-panel restart queue until an admin settles it.
            q.upsertRestartRequest.run({
                chat_id: d.chatId,
                message_id: d.msgId,
                user_id: userId,
                user_name: userName,
                min_bid: d.min_bid,
                step: d.step,
                duration_days: d.duration_days,
                hour: d.hour
            });

            // Send request to admins
            const admins = q.getAllAdmins.all();
            const link = getAuctionLink(d.chatId, d.msgId);
            const restartText = t('admin.post_restart_request', {
                user_id: userId,
                user_href: userHref(userId, from.username),
                name: userName,
                link: link,
                title: d.title,
                price: d.min_bid,
                step: d.step,
                duration: d.duration_days,
                time: d.hour,
                cur: q.getSetting.get('CURRENCY')?.value || '₴'
            });
            const restartKb = makeAdminRestartRequestKb(userId, d.chatId, d.msgId, d);
            await Promise.allSettled(admins.map(admin =>
                bot.sendMessage(admin.user_id, restartText, {
                    parse_mode: 'HTML',
                    reply_markup: restartKb
                }).catch(() => {})
            ));

            await bot.sendMessage(chatId, t('admin.post_restart_sent'), { parse_mode: 'HTML' });
            return;
        }
    });
    registerSupportHandlers(bot);
    registerBanRequestHandlers(bot);
    registerPrefsHandlers(bot);
    registerRatingHandlers(bot);
    registerSecondChanceHandlers(bot);
    bot.onText(/^\/won$/, async (msg) => {
        const userId = msg.from.id;
        const chatId = msg.chat.id;
        const auctions = q.getWonAuctions.all(userId);
        if (auctions.length === 0) {
            return bot.sendMessage(chatId, t('bid.no_won'), { parse_mode: 'HTML' });
        }
        const a = auctions[0];
        const caption = formatWonAuctionCaption(a);
        const replyMarkup = makeMyCarouselKb(0, auctions.length, 'won', a);
        if (a.photo_id) {
            await bot.sendPhoto(chatId, a.photo_id, {
                caption,
                parse_mode: 'HTML',
                reply_markup: replyMarkup
            });
        } else {
            await bot.sendMessage(chatId, caption, {
                parse_mode: 'HTML',
                reply_markup: replyMarkup,
                link_preview_options: { is_disabled: true }
            });
        }
    });
}

async function handleUserRestartInput(bot, msg) {
    const userId = msg.from.id;
    const session = restartSessions.get(userId);
    if (!session) return false;

    const text = msg.text;
    const chatId = msg.chat.id;

    if (session.step === 'PRICE') {
        const price = parseAmount(text);
        if (price === null) {
            await bot.sendMessage(chatId, t('admin.invalid_number'), { parse_mode: 'HTML' });
            return true;
        }
        if (price > Number.MAX_SAFE_INTEGER) {
            await bot.sendMessage(chatId, t('bid.error_too_high'), { parse_mode: 'HTML' });
            return true;
        }
        session.data.min_bid = price;
        session.step = 'STEP';
        await bot.sendMessage(chatId, t('admin.restart_step_step', { step: session.data.oldStep }), {
            parse_mode: 'HTML',
            reply_markup: makeUserRestartCancelKb(true)
        });
        return true;
    }

    if (session.step === 'STEP') {
        const step = parseAmount(text);
        if (step === null || step <= 0) {
            await bot.sendMessage(chatId, t('admin.invalid_number'), { parse_mode: 'HTML' });
            return true;
        }
        if (step > Number.MAX_SAFE_INTEGER) {
            await bot.sendMessage(chatId, t('bid.error_too_high'), { parse_mode: 'HTML' });
            return true;
        }
        session.data.step = step;
        await goToRestartDurationStep(bot, chatId, session);
        return true;
    }

    return false;
}

async function goToRestartDurationStep(bot, chatId, session) {
    session.step = 'DURATION';
    await bot.sendMessage(chatId, t('admin.restart_step_duration'), {
        parse_mode: 'HTML',
        reply_markup: makeUserRestartDurationKb()
    });
}

async function goToRestartTimeStep(bot, chatId, session) {
    session.step = 'TIME';
    await bot.sendMessage(chatId, t('admin.restart_step_time'), {
        parse_mode: 'HTML',
        reply_markup: makeUserRestartTimeKb()
    });
}
