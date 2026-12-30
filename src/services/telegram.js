/**
 * Telegram client.
 *
 * node-telegram-bot-api v2 is a from-scratch redesign: one params object per
 * method, typed errors, no EventEmitter. The handlers were written against the
 * v1 surface (positional args, `bot.on('callback_query')`, `onText`, v1-shaped
 * errors), so this wraps the v2 `Api` in that surface instead of rewriting
 * every call site. New code can reach the raw client through `bot.api`, e.g.
 * `bot.api.sendRichMessage({...})`, which v1 never had.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Api, InputFile, TelegramApiError, longPoll } from 'node-telegram-bot-api';

// Fields v1 accepted either as an object or as a JSON string.
const JSON_FIELDS = ['reply_markup', 'entities', 'caption_entities', 'reply_parameters', 'link_preview_options', 'scope', 'media'];

/**
 * Gives a v2 error the shape v1 threw, because handlers match on it:
 * `err.message.includes('message is not modified')`, `err.response.status === 429`,
 * `err.response.body.parameters.retry_after`.
 */
function toV1Error(err) {
    if (!(err instanceof TelegramApiError)) return err;
    const e = new Error(`ETELEGRAM: ${err.errorCode} ${err.description}`, { cause: err });
    e.code = 'ETELEGRAM';
    e.response = {
        status: err.errorCode,
        statusCode: err.errorCode,
        body: { ok: false, error_code: err.errorCode, description: err.description, parameters: err.parameters },
    };
    return e;
}

function normalize(params) {
    const out = {};
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined) continue;
        if (JSON_FIELDS.includes(key) && typeof value === 'string') {
            try { out[key] = JSON.parse(value); continue; } catch { /* a plain string, keep it */ }
        }
        out[key] = value;
    }
    return out;
}

async function streamToBuffer(stream) {
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
}

/**
 * v1 took a file_id/URL string, a Buffer, a stream or a local path. v2 treats
 * every bare string as a file_id/URL and wants bytes wrapped in an InputFile.
 */
