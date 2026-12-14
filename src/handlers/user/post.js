import { q } from '../../services/db.js';
import { 
    makeAdminPostCancelKb, 
    makeUserPostStepKb,
    makeUserPostContinuousKb,
    makeUserPostConfirmKb,
    makeUserRulesKb,
    makeUserPostDurationKb,
    makeUserPostTimeKb,
    makeCategoryKb,
    makeUserMenuKb,
    makeUserPendingKb,
    makeUserPendingCancelKb,
    withBackButton
} from '../../utils/keyboards.js';
import { getMaxUserAuctions, isUserPostEnabled } from "../../config/env.js";
import { addDays, set } from 'date-fns';
import { t } from '../../services/i18n.js';
import { isBanned } from '../../services/bans.js';
import { buildAuctionText, sanitizeHtml, deriveTitle, truncateCaption, formatPosterLink, escapeHtml, stripHtml, safeEditMessage } from '../../utils/utils.js';
import { logInfo } from '../../services/logger.js';
import { getCategories } from '../../services/categories.js';
import {
    buildSuggestions,
    categorySuggestionRow,
    formatCategoryHint,
    formatMinBidHint,
    minBidSuggestionRow,
    prependRow
} from '../../services/suggestions.js';
import { visibleLength } from '../../utils/html.js';
import { parseAmount, stepPosition } from '../../utils/input.js';

/** @type {Map<number, {step: string, data: any, views: string[], viewMsgId: ?number}>} */
const userSessions = new Map();

/**
 * Prompt and keyboard for every screen of the user posting wizard, keyed by
 * view name.
 *
 * A view is what the user sees; `session.step` is what handleUserPostInput
 * dispatches on. They match except for STEP, which has two screens — preset
 * buttons and a typed amount — so that "back" returns to the presets instead of
 * skipping the whole step.
 *
 * @type {Object<string, function(Object): {text: string, kb: Object, step?: string}>}
 */
const USER_POST_VIEWS = {
    IMAGE: () => ({
        text: t('admin.user_post_step_img'),
        kb: makeAdminPostCancelKb(false, true)
    }),
    TITLE: () => ({
        text: t('admin.post_step_title'),
        kb: makeAdminPostCancelKb(false, true)
    }),
    CATEGORY: (session) => ({
        text: t('admin.post_step_category') + formatCategoryHint(session.suggestions),
        kb: prependRow(
            makeCategoryKb(session.data.category_options, 'user_post_cat', 'user_post_cancel'),
            categorySuggestionRow(session.suggestions, session.data.category_options, 'user_post_cat')
        )
    }),
    MIN_BID: (session) => ({
        text: t('admin.post_step_min_bid') + formatMinBidHint(session.suggestions),
        kb: prependRow(makeAdminPostCancelKb(false, true), minBidSuggestionRow(session.suggestions, 'user_post_minbid'))
    }),
    STEP: () => ({
        text: t('admin.post_step_step'),
        kb: makeUserPostStepKb()
    }),
    STEP_CUSTOM: () => ({
        step: 'STEP',
        text: t('admin.post_step_step'),
        kb: makeAdminPostCancelKb(false, true)
    }),
    DURATION: () => ({
        text: t('admin.post_step_end'),
        kb: makeUserPostDurationKb()
    }),
    TIME: () => ({
        text: t('admin.post_step_time'),
        kb: makeUserPostTimeKb()
    }),
    CONTINUOUS: () => {
        const min = q.getSetting.get('CONTINUOUS_MINUTES')?.value || '5';
        return {
            text: t('admin.post_step_continuous', { min }),
            kb: makeUserPostContinuousKb(min)
        };
    },
    CONFIRM: (session) => ({
        text: truncateCaption(buildConfirmText(session.data)),
        kb: makeUserPostConfirmKb()
    })
};

/**
 * Entry point of a user submission: the menu's "submit" button and the
 * website's /start post deep link both land here. Checks the limits, then
 * either asks to accept the rules or opens the first step.
 *
 * @param {import('node-telegram-bot-api')} bot
 * @param {number} chatId - Private chat with the user.
 * @param {import('node-telegram-bot-api').User} from
 */
