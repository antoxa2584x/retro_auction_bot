import {BOT_USERNAME, isUserPostEnabled, getContactNickname} from '../config/env.js';
import {t, getCurrency} from '../services/i18n.js';
import { q } from '../services/db.js';
import { adminContactLabel, adminContactValue, stripHtml } from './utils.js';
import { decodeEntities } from './html.js';
import { getBanTarget, isBanned, isAdminUser } from '../services/bans.js';
import { getRatingTarget } from '../services/ratings.js';
import { canOfferSecondChance, hasOtherBidder } from '../services/secondChance.js';

/**
 * Creates the main auction keyboard for the channel post.
 *
 * @param {number} chatId - The chat ID of the channel.
 * @param {number} msgId - The message ID of the post.
 * @param {number} price - Current price to display.
 * @param {number} bidsCount - Number of bids made.
 * @returns {Object} Inline keyboard object.
 */
export function makeKb(chatId, msgId, price, bidsCount) {
    let t_price;
    const cur = getCurrency();
    if (bidsCount === 0) {
        t_price = `🟡 ${price} ${cur}`;
    } else if (bidsCount < 10) {
        t_price = `🟢 ${price} ${cur}`;
    } else {
        t_price = `🔥 ${price} ${cur}`;
    }

    const absChatId = Math.abs(chatId);
    const username = BOT_USERNAME || 'bot'; // Fallback if not yet set
    const url = `https://t.me/${username}?start=bid_${absChatId}_${msgId}`;
    const notifyUrl = `https://t.me/${username}?start=notify_${absChatId}_${msgId}`;

    return {
        inline_keyboard: [
            [{text: t('admin.kb.subscribe'), url: notifyUrl}],
            [
                {text: t_price, url: url, style: 'success'},
                {
                    text: t('bid.kb.bids_count', {count: bidsCount}),
                    callback_data: `info:${chatId}:${msgId}`,
                    style: 'primary'
                }
            ]
        ]
    };
}

/**
 * Creates the keyboard for setting notifications.
 *
 * @param {number} chatId - Chat ID.
 * @param {number} messageId - Message ID.
 * @param {boolean} alreadySet - If user already has a notification.
 * @returns {Object} Inline keyboard object.
 */
export function makeNotifyKb(chatId, messageId, alreadySet = false) {
    const buttons = [
        [
            {text: t('admin.kb.notify_1h'), callback_data: `set_notify:${chatId}:${messageId}:1`},
            {text: t('admin.kb.notify_2h'), callback_data: `set_notify:${chatId}:${messageId}:2`},
            {text: t('admin.kb.notify_3h'), callback_data: `set_notify:${chatId}:${messageId}:3`}
        ],
        [
            {text: t('admin.kb.notify_6h'), callback_data: `set_notify:${chatId}:${messageId}:6`},
            {text: t('admin.kb.notify_12h'), callback_data: `set_notify:${chatId}:${messageId}:12`}
        ]
    ];

    if (alreadySet) {
        buttons.push([{
            text: t('admin.kb.notify_remove'),
            callback_data: `rem_notify:${chatId}:${messageId}`,
            style: 'danger'
        }]);
    }

    buttons.push([{text: t('common.cancel'), callback_data: 'cancel_notify', style: 'danger'}]);

    return {inline_keyboard: buttons};
}

/**
 * Creates the user menu keyboard.
 *
 * @param {number} [pendingCount=0] - The user's submissions awaiting review;
 *   the entry for withdrawing them only shows when there are some.
 * @returns {Object} Inline keyboard object.
 */
export function makeUserMenuKb(pendingCount = 0) {
    const buttons = [
        [{text: t('bid.kb.menu_won'), callback_data: 'menu_won'}],
        [{text: t('bid.kb.menu_my'), callback_data: 'menu_my'}],
        [{text: t('bid.kb.menu_watchlist'), callback_data: 'menu_watchlist'}],
        [{text: t('bid.kb.menu_created'), callback_data: 'menu_created'}],
    ];

    if (pendingCount > 0) {
        buttons.push([{text: t('bid.kb.menu_pending', {count: pendingCount}), callback_data: 'menu_pending'}]);
    }

    buttons.push(
        [{text: t('alerts.kb.menu'), callback_data: 'menu_alerts'}],
        [{text: t('prefs.kb.menu'), callback_data: 'menu_prefs'}],
        [{text: t('admin.kb.support'), callback_data: 'support_contact'}]
    );

    if (isUserPostEnabled()) {
        buttons.push([{text: t('bid.kb.post_new'), callback_data: 'user_post', style: 'success'}]);
    }

    return {
        inline_keyboard: buttons
    };
}

/**
 * Lists a user's submissions awaiting review, one cancel button each.
 *
 * @param {Array} pending - The user's pending_auctions rows.
 * @returns {Object} Inline keyboard object.
 */
export function makeUserPendingKb(pending) {
    const buttons = pending.map(p => [{
        text: t('bid.kb.pending_cancel_item', {title: truncateLabel(decodeEntities(stripHtml(p.title || '')))}),
        callback_data: `user_pen_cancel:${p.id}`
    }]);
    buttons.push([{text: t('common.back'), callback_data: 'menu_back'}]);
    return {inline_keyboard: buttons};
}

/**
 * Confirmation step before a user withdraws a submission.
 *
 * @param {number} id - pending_auctions id.
 * @returns {Object} Inline keyboard object.
 */
export function makeUserPendingCancelKb(id) {
    return {
        inline_keyboard: [
            [{text: t('bid.kb.pending_cancel_yes'), callback_data: `user_pen_cancel_yes:${id}`, style: 'danger'}],
            [{text: t('common.back'), callback_data: 'menu_pending'}]
        ]
    };
}