async function toInputFile(file, fileOptions = {}, fallbackName = 'file') {
    if (file == null || file instanceof InputFile) return file;
    const meta = { filename: fileOptions.filename || fallbackName, contentType: fileOptions.contentType };
    if (typeof file === 'string') {
        if (/^https?:\/\//i.test(file) || !fs.existsSync(file)) return file;
        return new InputFile(fs.readFileSync(file), { ...meta, filename: fileOptions.filename || path.basename(file) });
    }
    if (file instanceof Uint8Array) return new InputFile(file, meta);
    if (file instanceof Readable) return new InputFile(await streamToBuffer(file), meta);
    return file;
}

async function withInputFiles(media, fallbackName) {
    if (Array.isArray(media)) return Promise.all(media.map(m => withInputFiles(m, fallbackName)));
    if (media && typeof media === 'object' && media.media != null) {
        return { ...media, media: await toInputFile(media.media, {}, `${fallbackName}.${media.type === 'video' ? 'mp4' : 'jpg'}`) };
    }
    return media;
}

export class TelegramClient extends EventEmitter {
    constructor(token, options = {}) {
        super();
        this.token = token;
        this.api = new Api(token, options.api);
        this._textListeners = [];
        this._replyListeners = new Map();
        this._nextReplyId = 0;
        this._pollAbort = null;
        this._lastUpdateId = 0;
    }

    /** Calls a Bot API method and rethrows failures in v1's shape. */
    async call(method, params = {}) {
        try {
            return await this.api.request(method, normalize(params));
        } catch (err) {
            throw toV1Error(err);
        }
    }

    // --- updates ---------------------------------------------------------

    startPolling(options = {}) {
        if (this._pollAbort) return;
        const ac = new AbortController();
        this._pollAbort = ac;
        const loop = async () => {
            while (!ac.signal.aborted) {
                try {
                    // A restart resumes after the last update seen, so the batch
                    // that was in flight isn't handled twice.
                    const updates = longPoll(this.api, {
                        timeout: 30,
                        ...options,
                        ...(this._lastUpdateId ? { offset: this._lastUpdateId + 1 } : {}),
                        onError: (err) => this.emit('polling_error', toV1Error(err)),
                    }, ac.signal);
                    for await (const update of updates) {
                        this._lastUpdateId = Math.max(this._lastUpdateId, update.update_id);
                        this.processUpdate(update);
                    }
                } catch (err) {
                    if (ac.signal.aborted) break;
                    // longPoll only throws on what it considers fatal; keep the bot
                    // alive the way v1 did and try again shortly.
                    this.emit('polling_error', toV1Error(err));
                    await new Promise(r => setTimeout(r, 5000));
                }
            }
        };
        loop();
    }

    stopPolling() {
        this._pollAbort?.abort();
        this._pollAbort = null;
    }

    /**
     * Dispatches one update like v1: listeners are not awaited, so a slow handler
     * never holds up the next update, and one that throws doesn't stop polling.
     */
    processUpdate(update) {
        try {
            this._dispatch(update);
        } catch (err) {
            console.error(`Update ${update.update_id} handler failed:`, err?.message || err);
        }
    }

    _dispatch(update) {
        for (const [type, payload] of Object.entries(update)) {
            if (type === 'update_id' || payload == null) continue;
            this.emit(type, payload);
            if (type !== 'message') continue;

            if (typeof payload.text === 'string') {
                for (const { regexp, callback } of this._textListeners) {
                    regexp.lastIndex = 0;
                    const match = regexp.exec(payload.text);
                    if (match) callback(payload, match);
                }
            }
            const replyTo = payload.reply_to_message;
            if (replyTo) {
                for (const l of this._replyListeners.values()) {
                    if (String(l.chatId) === String(payload.chat.id) && l.messageId === replyTo.message_id) l.callback(payload);
                }
            }
        }
    }

    onText(regexp, callback) {
        this._textListeners.push({ regexp, callback });
    }

    onReplyToMessage(chatId, messageId, callback) {
        const id = ++this._nextReplyId;
        this._replyListeners.set(id, { chatId, messageId, callback });
        return id;
    }

    removeReplyListener(id) {
        const listener = this._replyListeners.get(id);
        this._replyListeners.delete(id);
        return listener || null;
    }

    // --- methods (v1 signatures) ----------------------------------------

    getMe() { return this.call('getMe'); }

    getChat(chatId, form = {}) { return this.call('getChat', { ...form, chat_id: chatId }); }

    sendMessage(chatId, text, form = {}) {
        return this.call('sendMessage', { ...form, chat_id: chatId, text });
    }

    async sendPhoto(chatId, photo, options = {}, fileOptions = {}) {
        return this.call('sendPhoto', { ...options, chat_id: chatId, photo: await toInputFile(photo, fileOptions, 'photo.jpg') });
    }

    async sendMediaGroup(chatId, media, options = {}) {
        return this.call('sendMediaGroup', { ...options, chat_id: chatId, media: await withInputFiles(media, 'media') });
    }

    async editMessageMedia(media, form = {}) {
        return this.call('editMessageMedia', { ...form, media: await withInputFiles(media, 'media') });
    }

    editMessageText(text, form = {}) { return this.call('editMessageText', { ...form, text }); }

    editMessageCaption(caption, form = {}) { return this.call('editMessageCaption', { ...form, caption }); }

    editMessageReplyMarkup(replyMarkup, form = {}) {
        return this.call('editMessageReplyMarkup', { ...form, reply_markup: replyMarkup });
    }

    deleteMessage(chatId, messageId, form = {}) {
        return this.call('deleteMessage', { ...form, chat_id: chatId, message_id: messageId });
    }

    answerCallbackQuery(callbackQueryId, form = {}) {
        // v1 also accepted a single options object.
        if (typeof callbackQueryId === 'object' && callbackQueryId !== null) return this.call('answerCallbackQuery', callbackQueryId);
        return this.call('answerCallbackQuery', { ...form, callback_query_id: callbackQueryId });
    }

    setMyCommands(commands, form = {}) { return this.call('setMyCommands', { ...form, commands }); }

    deleteMyCommands(form = {}) { return this.call('deleteMyCommands', form); }

    sendRichMessage(chatId, richMessage, form = {}) {
        return this.call('sendRichMessage', { ...form, chat_id: chatId, rich_message: richMessage });
    }

    editRichMessage(richMessage, form = {}) {
        return this.call('editMessageText', { ...form, rich_message: richMessage });
    }

    async getFileLink(fileId) {
        const file = await this.call('getFile', { file_id: fileId });
        return `${this.api.transport?.apiRoot || 'https://api.telegram.org'}/file/bot${this.token}/${file.file_path}`;
    }

    async downloadFile(fileId, downloadDir) {
        const link = await this.getFileLink(fileId);
        const res = await fetch(link);
        if (!res.ok) throw new Error(`Download failed: ${res.status} ${res.statusText}`);
        const filePath = path.join(downloadDir, path.basename(new URL(link).pathname));
        fs.writeFileSync(filePath, Buffer.from(await res.arrayBuffer()));
        return filePath;
    }
}