export async function beginUserPost(bot, chatId, from) {
    if (await refusePosting(bot, chatId, from.id)) return;

    const rulesLink = q.getSetting.get('RULES_LINK')?.value;
    if (rulesLink) {
        await bot.sendMessage(chatId, t('user.rules_title') + '\n\n' + t('user.rules_text'), {
            parse_mode: 'HTML',
            reply_markup: makeUserRulesKb(rulesLink)
        });
        return;
    }

    await startSession(bot, chatId, from);
}

export function registerUserPostHandlers(bot) {
    bot.on('callback_query', async (query) => {
        const { data, message, from } = query;
        const chatId = message.chat.id;
        if (data === 'user_post') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            await beginUserPost(bot, chatId, from);
        }

        if (data === 'user_rules_confirm') {
            await bot.answerCallbackQuery(query.id).catch(() => {});

            // Re-checked here, not just on user_post: the rules message keeps its
            // "I agree" button forever, so scrolling back to an old one would
            // otherwise start a submission that skipped the limit entirely.
            if (await refusePosting(bot, chatId, from.id)) return;

            await startSession(bot, chatId, from);
        }

        if (data === 'user_post_back') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const session = userSessions.get(from.id);
            if (!session) return;

            await goBack(bot, chatId, session);
        }

        if (data.startsWith('user_post_dur:')) {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const session = userSessions.get(from.id);
            if (!session || session.step !== 'DURATION') return;

            session.data.duration_days = parseInt(data.split(':')[1]);
            await goToView(bot, chatId, session, 'TIME');
        }

        if (data.startsWith('user_post_time:')) {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const session = userSessions.get(from.id);
            if (!session || session.step !== 'TIME') return;

            const hour = parseInt(data.split(':')[1]);
            session.data.end_hour = hour;
            // Only a preview: the real end time is counted from approval.
            const endAt = addDays(new Date(), session.data.duration_days);
            session.data.end_at = set(endAt, { hours: hour, minutes: 0, seconds: 0, milliseconds: 0 });

            await goToView(bot, chatId, session, 'CONTINUOUS');
        }

        if (data.startsWith('user_post_cat:')) {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const session = userSessions.get(from.id);
            if (!session || session.step !== 'CATEGORY') return;

            const category = session.data.category_options?.[parseInt(data.split(':')[1], 10)];
            if (!category) return;
            session.data.category = category;
            await goToView(bot, chatId, session, 'MIN_BID');
        }

        const minBidMatch = data.match(/^user_post_minbid:(\d+)$/);
        if (minBidMatch) {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const session = userSessions.get(from.id);
            if (!session || session.step !== 'MIN_BID') return;

            session.data.min_bid = parseInt(minBidMatch[1], 10);
            await goToView(bot, chatId, session, 'STEP');
        }

        if (data === 'user_post_skip' || data === 'user_post_continue') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const session = userSessions.get(from.id);
            if (!session) return;

            if (session.step === 'IMAGE') {
                if (session.data.photo_ids && session.data.photo_ids.length > 0) {
                    session.data.photo_id = session.data.photo_ids[0];
                }
                await goToView(bot, chatId, session, 'TITLE');
            }
        }

        if (data === 'user_post_cancel') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const cancelledSession = userSessions.get(from.id);
            if (cancelledSession?.media_timer) clearTimeout(cancelledSession.media_timer);
            userSessions.delete(from.id);
            await bot.sendMessage(chatId, t('admin.post_cancelled'), {
                parse_mode: 'HTML'
            });
        }

        if (data.startsWith('user_post_cont:')) {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const session = userSessions.get(from.id);
            if (!session) return;

            session.data.is_continuous = parseInt(data.split(':')[1]);
            session.data.continuous_minutes = parseInt(q.getSetting.get('CONTINUOUS_MINUTES')?.value || '5');

            await goToView(bot, chatId, session, 'CONFIRM');
        }

        if (data.startsWith('user_post_step:')) {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const session = userSessions.get(from.id);
            if (!session || session.step !== 'STEP') return;

            const val = data.split(':')[1];
            if (val === 'custom') {
                await goToView(bot, chatId, session, 'STEP_CUSTOM');
            } else {
                session.data.step = parseInt(val);
                await goToView(bot, chatId, session, 'DURATION');
            }
        }

        if (data === 'user_post_confirm') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const session = userSessions.get(from.id);
            if (!session || session.step !== 'CONFIRM') return;

            const { data: sessionData } = session;
            // Consume the session synchronously BEFORE the await chain below, so a
            // rapid double-tap can't insert a second pending auction / re-notify admins.
            userSessions.delete(from.id);

            // Banned while the submission was being filled in.
            if (isBanned(from.id)) {
                await bot.sendMessage(chatId, t('ban.banned_text'), { parse_mode: 'HTML' });
                return;
            }

            const { lastInsertRowid: pendingId } = q.insertPendingAuction.run({
                user_id: sessionData.user_id,
                username: sessionData.username,
                first_name: sessionData.first_name,
                last_name: sessionData.last_name,
                title: sessionData.title,
                full_text: sessionData.full_text,
                photo_ids: sessionData.photo_ids ? sessionData.photo_ids.join(',') : null,
                min_bid: sessionData.min_bid,
                step: sessionData.step,
                end_at: sessionData.end_at.toISOString(),
                is_continuous: sessionData.is_continuous || 0,
                continuous_minutes: sessionData.continuous_minutes || 5,
                category: sessionData.category || null,
                duration_days: sessionData.duration_days,
                end_hour: sessionData.end_hour
            });

            // Notify admins
            const admins = q.getAllAdmins.all();
            // Built from the session, not looked up by id: a first-time poster
            // isn't in `participants` yet, so the lookup would hand admins a bare
            // "ID 123456789" instead of a handle they can tap.
            const userLink = formatPosterLink(sessionData);
            const notificationText = t('admin.kb.admin_new_pending')
                .replace('%user%', userLink)
                .replace('%title%', sessionData.title);

            await Promise.allSettled(admins.map(admin =>
                bot.sendMessage(admin.user_id, notificationText, { parse_mode: 'HTML' })
                    .catch(e => console.error(`Failed to notify admin ${admin.user_id}:`, e.message))
            ));

            await bot.sendMessage(chatId, t('admin.post_pending_success'), {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [[{ text: t('bid.kb.cancel_pending'), callback_data: `user_pen_cancel:${pendingId}` }]]
                }
            });
        }

        if (data === 'menu_pending') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            await showPendingRequests(bot, chatId, message.message_id, from.id);
        }

        if (data === 'menu_back') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const pendingCount = q.countPendingAuctionsByUser.get(from.id).count;
            await safeEditMessage(bot, chatId, message.message_id, t('bid.menu_header'), {
                parse_mode: 'HTML',
                reply_markup: makeUserMenuKb(pendingCount)
            }).catch(() => {});
        }

        if (data.startsWith('user_pen_cancel:')) {
            const id = Number(data.split(':')[1]);
            const p = q.getPendingAuction.get(id);
            if (!p || p.user_id !== from.id || p.status !== 'pending') {
                await bot.answerCallbackQuery(query.id, { text: t('bid.pending_already_handled'), show_alert: true }).catch(() => {});
                await showPendingRequests(bot, chatId, message.message_id, from.id);
                return;
            }
            await bot.answerCallbackQuery(query.id).catch(() => {});
            await safeEditMessage(bot, chatId, message.message_id, t('bid.pending_cancel_confirm', { title: escapeHtml(stripHtml(p.title || '')) }), {
                parse_mode: 'HTML',
                reply_markup: makeUserPendingCancelKb(id)
            }).catch(() => {});
        }

        if (data.startsWith('user_pen_cancel_yes:')) {
            const id = Number(data.split(':')[1]);
            const p = q.getPendingAuction.get(id);
            // Conditional on 'pending': an admin who approved or rejected it a
            // moment ago wins, and the user is told so instead.
            if (!p || q.cancelPendingAuction.run(id, from.id).changes === 0) {
                await bot.answerCallbackQuery(query.id, { text: t('bid.pending_already_handled'), show_alert: true }).catch(() => {});
                await showPendingRequests(bot, chatId, message.message_id, from.id);
                return;
            }
            logInfo('pending_auction_cancelled', { pending_id: id, user_id: from.id });
            const title = escapeHtml(stripHtml(p.title || ''));
            await bot.answerCallbackQuery(query.id).catch(() => {});
            await showPendingRequests(bot, chatId, message.message_id, from.id, t('bid.pending_cancelled', { title }));
        }
    });
}

