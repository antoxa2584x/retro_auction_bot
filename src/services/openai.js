import OpenAI from 'openai';
import {q} from './db.js';
import {t} from './i18n.js';
import {extractDescription} from '../utils/parse.js';
import {stripHtml} from '../utils/utils.js';
import fs from 'fs';
import crypto from 'crypto';

/** How many published lots are shown to the model as the channel's style. */
const CHANNEL_EXAMPLES = 6;

export function calculateImageHash(photoPath) {
    const fileBuffer = fs.readFileSync(photoPath);
    const hashSum = crypto.createHash('sha256');
    hashSum.update(fileBuffer);
    return hashSum.digest('hex');
}

/**
 * Descriptions of the latest lots published to the channel, as plain text.
 *
 * The "Lot from ..." poster line is dropped: it is added by the bot, not part
 * of the description, and would otherwise be copied into the generated text.
 * Very short descriptions are skipped since they show nothing of the style.
 *
 * @returns {string[]}
 */
function getChannelExamples() {
    const posterPrefixes = ['lot_from_subscriber', 'lot_from_verified_subscriber', 'lot_from_admin']
        .map(key => t(`admin.kb.${key}`, {user: '\u0000'}).split('\u0000')[0].trim());

    const seen = new Set();
    const examples = [];
    for (const {full_text} of q.getRecentAuctionTexts.all(CHANNEL_EXAMPLES * 4)) {
        const text = extractDescription(full_text)
            .split('\n')
            .map(line => stripHtml(line))
            .filter(line => !posterPrefixes.some(p => p && line.startsWith(p)))
            .join('\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        if (text.length < 40 || seen.has(text)) continue;
        seen.add(text);
        examples.push(text);
        if (examples.length >= CHANNEL_EXAMPLES) break;
    }
    return examples;
}

export async function generateAuctionDetails(photoPath, locale = 'uk') {
    const apiKey = q.getSetting.get('OPENAI_API_KEY')?.value || process.env.OPENAI_API_KEY;
    if (!apiKey) {
        throw new Error('OPENAI_API_KEY_NOT_SET');
    }

    const openai = new OpenAI({
        apiKey: apiKey,
    });

    const base64Image = fs.readFileSync(photoPath, {encoding: 'base64'});
    const language = locale === 'uk' ? 'Ukrainian' : 'English';

    let examplesText = '';
    const channelExamples = getChannelExamples();
    if (channelExamples.length > 0) {
        examplesText += `\n\nLots recently published in the channel. Match their style: tone, wording, how the name is written, structure, length, use of emoji and formatting:\n\n` +
            channelExamples.map(ex => `---\n${ex}`).join('\n') + '\n---';
    }
    const confirmed = q.getRecentAiTrainingData.all(locale);
    if (confirmed.length > 0) {
        examplesText += `\n\nGenerated listings the admin approved or corrected. Treat them as the preferred level of detail:\n\n` +
            confirmed.map(ex => `---\n${ex.final_text}`).join('\n') + '\n---';
    }

    const prompt = `You write lot descriptions for a Telegram auction channel that sells retro and used gaming consoles, games, handhelds and other electronics. You get the first photo of the lot.

The description is posted as is; the bot adds the price, bid step and end date itself.

Structure:
- First line: the item name only (brand + model + edition/color; region if it can be told from the box, labels, language or rating stickers). This line becomes the lot title.
- Blank line.
- Condition in 1–3 short sentences: what is visible — scratches, scuffs, yellowing, cracks, screen state, box/manual condition.
- Blank line.
- What is included, listing only items visible in the photo. If only the device is visible, say that only the device is included.

Rules:
- Write in ${language}, plainly, like a seller in the channel, not like an advertisement. No sales talk, no superlatives, no hashtags, no prices, no delivery or payment terms.
- Do not invent accessories, functions or a "working" state you cannot see. Mention defects honestly.
- Plain text only, no Markdown. Maximum 400 characters.
- If the examples below differ from this structure, follow the examples.
- If the photo shows no item that could be sold, reply with one short line saying so.
- Output only the description, nothing else.${examplesText}
`;

    const response = await openai.chat.completions.create({
        model: "gpt-4.1-mini", messages: [{
            role: "user",
            content: [{type: "text", text: prompt},
                {
                    type: "image_url",
                    image_url: {
                        "url": `data:image/jpeg;base64,${base64Image}`,
                    }
                },
            ],
        },],
    });

    return response.choices[0].message.content.trim();
}