/** Keeps a lot title short enough to read on a button. */
function truncateLabel(text, max = 40) {
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

/**
 * Creates the keyboard for managing pending auctions.
 * 
 * @param {Array} pending - List of pending auctions.
 * @param {number} [restartCount] - Number of open restart requests.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminPendingKb(pending, restartCount = 0) {
    const buttons = pending.map(p => {
        const user = q.getUserFromAnywhere.get(p.user_id, p.user_id, p.user_id, p.user_id);
        const name = user?.name || p.user_id;
        return [{
            text: `⏳ ${decodeEntities(p.title)} (${name})`,
            callback_data: `adm_pen_view:${p.id}`
        }];
    });

    buttons.push([{ text: t('admin.kb.restart_queue', { count: restartCount }), callback_data: 'adm_restart_queue' }]);
    buttons.push([{ text: t('admin.kb.back_to_panel'), callback_data: 'adm_list' }]);

    return { inline_keyboard: buttons };
}

/**
 * Creates the keyboard listing users' open restart requests.
 *
 * @param {Array} requests - Rows from getRestartRequests.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminRestartQueueKb(requests) {
    const buttons = requests.map(r => [{
        text: `🔄 ${decodeEntities(r.title)} (${r.user_name || r.user_id})`,
        callback_data: `adm_rq_view:${r.chat_id}:${r.message_id}`
    }]);
    buttons.push([{ text: t('common.back'), callback_data: 'adm_pending' }]);
    return { inline_keyboard: buttons };
}

/**
 * Creates the keyboard for a single pending auction view.
 * 
 * @param {number} id - Pending auction ID.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminPendingViewKb(id) {
    return {
        inline_keyboard: [
            [
                { text: t('admin.kb.approve'), callback_data: `adm_pen_approve:${id}`, style: 'success' },
                { text: t('admin.kb.reject'), callback_data: `adm_pen_reject:${id}`, style: 'danger' }
            ],
            [{ text: t('common.back'), callback_data: 'adm_pending' }]
        ]
    };
}

/**
 * Predefined rejection reasons offered as quick-select buttons. `label` is the
 * short caption shown on the button and quoted back to the user as the reason;
 * the optional `details` key is appended to that notification to explain how the
 * user can fix the problem. Reasons with `showRules` also get a link to the
 * configured rules page, when one is set. The index into this array (1-based) is
 * what the reject-reason callback carries, so the keyboard and the handler stay
 * in sync.
 * @type {{label: string, details?: string, showRules?: boolean}[]}
 */
export const REJECT_REASONS = [
    {
        label: 'admin.pending_auction_reject_reason_1',
        details: 'admin.pending_auction_reject_reason_1_details'
    },
    {
        label: 'admin.pending_auction_reject_reason_2',
        details: 'admin.pending_auction_reject_reason_2_details',
        showRules: true
    },
    {
        label: 'admin.pending_auction_reject_reason_3',
        details: 'admin.pending_auction_reject_reason_3_details'
    },
    {
        label: 'admin.pending_auction_reject_reason_4',
        details: 'admin.pending_auction_reject_reason_4_details'
    },
    {
        label: 'admin.pending_auction_reject_reason_5',
        details: 'admin.pending_auction_reject_reason_5_details'
    },
    {
        label: 'admin.pending_auction_reject_reason_6',
        details: 'admin.pending_auction_reject_reason_6_details'
    }
];

/**
 * Creates the keyboard for entering rejection reason.
 *
 * @param {number} id - Pending auction ID.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminPendingRejectKb(id) {
    const reasonRows = REJECT_REASONS.map((reason, i) => ([
        { text: t(reason.label), callback_data: `adm_pen_reject_reason:${id}:${i + 1}` }
    ]));
    return {
        inline_keyboard: [
            ...reasonRows,
            [{ text: t('admin.pending_auction_reject_no_reason'), callback_data: `adm_pen_reject_confirm:${id}` }],
            [{ text: t('common.cancel'), callback_data: 'adm_pen_reject_cancel', style: 'danger' }]
        ]
    };
}

/**
 * Creates the main admin panel keyboard.
 *
 * @param {number} [banRequestCount] - Ban requests awaiting a decision.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminPanelKb(banRequestCount = 0) {
    return {
        inline_keyboard: [
            [{text: t('admin.kb.view_active'), callback_data: 'adm_active'}],
            [{text: t('admin.kb.view_finished'), callback_data: 'adm_finished'}],
            [{text: t('admin.kb.pending_auctions'), callback_data: 'adm_pending'}],
            [{text: t('admin.kb.support_history'), callback_data: 'adm_support_history'}],
            [{
                text: banRequestCount > 0 ? t('ban.kb.panel_with_requests', {count: banRequestCount}) : t('ban.kb.panel'),
                callback_data: 'adm_bans'
            }],
            [{text: t('admin.post_new'), callback_data: 'adm_post', style: 'success'}],
            [{text: t('admin.kb.broadcast'), callback_data: 'adm_broadcast', style: 'primary'}],
            [{text: t('admin.kb.settings'), callback_data: 'adm_settings', style: 'danger'}]
        ]
    };
}

/**
 * Creates the admin panel keyboard with a list of active auctions.
 *
 * @param {Array} auctions - List of active auction objects.
 * @param {number} page - Current page number.
 * @param {number} totalCount - Total count of active auctions.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminActiveKb(auctions, page = 0, totalCount = 0) {
    const cur = getCurrency();
    const buttons = auctions.map(a => {
        let emoji = '🚀';
        if (a.participants_count === 0) {
            emoji = '⚪';
        } else if (a.participants_count < 10) {
            emoji = '🟢';
        } else {
            emoji = '🔥';
        }
        return [{
            text: `${emoji} ${decodeEntities(a.title)} - ${a.current_price} ${cur}`,
            callback_data: `adm_view:${a.chat_id}:${a.message_id}`
        }];
    });

    // Pagination
    const totalPages = Math.ceil(totalCount / 10);
    if (totalPages > 1) {
        const row = [];
        if (page > 0) {
            row.push({ text: '⬅️', callback_data: `adm_active:${page - 1}` });
        }
        row.push({ text: `${page + 1} / ${totalPages}`, callback_data: 'none' });
        if (page < totalPages - 1) {
            row.push({ text: '➡️', callback_data: `adm_active:${page + 1}` });
        }
        buttons.push(row);
    }

    buttons.push([{text: t('admin.kb.fix_keyboards'), callback_data: 'adm_fix_kb'}]);
    buttons.push([{text: t('admin.kb.back_to_panel'), callback_data: 'adm_list', style: 'primary'}]);
    return {inline_keyboard: buttons};
}

/** Support messages listed per page of the history panel. */
export const SUPPORT_HISTORY_PAGE_SIZE = 10;

/**
 * Creates a keyboard for support messages history.
 * 
 * @param {Array} messages - Support messages on the current page.
 * @param {number} [page=0] - Zero-based page index.
 * @param {number} [totalCount=0] - Total messages across all pages.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminSupportHistoryKb(messages, page = 0, totalCount = 0) {
    const buttons = (messages || []).map(m => {
        const date = m.created_at ? new Date(m.created_at).toLocaleDateString('uk-UA', { day: '2-digit', month: '2-digit' }) : '??.??';
        const status = m.status === 'open' ? '✉️' : '✅';
        // A photo-only ticket has no text to preview — mark it so the row
        // isn't an anonymous '...' in the list.
        const preview = m.message && m.message.trim() ? m.message.trim() : (m.photo_ids ? '📷' : '...');
        const truncatedMessage = preview.length > 20 ? preview.substring(0, 20) + '...' : preview;
        return [{
            // The page travels with the message so "back" from the detail view
            // returns to the page the admin opened it from.
            text: `${status} ${date} | ${m.user_name || 'User'}: ${truncatedMessage}`,
            callback_data: `adm_support_view:${m.id}:${page}`
        }];
    });

    const totalPages = Math.ceil(totalCount / SUPPORT_HISTORY_PAGE_SIZE);
    if (totalPages > 1) {
        const row = [];
        if (page > 0) {
            row.push({ text: '⬅️', callback_data: `adm_support_history:${page - 1}` });
        }
        row.push({ text: `${page + 1} / ${totalPages}`, callback_data: 'none' });
        if (page < totalPages - 1) {
            row.push({ text: '➡️', callback_data: `adm_support_history:${page + 1}` });
        }
        buttons.push(row);
    }

    buttons.push([{ text: t('admin.kb.back_to_panel'), callback_data: 'adm_list' }]);
    return { inline_keyboard: buttons };
}

/**
 * Creates a keyboard for viewing a specific support message.
 * 
 * @param {Object} message - Support message object.
 * @param {number} [page=0] - History page to return to.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminSupportViewKb(message, page = 0, photoCount = 0) {
    const buttons = [];
    // A photo-only answer is still an answer, so it counts as a reply even
    // though admin_reply is empty — otherwise the button would invite a second
    // reply to a ticket that was already handled.
    const hasReply = (message.admin_reply && String(message.admin_reply).trim() !== '')
        || !!message.reply_photo_ids;
    const canReply = message.status === 'open' || !hasReply;
    
    if (canReply) {
        buttons.push([{ text: t('admin.kb.reply'), callback_data: `support_reply:${message.id}` }]);
    }
    if (photoCount > 0) {
        buttons.push([{ text: t('support.kb_show_photos', { count: photoCount }), callback_data: `adm_support_photos:${message.id}` }]);
    }
    buttons.push([{ text: t('admin.kb.prev'), callback_data: `adm_support_history:${page}` }]);
    return { inline_keyboard: buttons };
}

/**
 * The "rate the buyer / seller" button of a finished lot, or null when the
 * viewer has no one to rate. Once rated it shows the score given; tapping it
 * then only says the rating is final.
 *
 * @param {Object} auction - Auction row.
 * @param {number} viewerId - User looking at the lot.
 * @returns {Object|null} Inline keyboard button.
 */
export function makeRateButton(auction, viewerId) {
    const target = getRatingTarget(auction, viewerId);
    if (!target) return null;
    const given = q.getRating.get(auction.chat_id, auction.message_id, viewerId, target.rateeId);
    const callback_data = `rate:${auction.chat_id}:${auction.message_id}`;
    if (given) {
        const label = target.role === 'buyer' ? 'rating.kb.rated_buyer' : 'rating.kb.rated_seller';
        return { text: t(label, { score: given.score > 0 ? '👍' : '👎' }), callback_data };
    }
    return { text: t(target.role === 'buyer' ? 'rating.kb.rate_buyer' : 'rating.kb.rate_seller'), callback_data };
}

/**
 * The /my tabs: the seller's running lots, finished lots and submissions still
 * awaiting review (the existing pending list), each with its count.
 *
 * @param {{active: number, finished: number, drafts: number}} counts
 * @returns {Object} Inline keyboard object.
 */
export function makeMyLotsTabsKb({ active, finished, drafts }) {
    return {
        inline_keyboard: [
            [{text: t('bid.kb.my_tab_active', {count: active}), callback_data: 'my_tab:active', style: 'success'}],
            [{text: t('bid.kb.my_tab_finished', {count: finished}), callback_data: 'my_tab:finished'}],
            [{text: t('bid.kb.my_tab_drafts', {count: drafts}), callback_data: 'menu_pending'}],
            [{text: t('stats.kb.summary'), callback_data: 'created_summary'}]
        ]
    };
}

/**
 * Creates a carousel navigation keyboard for "/my" or "/won" auctions.
 *
 * @param {number} index - Current auction index.
 * @param {number} total - Total number of auctions.
 * @param {string} [prefix='my'] - Prefix for callback data ('my', 'won', 'watchlist',
 *   'created', or a /my tab: 'created_active' / 'created_finished').
 * @param {Object} [auction] - Optional auction object to add more buttons.
 * @returns {Object} Inline keyboard object.
 */
export function makeMyCarouselKb(index, total, prefix = 'my', auction = null) {
    const buttons = [];
    // The seller's own lots, whether the old all-in-one list or one of the /my tabs.
    const isSeller = prefix === 'created' || prefix.startsWith('created_');
    
    if (isSeller && auction && auction.status === 'finished') {
        buttons.push([{
            text: t('bid.kb.request_restart'),
            callback_data: `request_restart:${auction.chat_id}:${auction.message_id}`,
            style: 'primary'
        }]);
    }

    // The seller can hand a lot whose winner didn't follow through to the next
    // bidder in line.
    if (isSeller && auction && canOfferSecondChance(auction, auction.creator_id) && hasOtherBidder(auction)) {
        buttons.push([{
            text: t('second_chance.kb.offer'),
            callback_data: `sc_ask:${auction.chat_id}:${auction.message_id}`
        }]);
    }

    // The seller can report the winner of their lot and the winner the seller.
    // In these lists the viewer is the seller ('created') or the winner ('won').
    if (auction && (isSeller || prefix === 'won')) {
        const role = isSeller ? 'winner' : 'owner';
        const viewerId = isSeller ? auction.creator_id : auction.leader_id;

        // ...and rate them, the same pairing as the ban request below.
        const rateButton = makeRateButton(auction, viewerId);
        if (rateButton) buttons.push([rateButton]);

        const targetId = getBanTarget(auction, viewerId, role);
        if (targetId && !isBanned(targetId)) {
            buttons.push([{
                text: t(role === 'winner' ? 'ban.kb.request_ban_winner' : 'ban.kb.request_ban_owner'),
                callback_data: `ban_req:${role === 'winner' ? 'w' : 'o'}:${auction.chat_id}:${auction.message_id}`,
                style: 'danger'
            }]);
        }
    }

    if (total > 1) {
        const row = [];
        row.push({text: t('admin.kb.prev'), callback_data: `${prefix}_prev:${index}`});
        row.push({text: `${index + 1} / ${total}`, callback_data: 'undefined'});
        row.push({text: t('admin.kb.next'), callback_data: `${prefix}_next:${index}`});
        buttons.push(row);
    }

    if (prefix === 'created') {
        buttons.push([{text: t('stats.kb.summary'), callback_data: 'created_summary'}]);
    } else if (isSeller) {
        // The tabs carry the summary button themselves.
        buttons.push([{text: t('common.back'), callback_data: 'my_tabs'}]);
    }

    return {inline_keyboard: buttons};
}

/**
 * Creates the duration selection keyboard for user auction post.
 * 
 * @returns {Object} Inline keyboard object.
 */
export function makeUserPostDurationKb() {
    const buttons = [];
    for (let i = 1; i <= 7; i += 2) {
        const row = [];
        row.push({ text: t(`bid.kb.days_${i}`), callback_data: `user_post_dur:${i}` });
        if (i + 1 <= 7) {
            row.push({ text: t(`bid.kb.days_${i + 1}`), callback_data: `user_post_dur:${i + 1}` });
        }
        buttons.push(row);
    }
    buttons.push([{ text: t('common.cancel'), callback_data: 'user_post_cancel', style: 'danger' }]);
    return { inline_keyboard: buttons };
}

/**
 * Creates the time selection keyboard for user auction post.
 * 
 * @returns {Object} Inline keyboard object.
 */
export function makeUserPostTimeKb() {
    const buttons = [];
    for (let h = 9; h <= 21; h += 3) {
        const row = [];
        row.push({ text: t('bid.kb.time_h', { h }), callback_data: `user_post_time:${h}` });
        if (h + 1 <= 21) row.push({ text: t('bid.kb.time_h', { h: h + 1 }), callback_data: `user_post_time:${h + 1}` });
        if (h + 2 <= 21) row.push({ text: t('bid.kb.time_h', { h: h + 2 }), callback_data: `user_post_time:${h + 2}` });
        buttons.push(row);
    }
    buttons.push([{ text: t('common.cancel'), callback_data: 'user_post_cancel', style: 'danger' }]);
    return { inline_keyboard: buttons };
}

/**
 * Creates a cancel keyboard for user restart.
 * 
 * @param {boolean} hasSkip - If it should have a skip button.
 * @returns {Object} Inline keyboard object.
 */
export function makeUserRestartCancelKb(hasSkip = false) {
    const row = [];
    if (hasSkip) {
        row.push({ text: t('admin.kb.skip'), callback_data: 'restart_skip' });
    }
    row.push({ text: t('common.cancel'), callback_data: 'restart_cancel', style: 'danger' });
    return { inline_keyboard: [row] };
}

/**
 * Creates the keyboard for selecting restart duration.
 *
 * @returns {Object} Inline keyboard object.
 */
export function makeUserRestartDurationKb() {
    const buttons = [];
    const row1 = [1, 2, 3, 4].map(d => ({ text: d.toString(), callback_data: `restart_dur:${d}` }));
    const row2 = [5, 6, 7].map(d => ({ text: d.toString(), callback_data: `restart_dur:${d}` }));
    buttons.push(row1);
    buttons.push(row2);
    buttons.push([{ text: t('common.cancel'), callback_data: 'restart_cancel', style: 'danger' }]);
    return { inline_keyboard: buttons };
}

/**
 * Creates the keyboard for selecting restart time.
 *
 * @returns {Object} Inline keyboard object.
 */
export function makeUserRestartTimeKb() {
    const buttons = [];
    for (let h = 18; h <= 21; h += 2) {
        const row = [];
        row.push({ text: t('bid.kb.time_h', { h }), callback_data: `restart_time:${h}` });
        if (h + 1 <= 21) row.push({ text: t('bid.kb.time_h', { h: h + 1 }), callback_data: `restart_time:${h + 1}` });
        buttons.push(row);
    }
    buttons.push([{ text: t('common.cancel'), callback_data: 'restart_cancel', style: 'danger' }]);
    return { inline_keyboard: buttons };
}

/**
 * Creates the admin restart approval keyboard.
 * 
 * @param {number} userId - User ID who requested restart.
 * @param {number} chatId - Auction chat ID.
 * @param {number} msgId - Auction message ID.
 * @param {Object} params - New parameters for restart.
 * @param {boolean} [withBack] - Add a back button to the restart queue.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminRestartRequestKb(userId, chatId, msgId, params = null, withBack = false) {
    let approveData = `adm_res_approve:${userId}:${chatId}:${msgId}`;
    if (params) {
        approveData += `:${params.min_bid}:${params.step}:${params.duration_days}:${params.hour}`;
    }
    const rows = [
        [
            { text: t('admin.kb.approve'), callback_data: approveData, style: 'success' },
            { text: t('admin.kb.reject'), callback_data: `adm_res_reject:${userId}:${chatId}:${msgId}`, style: 'danger' }
        ]
    ];
    if (withBack) rows.push([{ text: t('common.back'), callback_data: 'adm_restart_queue' }]);
    return { inline_keyboard: rows };
}

/**
 * Creates the admin settings keyboard.
 *
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminSettingsKb() {
    return {
        inline_keyboard: [
            [
                {text: t('admin.settings_main'), callback_data: 'adm_settings_main'},
                {text: t('admin.settings_template'), callback_data: 'adm_settings_template'},
                {text: t('admin.settings_defaults'), callback_data: 'adm_settings_defaults'}
            ],
            [{text: t('admin.settings_watermark'), callback_data: 'adm_settings_watermark'}],
            [{text: t('admin.settings_admins'), callback_data: 'adm_admins'}],
            [{text: `🌐 ${t('admin.lang_button')}`, callback_data: 'adm_lang'}],
            [{text: `💰 ${t('admin.cur_button')}`, callback_data: 'adm_cur'}],
            [{text: t('common.back'), callback_data: 'adm_list', style: 'primary'}]
        ]
    };
}

/**
 * Creates the admin settings keyboard for main configuration.
 *
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminSettingsMainKb() {
    return {
        inline_keyboard: [
            [{text: '📺 Channel ID', callback_data: 'set_conf:CHANNEL_ID'}],
            [{text: '🏷 Contact Nickname', callback_data: 'set_conf:CONTACT_NICKNAME'}],
            [{text: '🤖 OpenAI API Key', callback_data: 'set_conf:OPENAI_API_KEY'}],
            [{text: '🕒 Timezone', callback_data: 'set_conf:TZ'}],
            [{text: t('common.back'), callback_data: 'adm_settings', style: 'primary'}]
        ]
    };
}

/**
 * Creates the admin settings keyboard for auction template.
 *
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminSettingsTemplateKb() {
    return {
        inline_keyboard: [
            [{text: `📢 ${t('admin.auction_header')}`, callback_data: 'set_conf:AUCTION_HEADER'}],
            [{text: `💰 ${t('admin.auction_min_bid_text')}`, callback_data: 'set_conf:AUCTION_MIN_BID_TEXT'}],
            [{text: `💰 ${t('admin.auction_current_bid_text')}`, callback_data: 'set_conf:AUCTION_CURRENT_BID_TEXT'}],
            [{text: `📈 ${t('admin.auction_bid_step_text')}`, callback_data: 'set_conf:AUCTION_BID_STEP_TEXT'}],
            [{text: `🕘 ${t('admin.auction_end_date_text')}`, callback_data: 'set_conf:AUCTION_END_DATE_TEXT'}],
            [{text: `📝 ${t('admin.auction_footer')}`, callback_data: 'set_conf:AUCTION_FOOTER'}],
            [{text: t('common.back'), callback_data: 'adm_settings', style: 'primary'}]
        ]
    };
}

/**
 * Creates the admin settings keyboard for default values.
 *
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminSettingsDefaultsKb() {
    return {
        inline_keyboard: [
            [{text: `📅 ${t('admin.def_days')}`, callback_data: 'set_conf:DEFAULT_END_DAYS'}],
            [{text: `🕒 ${t('admin.def_time')}`, callback_data: 'set_conf:DEFAULT_END_TIME'}],
            [{text: `⏳ ${t('admin.def_continuous')}`, callback_data: 'set_conf:CONTINUOUS_MINUTES'}],
            [{text: `👤 ${t('admin.def_max_user_auctions')}`, callback_data: 'set_conf:MAX_USER_AUCTIONS'}],
            [{text: `📜 ${t('admin.def_rules_link')}`, callback_data: 'set_conf:RULES_LINK'}],
            [{text: `🏷 ${t('admin.def_categories')}`, callback_data: 'set_conf:CATEGORIES'}],
            [{text: `📝 ${t('admin.def_user_post_enabled')}`, callback_data: 'set_conf:USER_POST_ENABLED'}],
            [{text: `🖼 ${t('admin.def_post_format')}`, callback_data: 'set_conf:POST_FORMAT'}],
            [{text: t('common.back'), callback_data: 'adm_settings', style: 'primary'}]
        ]
    };
}

/**
 * Creates the watermark settings keyboard.
 *
 * @param {boolean} hasImage - Whether a watermark PNG has been uploaded.
 * @param {boolean} enabled - Whether watermarking is currently switched on.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminSettingsWatermarkKb(hasImage, enabled) {
    const rows = [
        [{text: hasImage ? t('admin.wm_replace') : t('admin.wm_upload'), callback_data: 'wm_upload'}]
    ];

    // Position/size/opacity/preview are meaningless without an image to place.
    if (hasImage) {
        rows.push(
            [{text: `${enabled ? '✅' : '❌'} ${t('admin.wm_enabled')}`, callback_data: 'wm_toggle'}],
            [{text: `📍 ${t('admin.wm_position')}`, callback_data: 'wm_position'}],
            [
                {text: `🔍 ${t('admin.wm_size')}`, callback_data: 'set_conf:WATERMARK_SCALE'},
                {text: `🌫 ${t('admin.wm_opacity')}`, callback_data: 'set_conf:WATERMARK_OPACITY'}
            ],
            [{text: `👁 ${t('admin.wm_preview')}`, callback_data: 'wm_preview'}],
            [{text: `🗑 ${t('admin.wm_delete')}`, callback_data: 'wm_delete', style: 'danger'}]
        );
    }

    rows.push([{text: t('common.back'), callback_data: 'adm_settings', style: 'primary'}]);
    return {inline_keyboard: rows};
}

/**
 * Creates the 3x3 watermark position picker, marking the active cell.
 *
 * @param {string[]} positions - The nine gravities, in grid order.
 * @param {string} current - Currently selected gravity.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminWatermarkPositionKb(positions, current) {
    const rows = [];
    for (let i = 0; i < positions.length; i += 3) {
        rows.push(positions.slice(i, i + 3).map(pos => ({
            text: pos === current ? `🔘 ${t(`admin.wm_pos_${pos}`)}` : t(`admin.wm_pos_${pos}`),
            callback_data: `wm_pos:${pos}`
        })));
    }
    rows.push([{text: t('common.back'), callback_data: 'adm_settings_watermark', style: 'primary'}]);
    return {inline_keyboard: rows};
}

/**
 * Creates the "is continuous" keyboard for post creation.
 *
 * @param {number} min - Extension minutes.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminPostContinuousKb(min) {
    return {
        inline_keyboard: [
            [
                {text: t('admin.continuous_yes', {min}), callback_data: 'post_cont:1', style: 'primary'},
                {text: t('admin.continuous_no'), callback_data: 'post_cont:0'}
            ],
            [{text: t('bid.kb.cancel'), callback_data: 'post_cancel', style: 'danger'}]
        ]
    };
}

/**
 * Creates the keyboard for selecting a bid step.
 *
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminPostStepKb() {
    return {
        inline_keyboard: [
            [
                {text: '10', callback_data: 'post_step:10'},
                {text: '25', callback_data: 'post_step:25'},
                {text: '50', callback_data: 'post_step:50'}
            ],
            [
                {text: '100', callback_data: 'post_step:100'},
                {text: '200', callback_data: 'post_step:200'},
                {text: t('admin.kb.custom'), callback_data: 'post_step:custom'}
            ],
            [{text: t('common.cancel'), callback_data: 'post_cancel', style: 'danger'}]
        ]
    };
}

/**
 * Creates the "is continuous" keyboard for post creation for users.
 *
 * @param {number} min - Extension minutes.
 * @returns {Object} Inline keyboard object.
 */
export function makeUserPostContinuousKb(min) {
    return {
        inline_keyboard: [
            [
                {text: t('admin.continuous_yes', {min}), callback_data: 'user_post_cont:1', style: 'primary'},
                {text: t('admin.continuous_no'), callback_data: 'user_post_cont:0'}
            ],
            [{text: t('common.cancel'), callback_data: 'user_post_cancel', style: 'danger'}]
        ]
    };
}

/**
 * Creates the keyboard for selecting a bid step for users.
 *
 * @returns {Object} Inline keyboard object.
 */
export function makeUserPostStepKb() {
    return {
        inline_keyboard: [
            [
                {text: '50', callback_data: 'user_post_step:50'},
                {text: '100', callback_data: 'user_post_step:100'},
                {text: '200', callback_data: 'user_post_step:200'}
            ],
            [
                {text: '500', callback_data: 'user_post_step:500'},
                {text: t('admin.kb.custom'), callback_data: 'user_post_step:custom', style: 'primary'}
            ],
            [{text: t('common.cancel'), callback_data: 'user_post_cancel', style: 'danger'}]
        ]
    };
}

/**
 * Creates the confirmation keyboard for user auction posting.
 *
 * @returns {Object} Inline keyboard object.
 */
export function makeUserPostConfirmKb() {
    return {
        inline_keyboard: [
            [{text: t('admin.kb.ai_confirm'), callback_data: 'user_post_confirm', style: 'success'}],
            [{text: t('common.cancel'), callback_data: 'user_post_cancel', style: 'danger'}]
        ]
    };
}

export function makeUserRulesKb(rulesLink) {
    return {
        inline_keyboard: [
            [{text: `📜 ${t('user.rules_link_button')}`, url: rulesLink}],
            [{text: `✅ ${t('user.rules_confirm_button')}`, callback_data: 'user_rules_confirm', style: 'success'}],
            [{text: t('common.cancel'), callback_data: 'user_post_cancel', style: 'danger'}]
        ]
    };
}

/**
 * Creates the duration selection keyboard for admin auction post.
 * 
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminPostDurationKb() {
    const buttons = [];
    const row1 = [1, 2, 3, 4].map(d => ({ text: d.toString(), callback_data: `post_dur:${d}` }));
    const row2 = [5, 6, 7, 10, 14].map(d => ({ text: d.toString(), callback_data: `post_dur:${d}` }));
    buttons.push(row1);
    buttons.push(row2);
    buttons.push([{ text: t('admin.kb.skip'), callback_data: 'post_skip', style: 'primary' }]);
    buttons.push([{ text: t('common.cancel'), callback_data: 'post_cancel', style: 'danger' }]);
    return { inline_keyboard: buttons };
}

/**
 * Creates a simple cancel keyboard for auction posting.
 *
 * @param {boolean} [includeSkip=false] - Whether to include a skip button.
 * @param {boolean} [isUser=false] - Whether this is for a user post.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminPostCancelKb(includeSkip = false, isUser = false, includeContinue = false) {
    const row = [];
    if (includeSkip) {
        row.push({
            text: t('admin.kb.skip'), 
            callback_data: isUser ? 'user_post_skip' : 'post_skip', 
            style: 'primary'
        });
    }
    if (includeContinue) {
        row.push({
            text: t('admin.kb.continue'), 
            callback_data: isUser ? 'user_post_continue' : 'post_continue', 
            style: 'success'
        });
    }
    row.push({
        text: t('common.cancel'), 
        callback_data: isUser ? 'user_post_cancel' : 'post_cancel', 
        style: 'danger'
    });
    return {inline_keyboard: [row]};
}

/**
 * Creates a keyboard with an option to generate description using AI.
 *
 * @param {boolean} [isAlbum=false] - Several photos were sent: offer "Continue"
 *   (to the manual description) instead of "Skip".
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminPostAIGenKb(isAlbum = false) {
    return {
        inline_keyboard: [
            [{text: t('admin.kb.ai_gen'), callback_data: 'post_ai_gen', style: 'success'}],
            isAlbum
                ? [{text: t('admin.kb.continue'), callback_data: 'post_continue', style: 'primary'}]
                : [{text: t('admin.kb.skip'), callback_data: 'post_skip', style: 'primary'}],
            [{text: t('common.cancel'), callback_data: 'post_cancel', style: 'danger'}]
        ]
    };
}

/**
 * Creates a keyboard for confirming or editing AI-generated text.
 *
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminPostAIConfirmKb() {
    return {
        inline_keyboard: [
            [
                {text: t('admin.kb.ai_confirm'), callback_data: 'post_ai_confirm', style: 'success'},
                {text: t('admin.kb.ai_edit'), callback_data: 'post_ai_edit', style: 'primary'}
            ],
            [{text: t('common.cancel'), callback_data: 'post_cancel', style: 'danger'}]
        ]
    };
}

/**
 * Creates the keyboard for selecting an admin contact.
 *
 * Every verified admin is offered as a one-tap choice so the poster doesn't have
 * to retype a nickname. The admin doing the posting comes first — it's their own
 * auction most of the time — and whoever already matches the settings contact is
 * left out, since that's the button below the list.
 *
 * @param {number} [currentAdminId] - Admin building the post, listed first.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminPostContactKb(currentAdminId) {
    // CONTACT_NICKNAME is stored exactly as an admin typed it, so "@Nick", "Nick"
    // and "nick" all have to compare equal for the dedupe to catch anything.
    const normalize = (v) => String(v || '').replace(/^@/, '').toLowerCase();
    const settingsContact = normalize(getContactNickname());

    const admins = q.getAllAdmins.all()
        .filter(a => normalize(adminContactValue(a)) !== settingsContact)
        .sort((a, b) => (b.user_id === currentAdminId) - (a.user_id === currentAdminId));

    return {
        inline_keyboard: [
            ...admins.map(a => [{
                text: adminContactLabel(a),
                callback_data: `post_contact:admin:${a.user_id}`
            }]),
            [{text: t('admin.kb.enter_contact_manually'), callback_data: 'post_contact:manual'}],
            [{text: t('admin.kb.use_settings_contact'), callback_data: 'post_contact:default', style: 'primary'}],
            [{text: t('common.cancel'), callback_data: 'post_cancel', style: 'danger'}]
        ]
    };
}

/**
 * Appends a "back" row to an existing keyboard.
 *
 * Used by the step-by-step posting wizards so every prompt past the first one
 * can return to the previous step without each keyboard builder having to know
 * about it.
 *
 * @param {Object} kb - Inline keyboard to extend.
 * @param {string} callbackData - Callback data for the back button.
 * @returns {Object} New inline keyboard object with the back row appended.
 */
/**
 * Category picker for both posting wizards: two names per row, then cancel.
 *
 * Buttons carry the category's index rather than its name — Cyrillic names
 * quickly outgrow Telegram's 64-byte callback_data limit — so the wizard keeps
 * the list it showed and resolves the index against that, not the live setting.
 *
 * @param {string[]} categories - Names, as returned by getCategories().
 * @param {string} prefix - Callback prefix; buttons send `${prefix}:${index}`.
 * @param {string} cancelData - Callback for the cancel button.
 * @returns {Object} Inline keyboard object.
 */
export function makeCategoryKb(categories, prefix, cancelData) {
    const rows = [];
    for (let i = 0; i < categories.length; i += 2) {
        rows.push(categories.slice(i, i + 2).map((name, j) => ({
            text: name,
            callback_data: `${prefix}:${i + j}`
        })));
    }
    rows.push([{ text: t('common.cancel'), callback_data: cancelData, style: 'danger' }]);
    return { inline_keyboard: rows };
}

export function withBackButton(kb, callbackData) {
    return {
        inline_keyboard: [
            ...kb.inline_keyboard,
            [{text: t('common.back'), callback_data: callbackData, style: 'primary'}]
        ]
    };
}

/**
 * Creates the confirmation keyboard for posting an auction.
 *
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminPostConfirmKb() {
    return {
        inline_keyboard: [
            [{text: t('admin.kb.post_now'), callback_data: 'post_confirm', style: 'success'}],
            [{text: t('common.cancel'), callback_data: 'post_cancel', style: 'danger'}]
        ]
    };
}


/**
 * Creates the language selection keyboard for admins.
 *
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminLangKb() {
    return {
        inline_keyboard: [
            [{text: t('admin.lang_uk'), callback_data: 'set_lang:uk'}],
            [{text: t('admin.lang_en'), callback_data: 'set_lang:en'}],
            [{text: t('common.back'), callback_data: 'adm_settings', style: 'primary'}]
        ]
    };
}

/**
 * Creates the keyboard with a list of recently finished auctions.
 *
 * @param {Array} auctions - List of finished auction objects.
 * @param {number} page - Current page number.
 * @param {number} totalCount - Total count of finished auctions.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminFinishedKb(auctions, page = 0, totalCount = 0) {
    const cur = getCurrency();
    const buttons = auctions.map(a => ([
        {text: `🏁 ${decodeEntities(a.title)} - ${a.current_price} ${cur}`, callback_data: `adm_view:${a.chat_id}:${a.message_id}`}
    ]));

    // Pagination
    const totalPages = Math.ceil(totalCount / 10);
    if (totalPages > 1) {
        const row = [];
        if (page > 0) {
            row.push({ text: '⬅️', callback_data: `adm_finished:${page - 1}` });
        }
        row.push({ text: `${page + 1} / ${totalPages}`, callback_data: 'none' });
        if (page < totalPages - 1) {
            row.push({ text: '➡️', callback_data: `adm_finished:${page + 1}` });
        }
        buttons.push(row);
    }

    buttons.push([{text: t('admin.kb.back_to_panel'), callback_data: 'adm_list', style: 'primary'}]);
    return {inline_keyboard: buttons};
}

/**
 * Creates the action keyboard for a specific auction in the admin panel.
 *
 * @param {number} chatId - Chat ID.
 * @param {number} messageId - Message ID.
 * @param {string} status - Current status of the auction.
 * @param {Object} [auction] - Auction row, for the ban buttons.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminAuctionActionKb(chatId, messageId, status, auction = null) {
    const buttons = [];
    if (status === 'finished') {
        buttons.push([{
            text: t('admin.kb.restart'),
            callback_data: `adm_restart:${chatId}:${messageId}`,
            style: 'primary'
        }]);
        buttons.push([{
            text: t('admin.kb.delete_auction'),
            callback_data: `adm_delete:${chatId}:${messageId}`,
            style: 'danger'
        }]);
    } else if (status === 'active') {
        buttons.push([{
            text: t('admin.kb.finish_now'),
            callback_data: `adm_finish_now:${chatId}:${messageId}`,
            style: 'danger'
        }]);
    }

    buttons.push([{
        text: t('admin.kb.undo_bid'),
        callback_data: `adm_undo_bid:${chatId}:${messageId}`,
        style: 'danger'
    }]);

    // Hand a lot whose winner didn't follow through to the next bidder.
    if (auction && status === 'finished' && auction.leader_id && hasOtherBidder(auction)) {
        buttons.push([{
            text: t('second_chance.kb.offer'),
            callback_data: `sc_ask:${chatId}:${messageId}`
        }]);
    }

    // Ban / unban the winner and the seller of a finished lot. Admins can't be
    // banned, so a lot an admin posted only offers the winner.
    if (auction && status === 'finished') {
        const parties = [
            {role: 'w', userId: auction.leader_id, ban: 'ban.kb.ban_winner', unban: 'ban.kb.unban_winner'},
            {role: 'o', userId: auction.creator_id, ban: 'ban.kb.ban_owner', unban: 'ban.kb.unban_owner'}
        ];
        const row = [];
        for (const p of parties) {
            if (!p.userId || isAdminUser(p.userId)) continue;
            if (p.role === 'o' && p.userId === auction.leader_id) continue;
            row.push(isBanned(p.userId)
                ? {text: t(p.unban), callback_data: `adm_unban_party:${p.role}:${chatId}:${messageId}`}
                : {text: t(p.ban), callback_data: `adm_ban_ask:${p.role}:${chatId}:${messageId}`, style: 'danger'});
        }
        if (row.length > 0) buttons.push(row);
    }

    if (status === 'finished') {
        buttons.push([{text: t('common.back'), callback_data: 'adm_finished', style: 'primary'}]);
    } else {
        buttons.push([{text: t('common.back'), callback_data: 'adm_active', style: 'primary'}]);
    }
    return {inline_keyboard: buttons};
}

/**
 * Creates a confirmation keyboard for placing a bid.
 *
 * @param {number} chatId - Chat ID.
 * @param {number} msgId - Message ID.
 * @param {number} price - Bid amount.
 * @returns {Object} Inline keyboard object.
 */
export function confirmBidKb(chatId, msgId, price) {
    return {
        inline_keyboard: [
            // On a row of its own: next to another button the price got cut off.
            [
                {
                    text: t('bid.kb.confirm', {price}),
                    callback_data: `confbid:${chatId}:${msgId}:${price}`,
                    style: 'success'
                }
            ],
            [
                {text: t('bid.kb.manual'), callback_data: `manualbid:${chatId}:${msgId}`, style: 'primary'},
                {text: t('bid.kb.cancel'), callback_data: 'cancelbid', style: 'danger'}
            ]
        ]
    };
}

/**
 * Creates a confirmation keyboard for a manual bid.
 *
 * @param {number} chatId - Chat ID.
 * @param {number} msgId - Message ID.
 * @param {number} price - Bid amount.
 * @returns {Object} Inline keyboard object.
 */
export function confirmManualBidKb(chatId, msgId, price) {
    return {
        inline_keyboard: [
            // On a row of its own, like confirmBidKb, so the price fits.
            [
                {
                    text: t('bid.kb.confirm', {price}),
                    callback_data: `confbid:${chatId}:${msgId}:${price}`,
                    style: 'success'
                }
            ],
            [
                {text: t('bid.kb.cancel'), callback_data: 'cancelbid', style: 'danger'}
            ]
        ]
    };
}

/**
 * Creates a keyboard for finished auctions with no bids.
 *
 * @returns {Object} Inline keyboard object.
 */
export function makeEmptyFinishKb() {
    return {
        inline_keyboard: [
            [{text: t('bid.kb.no_bids'), callback_data: 'none', style: 'danger'}]
        ]
    };
}

/**
 * Creates the winner banner keyboard with a link to the winner's profile.
 *
 * @param {number} leaderId - Winner's user ID.
 * @param {string} leaderName - Winner's display name.
 * @param {number} price - Final price.
 * @param {boolean} includeLink - Whether to include the link to the winner's profile.
 * @returns {Object} Inline keyboard object.
 */
export function winnerKeyboard(leaderId, leaderName, price, includeLink = true) {
    const cur = getCurrency();
    const button = {text: `🏆 ${price} ${cur} : ${leaderName}`, style: 'success'};
    if (includeLink) {
        button.url = `tg://user?id=${leaderId}`;
    } else {
        button.callback_data = `winner_info:${leaderId}`;
    }
    return {
        inline_keyboard: [[button]]
    };
}

/**
 * Creates the admin list keyboard with delete buttons.
 *
 * @param {Array} admins - List of admin objects {user_id, username}.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminListKb(admins) {
    const buttons = admins.map(a => ([
        {text: `${a.username || a.user_id}`, callback_data: 'none'},
        {text: t('admin.kb.delete_admin'), callback_data: `adm_del:${a.user_id}`, style: 'danger'}
    ]));
    buttons.push([{text: t('common.back'), callback_data: 'adm_settings', style: 'primary'}]);
    return {inline_keyboard: buttons};
}

/**
 * Creates a keyboard for outbid notification.
 *
 * @param {number} chatId - Chat ID.
 * @param {number} msgId - Message ID.
 * @param {number} nextPrice - Recommended next bid amount.
 * @returns {Object} Inline keyboard object.
 */
export function makeOutbidKb(chatId, msgId, nextPrice) {
    const absChatId = Math.abs(chatId);
    const username = BOT_USERNAME || 'bot';
    const url = `https://t.me/${username}?start=bid_${absChatId}_${msgId}`;
    const cur = getCurrency();

    return {
        inline_keyboard: [
            [{text: t('bid.kb.increase_bid', {price: nextPrice, cur}), url: url, style: 'success'}]
        ]
    };
}

/**
 * Creates a confirmation keyboard for broadcast.
 *
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminBroadcastConfirmKb() {
    return {
        inline_keyboard: [
            [{text: t('admin.kb.broadcast_send'), callback_data: 'broadcast_confirm', style: 'success'}],
            [{text: t('common.cancel'), callback_data: 'broadcast_cancel', style: 'danger'}]
        ]
    };
}

/** Banned users listed per page of the ban list. */
export const BAN_LIST_PAGE_SIZE = 10;

/**
 * Creates the ban list keyboard: the ban request queue, one row per banned
 * user, pagination and manual ban.
 *
 * @param {Array} bans - banned_users rows on the current page.
 * @param {number} page - Zero-based page index.
 * @param {number} totalCount - Banned users across all pages.
 * @param {number} requestCount - Ban requests awaiting a decision.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminBansKb(bans, page = 0, totalCount = 0, requestCount = 0) {
    const buttons = [
        [{text: t('ban.kb.requests', {count: requestCount}), callback_data: 'adm_ban_reqs'}]
    ];

    for (const b of bans) {
        buttons.push([{
            text: `🚫 ${b.user_name || b.user_id}`,
            callback_data: `adm_banned_view:${b.user_id}:${page}`
        }]);
    }

    const totalPages = Math.ceil(totalCount / BAN_LIST_PAGE_SIZE);
    if (totalPages > 1) {
        const row = [];
        if (page > 0) {
            row.push({ text: '⬅️', callback_data: `adm_bans:${page - 1}` });
        }
        row.push({ text: `${page + 1} / ${totalPages}`, callback_data: 'none' });
        if (page < totalPages - 1) {
            row.push({ text: '➡️', callback_data: `adm_bans:${page + 1}` });
        }
        buttons.push(row);
    }

    buttons.push([{text: t('ban.kb.add'), callback_data: 'adm_ban_add', style: 'danger'}]);
    buttons.push([{text: t('admin.kb.back_to_panel'), callback_data: 'adm_list', style: 'primary'}]);
    return {inline_keyboard: buttons};
}

/**
 * Creates the keyboard for one banned user.
 *
 * @param {number} userId - Banned user's ID.
 * @param {number} page - Ban list page to return to.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminBannedViewKb(userId, page = 0) {
    return {
        inline_keyboard: [
            [{text: t('ban.kb.unban'), callback_data: `adm_unban:${userId}:${page}`, style: 'success'}],
            [{text: t('common.back'), callback_data: `adm_bans:${page}`, style: 'primary'}]
        ]
    };
}

/**
 * Creates the keyboard listing ban requests awaiting a decision.
 *
 * @param {Array} requests - Rows from getPendingBanRequests.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminBanRequestsKb(requests) {
    const buttons = requests.map(r => [{
        text: `📨 ${r.requester_name || r.requester_id} → ${decodeEntities(r.title)}`,
        callback_data: `adm_banrq_view:${r.id}`
    }]);
    buttons.push([{text: t('common.back'), callback_data: 'adm_bans', style: 'primary'}]);
    return {inline_keyboard: buttons};
}

/**
 * Creates the confirm/decline keyboard of a ban request.
 *
 * @param {number} id - Ban request ID.
 * @param {boolean} [withBack] - Add a back button to the request queue.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminBanRequestKb(id, withBack = false) {
    const rows = [[
        {text: t('ban.kb.confirm'), callback_data: `adm_banrq_ok:${id}`, style: 'danger'},
        {text: t('ban.kb.decline'), callback_data: `adm_banrq_no:${id}`}
    ]];
    if (withBack) rows.push([{text: t('common.back'), callback_data: 'adm_ban_reqs', style: 'primary'}]);
    return {inline_keyboard: rows};
}

/**
 * Creates the confirmation keyboard for banning the winner or the seller of a
 * lot from its admin card.
 *
 * @param {string} role - 'w' (winner) or 'o' (owner).
 * @param {number} chatId - Auction chat ID.
 * @param {number} msgId - Auction message ID.
 * @returns {Object} Inline keyboard object.
 */
export function makeAdminBanConfirmKb(role, chatId, msgId) {
    return {
        inline_keyboard: [
            [{text: t('ban.kb.confirm_yes'), callback_data: `adm_ban_do:${role}:${chatId}:${msgId}`, style: 'danger'}],
            [{text: t('common.cancel'), callback_data: `adm_view:${chatId}:${msgId}`, style: 'primary'}]
        ]
    };
}