/**
 * Shows the user's submissions awaiting review in place of `messageId`, each
 * with a button to withdraw it.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} chatId - The user's private chat.
 * @param {number} messageId - Message to replace.
 * @param {number} userId - Whose submissions to list.
 * @param {string} [notice] - Line shown above the list, e.g. a cancel confirmation.
 */
async function showPendingRequests(bot, chatId, messageId, userId, notice = '') {
    const pending = q.getUserPendingAuctions.all(userId);
    const body = pending.length > 0 ? t('bid.pending_header') : t('bid.no_pending');
    const text = notice ? `${notice}\n\n${body}` : body;
    const opts = { parse_mode: 'HTML', reply_markup: makeUserPendingKb(pending) };
    await safeEditMessage(bot, chatId, messageId, text, opts)
        .catch(() => bot.sendMessage(chatId, text, opts).catch(() => {}));
}

export async function handleUserPostInput(bot, msg) {
    const session = userSessions.get(msg.from.id);
    if (!session) return false;

    const text = msg.text;
    const photo = msg.photo;
    const chatId = msg.chat.id;

    switch (session.step) {
        case 'IMAGE':
            if (photo) {
                const fileId = photo[photo.length - 1].file_id;
                const mediaGroupId = msg.media_group_id;
                
                if (!session.data.photo_ids) {
                    session.data.photo_ids = [fileId];
                } else {
                    if (session.data.photo_ids.length >= 11) {
                        // Only send one notification if we exceed the limit
                        if (!session.limit_alert_sent) {
                            session.limit_alert_sent = true;
                            await bot.sendMessage(chatId, t('admin.error_too_many_photos'), { parse_mode: 'HTML' });
                        }
                        return true;
                    }
                    session.data.photo_ids.push(fileId);
                }

                if (mediaGroupId) {
                    if (session.media_timer) clearTimeout(session.media_timer);
                    session.media_timer = setTimeout(async () => {
                        delete session.media_timer;
                        // Session may have been cancelled while the album timer was pending
                        if (userSessions.get(msg.from.id) !== session) return;
                        await showPhotoReceivedOptions(bot, chatId, session);
                    }, 500);
                } else {
                    await showPhotoReceivedOptions(bot, chatId, session);
                }
                return true;
            }
            return false;

        case 'TITLE':
            if (text) {
                const sanitizedText = sanitizeHtml(text);
                // Counted as Telegram displays it: "<b>" or the "&lt;" an
                // escaped "<" turns into must not eat into the user's 500.
                const length = visibleLength(sanitizedText);
                if (length > 500) {
                    await bot.sendMessage(chatId, t('admin.error_too_long', { length }), { parse_mode: 'HTML' });
                    return true;
                }
                session.data.full_text = sanitizedText;
                session.data.title = deriveTitle(sanitizedText);
                await goToCategoryOrMinBid(bot, chatId, session);
                return true;
            }
            break;

        case 'MIN_BID':
            if (text) {
                const val = parseAmount(text);
                if (val === null) {
                    await bot.sendMessage(chatId, t('admin.invalid_number'), { parse_mode: 'HTML' });
                    return true;
                }
                if (val > Number.MAX_SAFE_INTEGER) {
                    await bot.sendMessage(chatId, t('bid.error_too_high'), { parse_mode: 'HTML' });
                    return true;
                }
                session.data.min_bid = val;
                await goToView(bot, chatId, session, 'STEP');
                return true;
            }
            break;

        case 'STEP':
            if (text) {
                const val = parseAmount(text);
                if (val === null || val <= 0) {
                    await bot.sendMessage(chatId, t('admin.invalid_number'), { parse_mode: 'HTML' });
                    return true;
                }
                if (val > Number.MAX_SAFE_INTEGER) {
                    await bot.sendMessage(chatId, t('bid.error_too_high'), { parse_mode: 'HTML' });
                    return true;
                }
                session.data.step = val;
                await goToView(bot, chatId, session, 'DURATION');
                return true;
            }
            break;
    }
    return false;
}

