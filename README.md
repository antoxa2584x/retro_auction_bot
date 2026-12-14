<div align="center">

# 🎮 Telegram Auction Bot

**Add the bot to your Telegram channel and run live, interactive auctions straight from the bot.**

A lightweight Node.js bot that posts and manages auctions in your channel — each with inline **Bid** & **Info** buttons — tracking participants and the current price, and automatically closing with a winner banner at the scheduled time.

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003B57?logo=sqlite&logoColor=white)](https://github.com/WiseLibs/better-sqlite3)
[![Telegram](https://img.shields.io/badge/Telegram-Bot%20API-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
![Version](https://img.shields.io/badge/version-2.1.0-blue)
![License](https://img.shields.io/badge/license-MIT-green)

**🌐 Language:** **English** · [Українська](README.uk.md)

</div>

---

## 📖 Table of Contents

- [Highlights](#-highlights)
- [Features](#-features)
- [How It Works](#-how-it-works)
- [Bot Commands](#-bot-commands)
- [Admin Panel](#-admin-panel)
- [Configuration](#-configuration)
- [Creating an Auction](#-creating-an-auction)
- [Photo Watermark](#-photo-watermark)
- [Website API](#-website-api)
- [Tech Stack](#-tech-stack)
- [Project Layout](#-project-layout)
- [Getting Started](#-getting-started)
- [License](#-license)

---

## ⭐ Highlights

|  | |
|---|---|
| 🕒 **Continuous auctions** | Auto-extends the deadline on last-minute bids to stop sniping. |
| 🏷️ **Live status hashtag** | Header is tagged `#active` while open and flips to `#finished` on close. |
| 🌍 **Bilingual** | Full Ukrainian & English UI, switchable from the admin panel. |
| 🤖 **AI generation** | Generate titles & descriptions from a photo with OpenAI. |
| 🔔 **Smart notifications** | Outbid alerts, custom reminders, auto 30-min warnings, new lot alerts, and quiet hours. |
| ⭐ **Ratings & second chance** | Buyers and sellers rate each other; lots a winner drops go to the next bidder. |
| 📝 **User submissions** | Users propose lots; admins review, edit, and approve. |
| 🖼 **Photo watermark** | Stamp your own PNG onto the main photo of every auction you post. |
| 💬 **Support chat** | Users write to the admins from the bot; admins reply from their DMs. |
| 🌐 **Website feed** | A read-only JSON API with active and sold lots and their photos, for your site. |
| 🛡️ **OTP-secured panel** | Full auction & settings management behind one-time-password auth. |

---

## ✨ Features

<details open>
<summary><b>Bidding & auctions</b></summary>

- **One-tap bidding with confirmation** — users are deep-linked from the channel to the bot's private chat to confirm, preventing accidental bids.
- **Custom bid amount** — besides the next step, a bidder can type any whole amount at or above the minimum (spaces are fine: `1 500`); it is confirmed the same way.
- **Reachable winners only** — a bid needs a Telegram @username and a profile that can be linked to (Forwarded Messages privacy not set to "Nobody"), so the seller can always contact the winner. Banned users can't bid.
- **Continuous auctions** — a bid placed near the deadline extends the end time (e.g. +5 min), preventing last-second sniping. The new end time is written into the post.
- **Consistent channel post** — post updates for one auction are applied in order and from the latest state, so quick back-to-back bids never leave an old price or end time showing.
- **Quick outbid response** — outbid notifications include a "Quick Bid" button to re-raise in a single tap.
- **Interactive Info button** — reveals recent bidders in a short alert, collapsing consecutive bids from the same user.
- **Robust scheduled closing** — powered by `node-schedule`; restores jobs on restart, posts a winner (or "no bids") banner, and retries the post edits when Telegram rate-limits them. Winner and admin messages are sent exactly once.
- **Live status hashtag** — the post header is tagged `#active` (`#активний`) while bidding is open and automatically flipped to `#finished` (`#завершений`) when the auction closes, in the bot's language. A restarted auction is published as a fresh post tagged `#active`.
- **Categories** — an optional admin-defined list (e.g. Figures, Merch, Games); posting wizards ask for one, and the website can filter by it.

</details>

<details>
<summary><b>Users & engagement</b></summary>

- **Subscriptions & custom reminders** — subscribe to any auction and set reminders (1h / 2h / 3h / 6h / 12h before closing).
- **Automatic end-of-auction warning** — a 30-minute heads-up is sent to all active participants.
- **Real-time notifications** — private messages on being outbid or winning.
- **Portfolio & watchlist** — `/menu` shows active bids, history, and watched auctions.
- **Automatic winner contact** — winners get the admin's contact and a link back to the post.
- **User-submitted auctions** — submit lots via the bot with per-user limits, an optional rules-confirmation step, and a global on/off toggle.
- **Restart requests** — a seller can ask to re-run a finished lot from `/my` with a new start price, step and duration; an admin approves or rejects it.
- **Contact admin** — a support chat in the bot (`/support` or the menu): users send a message (with photos, text as the caption) and any admin can reply.
- **New lot alerts** — `/alerts`: follow categories and title keywords and get a message as soon as a matching lot goes up.
- **Notification settings** — `/notifications`: turn outbid alerts, the 30-minute warning, new lot alerts and broadcasts on or off, and set quiet hours (22–08, 23–08 or 00–09). During quiet hours messages wait until morning (outbids on the same lot collapse into the latest one, and ones about lots that ended are dropped); the 30-minute warning is skipped.
- **Seller stats** — every card in `/my` shows bids, bidders, watchers and the final price against the start price; a Summary button totals all your lots.
- **Ratings** — after a finished lot the winner rates the seller and the seller rates the winner (👍/👎 with an optional comment) from `/won` and `/my`. The seller's rating is shown on the bid confirmation, and admins see ratings on auction cards and pending submissions.
- **Second-chance offers** — if a winner doesn't complete the deal, the seller (from `/my`) or an admin (from the auction card) offers the lot to the next-highest bidder at their own bid. They have 24 hours to accept and, if they do, become the winner.

</details>

<details>
<summary><b>Admin & customization</b></summary>

- **Advanced admin panel** — OTP-authenticated private panel to manage auctions, submissions, and all settings.
- **Auction posting wizard** — step-by-step creation (photo → title → category → price → step → end date → continuous → contact).
- **AI auction generation** — OpenAI (`gpt-4.1-mini`) turns an uploaded photo into a professional title and description.
- **Customizable templates** — edit the post header, footer, and every field label from the bot.
- **Custom currency** — any symbol or name (₴, $, €, BTC, …) used across all auctions.
- **Rich media support** — shows the auction's photo and full original text at the confirmation step.
- **Smart parsing** — extracts lot name, min bid, step, and end time from posts with dynamic regex that adapts to custom labels.

</details>

---

## 🧠 How It Works

```mermaid
flowchart LR
    A["Auction posted<br/>(admin or approved user)"] --> B["Bot parses post<br/>+ adds Bid / Info buttons"]
    B --> C["User taps Bid<br/>→ deep-link to bot"]
    C --> D["Confirm in private chat"]
    D --> E["Price updated,<br/>keyboard refreshed,<br/>previous leader notified"]
    E --> F["Scheduler closes auction<br/>→ winner banner + DM"]
```

1. **Auction is posted** to the channel — by an admin (wizard/manual) or a user whose submission was approved. For user submissions, a **rules confirmation** step can be required first. The bot listens to `channel_post`, parses the details, saves the auction, and attaches the **Bid** and **Info** buttons.
2. **User taps "Bid"** and is redirected to the bot via a deep link (`/start bid_CHATID_MSGID`).
3. **Confirmation in the bot** — the item's photo/text and required bid amount are shown; the user confirms.
4. **Processing** — the bot checks the bidder (not banned, has an @username, linkable profile), validates the price in a single database transaction, refreshes the channel post, and notifies the previous leader.
5. **Auction end** — the scheduler triggers the closing sequence, flipping the header hashtag to `#finished`, updating the post with the winner, and notifying them privately.

---

## 💬 Bot Commands

### 👤 User

| Command | Description |
|---------|-------------|
| `/start` | Start the bot and see the welcome message. |
| `/menu` | Main menu — active bids, won auctions, watchlist, and submit new auctions. |
| `/my` | Auctions you posted — active and finished. |
| `/bids` | Active auctions you have bid on (leading or outbid). |
| `/won` | Auctions you have won. |
| `/alerts` | New lot alerts by category and keyword. |
| `/notifications` | Notification settings and quiet hours. |
| `/support` | Write to the admins. |
| `/about` | Bot information and current version. |

### 🔐 Admin

| Command | Description |
|---------|-------------|
| `/admin` | Request an OTP code for admin authentication. |
| `/admin_panel` | Open the admin management interface (requires authentication). |

---

## 🛠️ Admin Panel

Access the panel in three steps:

1. Send `/admin` to the bot in a private chat.
2. Retrieve the **OTP code** and send it back.
3. Open the management interface with `/admin_panel`.

<details>
<summary><b>Panel capabilities</b></summary>

- **⏳ Pending submissions** — review, edit, and approve user-submitted auctions, or reject them with a ready-made reason (closed profile, rules, emojis, poor photos, missing disc photo, wrong category) that is explained to the user.
- **➕ Post new auction** — wizard: image → title & description (or **AI Generate**) → category (when categories are set) → minimum bid → bid step → end date & time → continuous toggle → contact nickname. The post is labelled "Lot from admin — @you".
- **📋 Active / finished lists** — browse and manage all auctions.
- **🔍 Detailed view** — current price, leader (with profile link), and end date.
- **🔙 Remove last bid** — undo the latest bid; the previous bidder becomes the leader again and the removed bidder is notified.
- **🏁 Finish immediately** — instantly close any active auction.
- **🔄 Restart** — re-post a finished auction with a new end date. Users' restart requests wait in a restart queue.
- **💬 Support** — user messages arrive in every admin's DMs with a reply button; the first reply wins, and the last 50 messages are kept in the history.
- **🚫 Bans** — banned users can't place bids or submit auctions. Ban the winner or seller from a finished auction's card, ban anyone by Telegram User ID, unban from the ban list, and confirm or decline users' ban requests: a seller can request a ban of their lot's winner and a winner of the seller, with an explanation, from `/my` and `/won`.
- **⚙️ Settings**
  - *Main* — Channel ID, Contact Nickname, OpenAI API Key, Language, Currency, Timezone, and Continuous Minutes.
  - *Auction template* — header, footer, and labels (Min Bid, Current Bid, Bid Step, End Date).
  - *Defaults* — default days & time for new auctions, Max Active Auctions per User, the Rules Link, Categories, and the User Auctions Posting toggle.
  - *Watermark* — upload a PNG and choose its position, size, and opacity; it is stamped onto the main photo of auctions posted from the admin panel.
- **👥 Admin management** — add or remove admins by Telegram User ID.
- **📢 Broadcast** — message every user who has interacted with the bot.

</details>

---

## ⚙️ Configuration

Create a `.env` file. Only the bot token is required:

```env
BOT_TOKEN=your_bot_token   # Required
OPENAI_API_KEY=sk-...      # Optional — used when no key is set in the admin panel
WEB_PORT=3010              # Optional — website API port (default 3010)
WEB_HOST=127.0.0.1         # Optional — website API address (default localhost only)
```

Everything else — Channel ID, Timezone, Contact Nickname, OpenAI Key, Language, Currency, Categories, and post templates — is configured through the **Admin Panel** and stored in the database.

Structured logs are written to `logs/bot-YYYY-MM-DD.log` and kept for 7 days.

---

## 📝 Creating an Auction

Auctions are created **through the bot** — there's no need to format channel posts by hand:

- **Admin wizard** — open the admin panel and choose **➕ Post New Auction**, then follow the steps (image → title & description → category → minimum bid → bid step → end date → continuous → contact). The bot publishes the auction to the channel with the **Bid** and **Info** buttons already attached.
- **User submissions** — users submit lots via the bot; an admin reviews and approves them, and the bot publishes them the same way.

> **Advanced / legacy:** the bot will also pick up a manually-typed channel post if it matches the configured label format (Auction Header, Min Bid, Bid Step, and End Date labels, all editable in the admin panel). This is only a fallback — the wizard is the recommended way to create auctions.

---

## 🖼 Photo Watermark

Stamp your own logo onto the main photo of every auction you post from the admin panel.

Open **⚙️ Settings → 🖼 Watermark**, upload a PNG, and choose how it sits on the photo:

| Setting | What it does |
|---------|--------------|
| **Image** | The watermark PNG itself. Upload once; replace it any time. |
| **Apply watermark** | Master on/off switch — keeps the image but stops stamping it. |
| **Position** | A 3×3 grid: any corner, any edge, or dead center. |
| **Size** | Width as a percentage of the photo (default 25%), so it scales with any image. |
| **Opacity** | 1–100% (default 100%). |
| **Preview** | Renders your current settings over a sample image, so you can check placement before anything goes live. |

> ⚠️ **Send the PNG as a file, not as a photo.** Telegram re-encodes photo uploads to JPEG, which destroys transparency and would leave a solid rectangle over your images. Use the paperclip → **File**.

**Scope:** the watermark is applied to the **main photo of auctions published through the admin wizard** only. Extra gallery photos and user-submitted auctions you approve are left untouched. If watermarking fails for any reason, the auction is posted with the original photo rather than being held back.

The PNG is stored in the database, so it travels with your `auction.sqlite3` backup.

---

## 🌐 Website API

The bot runs a small read-only HTTP API for a public auctions page. It listens on `127.0.0.1:3010` by default (see [Configuration](#-configuration)); put a reverse proxy such as nginx in front of it to expose `/api/`. It only serves auctions from the configured channel and never exposes who is leading or who posted a lot — only whether an admin posted it.

| Endpoint | Returns |
|----------|---------|
| `GET /api/auctions` | Active lots (price, step, end time, participants, category, links to the post and to bid), plus the channel link, categories and sold count. Cached 5 s. |
| `GET /api/auctions/finished` | Sold lots, newest first. Query: `q` (search), `by=admin\|users`, `cat`, `sort=price`, `offset`, `limit` (max 60). |
| `GET /api/auctions/item/:id` | One active or sold lot with the seller's description. |
| `GET /api/auctions/index` | Every lot that has a page, for a sitemap. |
| `GET /api/auctions/:id/photo` | Main photo, resized to 640 px. |
| `GET /api/auctions/:id/photo/:n` | Photo `n` of the lot, resized to 1280 px (also at `/auction-photos/:id/:n.jpg`). |

Photos are fetched from Telegram, re-encoded as JPEG and kept in an in-memory cache; at most 4 are processed at once. Lots that closed without a bid aren't served.

---

## 🧰 Tech Stack

| Dependency | Purpose |
|------------|---------|
| **node-telegram-bot-api** | Telegram Bot API framework |
| **better-sqlite3** | Embedded SQLite database |
| **node-schedule** | Scheduled auction closing |
| **date-fns** / **date-fns-tz** | Date & timezone handling |
| **openai** | Optional AI title/description generation |
| **sharp** | Watermark compositing and website photo resizing |
| **dotenv** | Environment configuration |

> Requires **Node.js 18+**.

---

## 📁 Project Layout

```
src/
├─ bot.js               # Entry point — wires handlers, restores jobs
├─ config/env.js        # Environment variables & dynamic settings
├─ services/
│  ├─ db.js             # SQLite schema & operations
│  ├─ scheduler.js      # Auction closing & notifications
│  ├─ web.js            # Read-only website API
│  ├─ i18n.js           # UK/EN internationalization
│  ├─ bans.js           # User bans
│  ├─ categories.js     # Admin-defined lot categories
│  ├─ alerts.js         # New lot alerts by category & keyword
│  ├─ prefs.js          # Notification settings & quiet hours
│  ├─ ratings.js        # Buyer/seller ratings
│  ├─ secondChance.js   # Second-chance offers to the next bidder
│  ├─ visibility.js     # Bidder profile-visibility check
│  ├─ watermark.js      # Watermark storage & photo compositing
│  ├─ openai.js         # AI title/description generation
│  └─ logger.js         # Structured daily log files
├─ handlers/
│  ├─ channelPost.js    # Processes new auctions from the channel
│  ├─ user/             # /start, /menu, /my, /bids, /won, /alerts, /notifications, /support, bidding, ratings, second chance, bans
│  └─ admin/            # Panel, auth, settings, posting wizard, bans, support, broadcast
├─ locales/             # Translations (uk.json, en.json)
└─ utils/               # Shared helpers & keyboards
```

**Database & migrations:** the bot uses SQLite (`auction.sqlite3`) and, on startup, automatically adds any missing columns/tables when upgrading.

---

## 🚀 Getting Started

```bash
# 1. Install dependencies
npm install

# 2. Add your bot token
echo "BOT_TOKEN=your_bot_token" > .env

# 3. Run
npm start
```

Then send `/admin` to your bot to authenticate and finish configuration from the panel.

Run the tests with `npm test` (Node's built-in test runner; each test file uses its own temporary database, so it never touches `auction.sqlite3`).

---

## 📜 License

Released under the **MIT** License.
