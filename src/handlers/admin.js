import { q } from '../services/db.js';
import { registerAuthHandlers, handleOtpInput } from './admin/auth.js';
import { registerSettingsHandlers, handleSettingsInput, userSessions } from './admin/settings.js';
import { registerManageHandlers, sendAdminPanel } from './admin/manage.js';
import { registerPostHandlers, handlePostInput } from './admin/post.js';
import { registerBroadcastHandlers, handleBroadcastInput } from './admin/broadcast.js';
import { registerAdminSupportHandlers, handleAdminSupportInput } from './admin/support.js';
import { registerBanHandlers, handleAdminBanInput } from './admin/bans.js';
import { t } from '../services/i18n.js';

export function registerAdminHandlers(bot) {
    registerAuthHandlers(bot);
    registerSettingsHandlers(bot);
    registerManageHandlers(bot);
    registerPostHandlers(bot);
    registerBroadcastHandlers(bot);
    registerAdminSupportHandlers(bot);
    registerBanHandlers(bot);

    // Handle messages (text and photo)
    bot.on('message', async (msg) => {
        if (msg.chat.type !== 'private') return;
        if (msg.text?.startsWith('/')) return; // Let bot.onText handle commands

        const text = msg.text?.trim();

        const admin = q.getAdmin.get(msg.from.id);
        const isAdmin = admin && admin.otp_code === null;

        if (!isAdmin) {
            if (text) {
                const otpHandled = handleOtpInput(bot, msg, text);
                if (otpHandled) {
                    return;
                }
            }
            return;
        }

        // Auction posting input handling
        const postHandled = await handlePostInput(bot, msg);
        if (postHandled) {
            return;
        }

        // Broadcast input handling
        const broadcastHandled = await handleBroadcastInput(bot, msg);
        if (broadcastHandled) {
            return;
        }

        // Support input handling
        const supportHandled = await handleAdminSupportInput(bot, msg);
        if (supportHandled) {
            return;
        }

        // "Ban by ID" input handling
        const banHandled = await handleAdminBanInput(bot, msg);
        if (banHandled) {
            return;
        }

        // Settings input handling. Passed unconditionally (not just for text)
        // because the watermark step expects an uploaded PNG document;
        // handleSettingsInput returns false for input it can't use.
        if (userSessions.has(msg.from.id)) {
            const handled = await handleSettingsInput(bot, msg, text);
            if (handled) {
                return;
            }
        }
    });

    bot.onText(/^\/admin_panel$/, async (msg) => {
        const admin = q.getAdmin.get(msg.from.id);
        if (!admin || admin.otp_code !== null) {
            return bot.sendMessage(msg.chat.id, t('admin.no_permission'), { parse_mode: 'HTML' });
        }

        await sendAdminPanel(bot, msg.chat.id, false);
    });
}