/**
 * How much of the user's MAX_USER_AUCTIONS allowance is taken.
 *
 * Both halves count: auctions live in the channel and submissions still sitting
 * in the admins' review queue. A user with the limit in active lots and nothing
 * queued is just as blocked as one with everything queued and nothing live.
 *
 * @param {number} userId - Telegram user id.
 * @returns {{allowed: boolean, active: number, pending: number, max: number}}
 */
function getAuctionAllowance(userId) {
    const pending = q.countPendingAuctionsByUser.get(userId).count;
    const active = q.countActiveAuctionsByUser.get(userId).count;
    const max = getMaxUserAuctions();
    return { allowed: pending + active < max, active, pending, max };
}

/**
 * Tells the user why they can't start a submission, if they can't.
 *
 * @returns {Promise<boolean>} True when posting was refused and the caller
 *   should stop.
 */
async function refusePosting(bot, chatId, userId) {
    if (isBanned(userId)) {
        await bot.sendMessage(chatId, t('ban.banned_text'), { parse_mode: 'HTML' });
        return true;
    }

    if (!isUserPostEnabled()) {
        await bot.sendMessage(chatId, t('admin.user_post_disabled'), { parse_mode: 'HTML' });
        return true;
    }

    const { allowed, active, pending, max } = getAuctionAllowance(userId);
    if (!allowed) {
        // Spell out the split — a queued submission is invisible to the user, so
        // "you have too many" on top of two visible lots reads as a bug.
        await bot.sendMessage(chatId, t('admin.user_post_too_many', { count: max, active, pending }), {
            parse_mode: 'HTML'
        });
        return true;
    }

    return false;
}

/**
 * Confirms a received photo and offers to move on. Still the IMAGE step, so it
 * replaces that step's live keyboard rather than opening a new view.
 */
async function showPhotoReceivedOptions(bot, chatId, session) {
    await clearActiveKeyboard(bot, chatId, session);
    const sent = await bot.sendMessage(chatId, t('admin.post_photo_added', { count: session.data.photo_ids.length }), {
        reply_markup: makeAdminPostCancelKb(false, true, true)
    });
    session.viewMsgId = sent.message_id;
}

function buildConfirmText(data) {
    let confirmText = t('admin.user_post_confirm', {
        full_text: buildAuctionText(data, false, false),
        min_bid: data.min_bid,
        step: data.step,
        end_at: t('admin.user_post_end_after_approval', {
            days: data.duration_days,
            hour: String(data.end_hour).padStart(2, '0')
        }),
        continuous: data.is_continuous ? t('admin.kb.yes') : t('admin.kb.no'),
        cur: q.getSetting.get('CURRENCY')?.value || '₴'
    });

    if (data.category) {
        confirmText += '\n' + t('admin.category_line', { category: escapeHtml(data.category) });
    }

    // Only users without an @username depend on a tg://user?id= link — for
    // everyone else the post and the winner banner link to t.me/<nick>, which
    // no privacy setting can hide.
    if (!data.username) {
        confirmText += `\n\n${t('admin.privacy_warning')}`;
    }

    return confirmText;
}

/**
 * Starts a fresh posting session on the first step.
 *
 * The submitter's handle is copied onto the session up front: it decides both
 * how the approved post credits them (see formatPosterLink in utils/utils.js)
 * and whether the confirm step warns about profile privacy, and neither can be
 * looked up later — nothing in the schema records a user who has never bid.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} chatId - Chat to prompt in.
 * @param {{id: number, username?: string, first_name?: string, last_name?: string}} from - Owner of the session.
 */
async function startSession(bot, chatId, from) {
    const data = {
        user_id: from.id,
        username: from.username || null,
        first_name: from.first_name || null,
        last_name: from.last_name || null
    };
    // Snapshot for the step counter, so its total can't change mid-wizard.
    const session = { step: 'IMAGE', data, views: [], viewMsgId: null, hasCategoryStep: getCategories().length > 0 };
    userSessions.set(from.id, session);
    await goToView(bot, chatId, session, 'IMAGE');
}

/**
 * Leaves the title step: to the category picker when the admin has configured
 * categories, straight to the minimum bid when not.
 *
 * The list is snapshotted onto the session because the buttons carry indexes
 * into it — an admin editing CATEGORIES mid-wizard mustn't shift what they mean.
 */
async function goToCategoryOrMinBid(bot, chatId, session) {
    const options = getCategories();
    // Hints from similar past lots, worked out once per title.
    session.suggestions = buildSuggestions(session.data.title, options);
    if (options.length === 0) {
        delete session.data.category;
        await goToView(bot, chatId, session, 'MIN_BID');
        return;
    }
    session.data.category_options = options;
    await goToView(bot, chatId, session, 'CATEGORY');
}

/**
 * Advances the wizard to `view`, pushing it onto the session's view stack so
 * `user_post_back` knows where to return to.
 */
async function goToView(bot, chatId, session, view) {
    session.views.push(view);
    await renderView(bot, chatId, session);
}

/**
 * Steps back to the previous view. Nothing happens on the first step, which has
 * no back button anyway.
 *
 * @returns {Promise<boolean>} Whether the wizard actually moved.
 */
async function goBack(bot, chatId, session) {
    if (session.views.length < 2) return false;
    session.views.pop();

    // Returning to the photo step starts the album over: appending to the old
    // list would keep the very photo the user came back to replace.
    if (session.views[session.views.length - 1] === 'IMAGE') {
        delete session.data.photo_ids;
        delete session.data.photo_id;
        delete session.limit_alert_sent;
    }

    await renderView(bot, chatId, session);
    return true;
}

/**
 * Sends the prompt for the view currently on top of the stack and remembers its
 * message id, so the next transition can retire that keyboard.
 */
async function renderView(bot, chatId, session) {
    await clearActiveKeyboard(bot, chatId, session);

    const view = session.views[session.views.length - 1];
    const { text, kb, step = view } = USER_POST_VIEWS[view](session);
    session.step = step;

    const sent = await bot.sendMessage(chatId, withProgress(session, view, text), {
        parse_mode: 'HTML',
        reply_markup: session.views.length > 1 ? withBackButton(kb, 'user_post_back') : kb
    });
    session.viewMsgId = sent.message_id;
}

/** The user wizard's steps, in order; CATEGORY only when categories exist. */
const USER_POST_ORDER = ['IMAGE', 'TITLE', 'CATEGORY', 'MIN_BID', 'STEP', 'DURATION', 'TIME', 'CONTINUOUS'];

/**
 * Prefixes a step prompt with "Step n of total", counted from the steps this
 * user actually goes through. The numbers used to be hard-coded in the
 * translations and drifted (1/6 … 4/6, then 5/7 … 7/7).
 */
function withProgress(session, view, text) {
    const order = session.hasCategoryStep
        ? USER_POST_ORDER
        : USER_POST_ORDER.filter(v => v !== 'CATEGORY');
    const pos = stepPosition(order, view, { STEP_CUSTOM: 'STEP' });
    return pos ? `${t('admin.post_step_progress', pos)}\n${text}` : text;
}

/**
 * Strips the keyboard off the prompt the wizard is currently showing, so a step
 * the user has already left can't be answered again and desync the view stack.
 */
async function clearActiveKeyboard(bot, chatId, session) {
    const msgId = session.viewMsgId;
    if (!msgId) return;
    session.viewMsgId = null;
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
        chat_id: chatId,
        message_id: msgId
    }).catch(() => {});
}
