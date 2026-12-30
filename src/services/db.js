import Database from 'better-sqlite3';
import { safeTitle } from '../utils/html.js';

export const db = new Database('auction.sqlite3');

/** The on/off columns of user_prefs, one per kind of optional notification. */
export const PREF_COLUMNS = ['outbid', 'reminders', 'alerts', 'broadcasts'];
db.pragma('journal_mode = WAL');

db.exec(`
    CREATE TABLE IF NOT EXISTS auctions
    (
        chat_id INTEGER,
        message_id INTEGER,
        title TEXT,
        full_text TEXT,
        photo_id TEXT,
        min_bid INTEGER,
        step INTEGER,
        current_price INTEGER,
        leader_id INTEGER,
        leader_name TEXT,
        admin_contact TEXT,
        end_at TEXT,
        status TEXT DEFAULT 'active',
        participants_count INTEGER DEFAULT 0,
        PRIMARY KEY (chat_id, message_id)
    );

    CREATE TABLE IF NOT EXISTS bids
    (
        chat_id INTEGER,
        message_id INTEGER,
        user_id INTEGER,
        amount INTEGER,
        ts TEXT
    );

    CREATE TABLE IF NOT EXISTS participants
    (
        chat_id INTEGER,
        message_id INTEGER,
        user_id INTEGER,
        username TEXT,
        first_name TEXT,
        last_name TEXT,
        PRIMARY KEY (chat_id, message_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS admins
    (
        user_id INTEGER PRIMARY KEY,
        username TEXT,
        first_name TEXT,
        last_name TEXT,
        otp_code TEXT,
        otp_expires_at TEXT
    );

    CREATE TABLE IF NOT EXISTS settings
    (
        key TEXT PRIMARY KEY,
        value TEXT
    );

    CREATE TABLE IF NOT EXISTS admin_otp_requests
    (
        user_id INTEGER,
        request_date TEXT,
        count INTEGER DEFAULT 0,
        PRIMARY KEY (user_id, request_date)
    );

    CREATE TABLE IF NOT EXISTS ai_training_data
    (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        image_hash TEXT,
        final_text TEXT,
        locale TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS pending_auctions
    (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        title TEXT,
        full_text TEXT,
        photo_ids TEXT, -- Comma-separated file_ids
        min_bid INTEGER,
        step INTEGER,
        end_at TEXT,
        is_continuous INTEGER DEFAULT 0,
        continuous_minutes INTEGER DEFAULT 5,
        status TEXT DEFAULT 'pending', -- pending, approved, rejected, cancelled
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Users' restart requests still awaiting an admin, for the admin-panel restart
    -- queue. One per auction: a newer request replaces the older one.
    CREATE TABLE IF NOT EXISTS restart_requests
    (
        chat_id INTEGER,
        message_id INTEGER,
        user_id INTEGER,
        user_name TEXT,
        min_bid INTEGER,
        step INTEGER,
        duration_days INTEGER,
        hour INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (chat_id, message_id)
    );

    CREATE TABLE IF NOT EXISTS support_messages
    (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        user_name TEXT,
        message TEXT,
        photo_ids TEXT, -- Comma-separated file_ids attached by the user
        admin_reply TEXT,
        reply_photo_ids TEXT, -- Comma-separated file_ids attached by the answering admin
        status TEXT DEFAULT 'open', -- open, closed
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        replied_at DATETIME
    );

    CREATE TABLE IF NOT EXISTS notifications
    (
        chat_id INTEGER,
        message_id INTEGER,
        user_id INTEGER,
        hours INTEGER,
        PRIMARY KEY (chat_id, message_id, user_id)
    );

    -- Cached result of the "can this user be linked to?" probe, i.e. their
    -- Telegram "Forwarded Messages" privacy setting. See services/visibility.js.
    CREATE TABLE IF NOT EXISTS user_visibility
    (
        user_id INTEGER PRIMARY KEY,
        visible INTEGER NOT NULL,
        checked_at INTEGER NOT NULL -- epoch ms of the probe
    );

    -- Binary assets uploaded by admins (currently just the watermark PNG).
    -- Kept in the DB rather than on disk so a single sqlite backup carries
    -- everything the bot needs to run.
    CREATE TABLE IF NOT EXISTS assets
    (
        key TEXT PRIMARY KEY,
        data BLOB NOT NULL,
        mime TEXT,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Users barred from bidding and from submitting auctions. user_name is
    -- captured at ban time so the ban list can name people who never show up
    -- in participants (a seller who only ever posted).
    CREATE TABLE IF NOT EXISTS banned_users
    (
        user_id INTEGER PRIMARY KEY,
        user_name TEXT,
        reason TEXT,
        banned_by INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- A seller asking to ban their lot's winner, or a winner asking to ban the
    -- seller, with the explanation an admin reviews before confirming.
    CREATE TABLE IF NOT EXISTS ban_requests
    (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        requester_id INTEGER,
        requester_name TEXT,
        target_id INTEGER,
        target_role TEXT, -- winner, owner
        chat_id INTEGER,
        message_id INTEGER,
        title TEXT,
        explanation TEXT,
        status TEXT DEFAULT 'pending', -- pending, approved, declined
        handled_by INTEGER,
        decline_reason TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        handled_at DATETIME
    );

    -- Per-user notification preferences. A user with no row gets every
    -- notification and no quiet hours (see services/prefs.js).
    CREATE TABLE IF NOT EXISTS user_prefs
    (
        user_id INTEGER PRIMARY KEY,
        outbid INTEGER DEFAULT 1,
        reminders INTEGER DEFAULT 1, -- the automatic 30-minute warning
        alerts INTEGER DEFAULT 1, -- new-lot alerts (category / keyword)
        broadcasts INTEGER DEFAULT 1,
        quiet_start INTEGER, -- hour 0-23 in the bot's timezone; NULL = no quiet hours
        quiet_end INTEGER
    );

    -- Notifications quiet hours used to hold back until morning; now they go
    -- out silently instead, and services/prefs.js only drains what's left here.
    CREATE TABLE IF NOT EXISTS deferred_messages
    (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        dedupe_key TEXT,
        text TEXT NOT NULL,
        photo_id TEXT,
        reply_markup TEXT, -- JSON
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_deferred_user ON deferred_messages (user_id, id);

    -- New-lot alerts: a user is told about every new lot in a category they
    -- follow, or whose title contains one of their keywords. Categories are
    -- stored by name, so one the admin later renames simply stops matching.
    CREATE TABLE IF NOT EXISTS alert_categories
    (
        user_id INTEGER,
        category TEXT,
        PRIMARY KEY (user_id, category)
    );
    CREATE TABLE IF NOT EXISTS alert_keywords
    (
        user_id INTEGER,
        keyword TEXT, -- stored lower-cased
        PRIMARY KEY (user_id, keyword)
    );

    -- Buyer and seller rating each other after a finished lot. One rating per
    -- rater and ratee per lot, final once given. The ratee is part of
    -- the key because a lot can change winner (second-chance offer): the seller
    -- rates the winner who dropped out and the one who took over separately.
    CREATE TABLE IF NOT EXISTS ratings
    (
        chat_id INTEGER,
        message_id INTEGER,
        rater_id INTEGER,
        ratee_id INTEGER,
        score INTEGER NOT NULL, -- 1 or -1
        comment TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (chat_id, message_id, rater_id, ratee_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ratings_ratee ON ratings (ratee_id);

    -- Second-chance offers: a finished lot whose winner didn't follow through is
    -- offered to the next-highest bidder at their own last bid.
    CREATE TABLE IF NOT EXISTS second_chance_offers
    (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id INTEGER,
        message_id INTEGER,
        previous_winner_id INTEGER,
        offered_to INTEGER,
        amount INTEGER,
        offered_by INTEGER,
        status TEXT DEFAULT 'pending', -- pending, accepted, declined, expired
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        handled_at DATETIME
    );
    CREATE INDEX IF NOT EXISTS idx_second_chance_auction ON second_chance_offers (chat_id, message_id);

    -- Covering index for the hot bid-path queries (getLastBid, getNewLeader,
    -- checkBidExists, selectBidsForInfo, getBidders) which all filter by
    -- (chat_id, message_id) and often order by ts.
    CREATE INDEX IF NOT EXISTS idx_bids_auction ON bids (chat_id, message_id, ts);
    CREATE INDEX IF NOT EXISTS idx_notifications_auction ON notifications (chat_id, message_id);

    -- Auction-list queries filter on these columns and would otherwise full-scan
    -- the auctions table (selectActive/getAllActiveAuctions, getCreatedAuctions,
    -- getWonAuctions).
    CREATE INDEX IF NOT EXISTS idx_auctions_status ON auctions (status);
    CREATE INDEX IF NOT EXISTS idx_auctions_leader ON auctions (status, leader_id);
    -- NOTE: the index on creator_id can't live here — the column is added by the
    -- migration loop below, so on a fresh database it doesn't exist yet. It is
    -- created right after that loop instead.
`);

// Migration: add missing columns to auctions table if they don't exist
const columns = db.prepare("PRAGMA table_info(auctions)").all();
const columnNames = columns.map(c => c.name);

const migrations = [
    { name: 'full_text', type: 'TEXT' },
    { name: 'photo_id', type: 'TEXT' },
    { name: 'participants_count', type: 'INTEGER DEFAULT 0' },
    { name: 'admin_contact', type: 'TEXT' },
    { name: 'is_continuous', type: 'INTEGER DEFAULT 0' },
    { name: 'continuous_minutes', type: 'INTEGER DEFAULT 5' },
    { name: 'creator_id', type: 'INTEGER' },
    // One-time claim flag for a user's restart *request*: whoever approves or
    // rejects it first settles it, and a rejected request stays claimed forever so
    // a second admin can't settle it again. Never used as an in-flight lock — see
    // restart_in_progress.
    { name: 'restart_handled', type: 'INTEGER DEFAULT 0' },
    // Short-lived lock held while a restart is actually being posted to the
    // channel, so two admins (or a double tap) can't post it twice. Cleared on
    // startup because a process that dies mid-restart can't release it itself.
    { name: 'restart_in_progress', type: 'INTEGER DEFAULT 0' },
    // Comma-separated file_ids of ALL photos (main + gallery). photo_id above is
    // just photoIds[0]; this preserves the additional photos so a restart can
    // repost the full gallery.
    { name: 'photo_ids', type: 'TEXT' },
    // Comma-separated message_ids of the posted additional-photo gallery, so a
    // restart can delete the old gallery alongside the old main post.
    { name: 'gallery_msg_ids', type: 'TEXT' },
    // One-time claim flag for the "auction ended" DMs (winner + admins). Kept
    // separate from status because the row is marked finished before the post
    // edits run: a close that dies on a rate-limited edit is retried, and the
    // retry would otherwise see 'finished' and skip the notifications forever.
    { name: 'close_notified', type: 'INTEGER DEFAULT 0' },
    // One of the CATEGORIES setting's names, picked in the posting wizard; the
    // website filters on it. NULL for lots posted before categories existed.
    { name: 'category', type: 'TEXT' },
    // 'rich' for a lot posted as a rich message (photo slideshow and buttons
    // inside the post), NULL for the classic photo + caption + inline keyboard.
    // Every edit of the post branches on it: the two kinds are edited differently.
    { name: 'post_kind', type: 'TEXT' },
    // JSON of the inline keyboard last rendered into a rich post. A rich post is
    // always rewritten whole, so a text-only edit needs the buttons it already
    // shows, and a button-only edit takes the text from full_text.
    { name: 'post_kb', type: 'TEXT' }
];

const supportColumns = db.prepare("PRAGMA table_info(support_messages)").all();
const supportColumnNames = supportColumns.map(c => c.name);
const supportMigrations = [
    // Photos attached to a support ticket: the user's on the way in, the
    // answering admin's on the way out. Comma-separated file_ids, first one
    // carries the caption when the ticket is re-sent.
    { name: 'photo_ids', type: 'TEXT' },
    { name: 'reply_photo_ids', type: 'TEXT' }
];

for (const m of supportMigrations) {
    if (!supportColumnNames.includes(m.name)) {
        console.log(`Migrating: Adding column ${m.name} to support_messages table`);
        db.exec(`ALTER TABLE support_messages ADD COLUMN ${m.name} ${m.type}`);
    }
}

const adminColumns = db.prepare("PRAGMA table_info(admins)").all();
const adminColumnNames = adminColumns.map(c => c.name);
const adminMigrations = [
    { name: 'first_name', type: 'TEXT' },
    { name: 'last_name', type: 'TEXT' }
];

for (const m of adminMigrations) {
    if (!adminColumnNames.includes(m.name)) {
        console.log(`Migrating: Adding column ${m.name} to admins table`);
        db.exec(`ALTER TABLE admins ADD COLUMN ${m.name} ${m.type}`);
    }
}

const banRequestColumnNames = db.prepare("PRAGMA table_info(ban_requests)").all().map(c => c.name);
if (!banRequestColumnNames.includes('decline_reason')) {
    console.log('Migrating: Adding column decline_reason to ban_requests table');
    db.exec('ALTER TABLE ban_requests ADD COLUMN decline_reason TEXT');
}

const pendingColumns = db.prepare("PRAGMA table_info(pending_auctions)").all();
const pendingColumnNames = pendingColumns.map(c => c.name);
const pendingMigrations = [
    // Who submitted the lot. The approved post credits them by name (see
    // buildAuctionText in utils/utils.js), and the poster isn't guaranteed to
    // appear in `participants` — submitting a lot isn't bidding on one — so the
    // handle has to be captured at submission time. Rows predating this fall
    // back to a lookup by id.
    { name: 'username', type: 'TEXT' },
    { name: 'first_name', type: 'TEXT' },
    { name: 'last_name', type: 'TEXT' },
    // Carried onto the auction when the submission is approved.
    { name: 'category', type: 'TEXT' },
    // The duration the submitter picked. The end time is counted from the
    // moment an admin approves the lot (see pendingEndAt in utils/utils.js),
    // not from submission. Rows predating this keep their fixed end_at.
    { name: 'duration_days', type: 'INTEGER' },
    { name: 'end_hour', type: 'INTEGER' }
];

for (const m of pendingMigrations) {
    if (!pendingColumnNames.includes(m.name)) {
        console.log(`Migrating: Adding column ${m.name} to pending_auctions table`);
        db.exec(`ALTER TABLE pending_auctions ADD COLUMN ${m.name} ${m.type}`);
    }
}

for (const m of migrations) {
    if (!columnNames.includes(m.name)) {
        console.log(`Migrating: Adding column ${m.name} to auctions table`);
        db.exec(`ALTER TABLE auctions ADD COLUMN ${m.name} ${m.type}`);
        // Auctions that finished before the flag existed already had their DMs
        // sent (or permanently lost); either way a later close must not mail
        // their winners again, so claim them all up front.
        if (m.name === 'close_notified') {
            db.exec(`UPDATE auctions SET close_notified=1 WHERE status='finished'`);
        }
    }
}

// Indexes over migrated columns belong here rather than in the schema block
// above: CREATE TABLE only defines the original columns, so on a brand-new
// database creator_id exists only once the loop above has added it. Running this
// too early aborted startup with "no such column: creator_id" — which only ever
// hit fresh installs, since every migrated database already had the column.
db.exec(`CREATE INDEX IF NOT EXISTS idx_auctions_creator ON auctions (creator_id)`);

// A restart that was interrupted by a crash or a redeploy leaves its lock behind,
// and nothing else ever clears it: the auction's restart button would stay dead
// for good. No restart can be in flight while the process is starting up.
db.exec(`UPDATE auctions SET restart_in_progress=0 WHERE restart_in_progress<>0`);

// Migration: titles are embedded straight into HTML messages, but older rows hold
// them raw ("Tom & Jerry", "Стан <3") or with half a tag left from truncating
// HTML to 50 chars, and either one makes Telegram reject the whole message.
// safeTitle() leaves an already safe title unchanged, so this is a no-op on
// every start after the first.
for (const table of ['auctions', 'pending_auctions', 'ban_requests']) {
    const unsafe = db.prepare(`SELECT rowid AS rid, title FROM ${table} WHERE title LIKE '%<%' OR title LIKE '%>%' OR title LIKE '%&%'`).all()
        .map(row => ({ rid: row.rid, title: row.title, safe: safeTitle(row.title) }))
        .filter(row => row.safe !== row.title);
    if (unsafe.length === 0) continue;
    const updateTitle = db.prepare(`UPDATE ${table} SET title=? WHERE rowid=?`);
    db.transaction((rows) => {
        for (const row of rows) updateTitle.run(row.safe, row.rid);
    })(unsafe);
    console.log(`Migrating: made ${unsafe.length} ${table} title(s) safe for HTML messages`);
}

//
// Helpers for undo-last-bid
//

// 1) last bid (the most recent by ts DESC)
const getLastBid = db.prepare(`
  SELECT rowid AS rid, chat_id, message_id, user_id, amount, ts
    FROM bids
   WHERE chat_id=? AND message_id=?
   ORDER BY ts DESC, rowid DESC
   LIMIT 1
`); // NEW

// 2) delete bid by rowid
const deleteBidByRowId = db.prepare(`
  DELETE FROM bids
   WHERE rowid=?
`); // NEW

// 3) after we remove the last bid, we need the NEW last bid (again ts DESC LIMIT 1)
const getNewLeader = db.prepare(`
  SELECT b.user_id, b.amount, b.ts,
         p.username, p.first_name, p.last_name
    FROM bids b
    LEFT JOIN participants p
      ON p.chat_id=b.chat_id AND p.message_id=b.message_id AND p.user_id=b.user_id
   WHERE b.chat_id=? AND b.message_id=?
   ORDER BY b.ts DESC, b.rowid DESC
   LIMIT 1
`); // NEW

// 4) count unique participants
const countParticipants = db.prepare(`
  SELECT COUNT(DISTINCT user_id) AS cnt
    FROM bids
   WHERE chat_id=? AND message_id=?
`); // NEW

// 5) reset auction to "no bids" state
const resetAuctionNoBids = db.prepare(`
  UPDATE auctions
     SET current_price=min_bid,
         leader_id=NULL,
         leader_name=NULL,
         participants_count=0
   WHERE chat_id=? AND message_id=?
`); // NEW

/**
 * Database access object containing prepared statements for all auction operations.
 */
export const q = {
  /**
   * Inserts a new auction or replaces an existing one.
   * @type {import('better-sqlite3').Statement}
   */
  insertAuction: db.prepare(`
    INSERT OR REPLACE INTO auctions
      (chat_id, message_id, title, full_text, photo_id, photo_ids, min_bid, step, current_price, leader_id, leader_name, admin_contact, end_at, status, participants_count, is_continuous, continuous_minutes, creator_id, category)
    VALUES (@chat_id, @message_id, @title, @full_text, @photo_id, @photo_ids, @min_bid, @step, @current_price, NULL, NULL, @admin_contact, @end_at, 'active', 0, @is_continuous, @continuous_minutes, @creator_id, @category)
  `),

  /**
   * Stores the message_ids of an auction's posted additional-photo gallery.
   * Called after the gallery is sent (its message_ids aren't known at insert time).
   * @type {import('better-sqlite3').Statement}
   */
  setGalleryMsgIds: db.prepare(`UPDATE auctions SET gallery_msg_ids=? WHERE chat_id=? AND message_id=?`),

  /**
   * Marks an auction's channel post as a rich message. Run right after
   * insertAuction, which (INSERT OR REPLACE) resets it to NULL.
   * @type {import('better-sqlite3').Statement}
   */
  setPostKind: db.prepare(`UPDATE auctions SET post_kind=? WHERE chat_id=? AND message_id=?`),

  /**
   * Stores the keyboard last rendered into a rich post (JSON).
   * @type {import('better-sqlite3').Statement}
   */
  setPostKb: db.prepare(`UPDATE auctions SET post_kb=? WHERE chat_id=? AND message_id=?`),

  /**
   * Retrieves an auction by its chat ID and message ID.
   * @type {import('better-sqlite3').Statement}
   */
  getAuction: db.prepare(`SELECT * FROM auctions WHERE chat_id=? AND message_id=?`),

  /**
   * Retrieves auctions by message ID alone, ignoring the chat. Diagnostics only:
   * when a lookup by (chat_id, message_id) misses, this tells a row that was
   * never written apart from one stored under a different chat_id.
   * @type {import('better-sqlite3').Statement}
   */
  getAuctionsByMessageId: db.prepare(`SELECT chat_id, message_id, status, end_at FROM auctions WHERE message_id=?`),

  /**
   * Updates the current state of an auction (price, leader, participants count).
   * @type {import('better-sqlite3').Statement}
   */
  updateState: db.prepare(`
    UPDATE auctions
       SET current_price=?, leader_id=?, leader_name=?, participants_count=?, end_at=?
     WHERE chat_id=? AND message_id=?
  `),

  /**
   * Marks an auction as finished.
   * @type {import('better-sqlite3').Statement}
   */
  finish: db.prepare(`UPDATE auctions SET status='finished' WHERE chat_id=? AND message_id=?`),

  /**
   * Atomically claims a user's restart *request* so that only the first admin who
   * approves or rejects it succeeds. Returns `changes === 1` for the winning claim
   * and `changes === 0` when another admin already settled it. The claim outlives
   * the request it settled — {@link reopenRestartRequest} clears it when the user
   * sends a fresh one — so this must not be used to guard the admin-panel restart:
   * that uses {@link lockRestart}.
   * @type {import('better-sqlite3').Statement}
   */
  claimRestart: db.prepare(`UPDATE auctions SET restart_handled=1 WHERE chat_id=? AND message_id=? AND restart_handled=0`),

  /**
   * Atomically claims the close notifications (winner DM + admin "ended" DM) for
   * an auction, so a close that gets retried after a rate-limited post edit
   * still sends them exactly once. Returns `changes === 1` for the winning claim
   * and `changes === 0` when they were already sent.
   * @type {import('better-sqlite3').Statement}
   */
  claimCloseNotify: db.prepare(`UPDATE auctions SET close_notified=1 WHERE chat_id=? AND message_id=? AND close_notified=0`),

  /**
   * Releases the close-notification claim so the queued close retry can send the
   * DMs, used when the claiming attempt failed before it got to them.
   * @type {import('better-sqlite3').Statement}
   */
  releaseCloseNotify: db.prepare(`UPDATE auctions SET close_notified=0 WHERE chat_id=? AND message_id=?`),

  /**
   * Releases a previously-claimed restart so it can be retried after a failure.
   * @type {import('better-sqlite3').Statement}
   */
  releaseRestart: db.prepare(`UPDATE auctions SET restart_handled=0 WHERE chat_id=? AND message_id=?`),

  /**
   * Clears the settled-request claim when the user sends a *new* restart request
   * for the same auction, so the fresh request can be approved or rejected. Without
   * it the claim left behind by an earlier settled request — a rejection, above all —
   * would make every later request for that auction answer "already processed".
   * Skipped while a restart of this auction is being posted, so a request fired
   * mid-approval can't hand a second admin a claim on the post already going out.
   * @type {import('better-sqlite3').Statement}
   */
  reopenRestartRequest: db.prepare(`UPDATE auctions SET restart_handled=0 WHERE chat_id=? AND message_id=? AND restart_in_progress=0`),

  /**
   * Takes the in-flight lock for posting a restart of this auction. Returns
   * `changes === 1` for the winning caller and `changes === 0` while another
   * restart of the same auction is still being posted.
   * @type {import('better-sqlite3').Statement}
   */
  lockRestart: db.prepare(`UPDATE auctions SET restart_in_progress=1 WHERE chat_id=? AND message_id=? AND restart_in_progress=0`),

  /**
   * Releases the in-flight restart lock so the restart can be retried. A restart
   * that succeeds deletes the row instead, taking the lock with it.
   * @type {import('better-sqlite3').Statement}
   */
  unlockRestart: db.prepare(`UPDATE auctions SET restart_in_progress=0 WHERE chat_id=? AND message_id=?`),

  /**
   * Deletes an auction record.
   * @type {import('better-sqlite3').Statement}
   */
  deleteAuction: db.prepare(`DELETE FROM auctions WHERE chat_id=? AND message_id=?`),

  /**
   * Inserts a new bid into the history.
   * @type {import('better-sqlite3').Statement}
   */
  insertBid: db.prepare(`INSERT INTO bids (chat_id, message_id, user_id, amount, ts) VALUES (?, ?, ?, ?, ?)`),

  /**
   * Updates or inserts a participant's information.
   * @type {import('better-sqlite3').Statement}
   */
  upsertParticipant: db.prepare(`
    INSERT INTO participants (chat_id, message_id, user_id, username, first_name, last_name)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(chat_id, message_id, user_id) DO UPDATE SET
      username=excluded.username, first_name=excluded.first_name, last_name=excluded.last_name
  `),

  /**
   * Retrieves bid history for an auction, including participant names.
   * @type {import('better-sqlite3').Statement}
   */
  selectBidsForInfo: db.prepare(`
    SELECT b.user_id, b.amount, b.ts, p.username, p.first_name, p.last_name
      FROM bids b
      LEFT JOIN participants p
        ON p.chat_id=b.chat_id AND p.message_id=b.message_id AND p.user_id=b.user_id
     WHERE b.chat_id=? AND b.message_id=?
     ORDER BY b.ts ASC
  `),

  /**
   * Retrieves all unique bidders for a specific auction.
   * @type {import('better-sqlite3').Statement}
   */
  getBidders: db.prepare(`SELECT DISTINCT user_id FROM bids WHERE chat_id=? AND message_id=?`),

  /**
   * Selects all currently active auctions.
   * @type {import('better-sqlite3').Statement}
   */
  selectActive: db.prepare(`SELECT chat_id, message_id, end_at FROM auctions WHERE status='active' ORDER BY message_id DESC`),

  /**
   * Active auctions for the public website list. Deliberately leaves out the
   * leader and creator: the page is open to anyone. Only whether an admin
   * posted the lot is exposed, for the page's filter. Takes the channel id:
   * the lot pages and photos only serve that channel's auctions.
   * @type {import('better-sqlite3').Statement}
   */
  selectActiveForWeb: db.prepare(`
    SELECT chat_id, message_id, title, min_bid, step, current_price, end_at,
           participants_count, is_continuous, photo_id, photo_ids, category,
           -- Posted from the admin panel (an admin's id) or typed straight into
           -- the channel (NULL); approved user submissions carry the user's id.
           -- A row with an otp_code is only a pending /admin login request, not
           -- an admin (same rule as isAdmin / getAllAdmins).
           (creator_id IS NULL OR creator_id IN (SELECT user_id FROM admins WHERE otp_code IS NULL)) AS by_admin
      FROM auctions
     WHERE status='active' AND chat_id=?
     ORDER BY end_at ASC, message_id DESC
  `),

  /**
   * Sold lots of one channel for the website's "finished" tab. Lots that closed
   * without a bid are left out: the tab is about winning prices. Same privacy
   * rule as above: no leader or creator. last_bid_at stands in for the end time
   * of lots an admin finished early, whose end_at is still the planned one.
   * @type {import('better-sqlite3').Statement}
   */
  selectSoldForWeb: db.prepare(`
    SELECT message_id, title, current_price, participants_count, end_at, photo_id, photo_ids, category,
           (SELECT MAX(ts) FROM bids b
             WHERE b.chat_id=auctions.chat_id AND b.message_id=auctions.message_id) AS last_bid_at,
           (creator_id IS NULL OR creator_id IN (SELECT user_id FROM admins WHERE otp_code IS NULL)) AS by_admin
      FROM auctions
     WHERE status='finished' AND leader_id IS NOT NULL AND chat_id=?
     ORDER BY message_id DESC
  `),

  /**
   * Photos of one channel auction (active or finished), for the website's
   * image proxy.
   * @type {import('better-sqlite3').Statement}
   */
  getWebPhotoId: db.prepare(`SELECT photo_id, photo_ids FROM auctions WHERE chat_id=? AND message_id=?`),

  /**
   * One channel auction with its post text, for the website's lot page. Same
   * privacy rule as the lists: no leader or creator, only whether it was won.
   * @type {import('better-sqlite3').Statement}
   */
  getWebAuction: db.prepare(`
    SELECT message_id, title, full_text, min_bid, step, current_price, end_at, status,
           participants_count, is_continuous, photo_id, photo_ids, category,
           leader_id IS NOT NULL AS has_winner,
           (SELECT MAX(ts) FROM bids b
             WHERE b.chat_id=auctions.chat_id AND b.message_id=auctions.message_id) AS last_bid_at,
           (creator_id IS NULL OR creator_id IN (SELECT user_id FROM admins WHERE otp_code IS NULL)) AS by_admin
      FROM auctions
     WHERE chat_id=? AND message_id=?
  `),

  /**
   * Inserts a new training example for AI.
   * @type {import('better-sqlite3').Statement}
   */
  insertAiTrainingData: db.prepare(`
    INSERT INTO ai_training_data (image_hash, final_text, locale)
    VALUES (?, ?, ?)
  `),

  /**
   * Retrieves the most recent training examples for a specific locale.
   * @type {import('better-sqlite3').Statement}
   */
  getRecentAiTrainingData: db.prepare(`
    SELECT final_text FROM ai_training_data
    WHERE locale=?
    ORDER BY created_at DESC
    LIMIT 5
  `),

  /**
   * Retrieves the post texts of the latest auctions published to the channel,
   * newest first, as style references for AI generation.
   * @type {import('better-sqlite3').Statement}
   */
  getRecentAuctionTexts: db.prepare(`
    SELECT full_text FROM auctions
    WHERE full_text IS NOT NULL
    ORDER BY message_id DESC
    LIMIT ?
  `),

  /**
   * Checks if a specific bid amount already exists for an auction.
   * @type {import('better-sqlite3').Statement}
   */
  checkBidExists: db.prepare(`SELECT 1 FROM bids WHERE chat_id=? AND message_id=? AND amount=? LIMIT 1`),

  /**
   * Retrieves active auctions that a specific user is participating in.
   * @type {import('better-sqlite3').Statement}
   */
  getParticipatingAuctions: db.prepare(`
    SELECT DISTINCT a.*
      FROM auctions a
      JOIN bids b ON a.chat_id=b.chat_id AND a.message_id=b.message_id
     WHERE b.user_id=? AND a.status='active'
     ORDER BY a.message_id DESC
  `),

  /**
   * Retrieves auctions won by a specific user.
   * @type {import('better-sqlite3').Statement}
   */
  getWonAuctions: db.prepare(`
    SELECT *
      FROM auctions
     WHERE status='finished' AND leader_id=?
     ORDER BY message_id DESC
     LIMIT 10
  `),

  /**
   * Retrieves active auctions that a specific user has notifications for.
   * @type {import('better-sqlite3').Statement}
   */
  getWatchlistAuctions: db.prepare(`
    SELECT DISTINCT a.*
      FROM auctions a
      JOIN notifications n ON a.chat_id=n.chat_id AND a.message_id=n.message_id
     WHERE n.user_id=? AND a.status='active'
     ORDER BY a.message_id DESC
  `),

  /**
   * Retrieves auctions created by a specific user.
   * @type {import('better-sqlite3').Statement}
   */
  getCreatedAuctions: db.prepare(`
    SELECT *
      FROM auctions
     WHERE creator_id=?
     ORDER BY CASE WHEN status='active' THEN 0 ELSE 1 END, message_id DESC
  `),

  /**
   * A seller's running lots for the /my "active" tab, the one ending soonest first.
   * @type {import('better-sqlite3').Statement}
   */
  getCreatedActiveAuctions: db.prepare(`
    SELECT * FROM auctions WHERE creator_id=? AND status='active' ORDER BY end_at ASC, message_id DESC
  `),

  /**
   * A seller's finished lots for the /my "finished" tab, newest first.
   * @type {import('better-sqlite3').Statement}
   */
  getCreatedFinishedAuctions: db.prepare(`
    SELECT * FROM auctions WHERE creator_id=? AND status='finished' ORDER BY message_id DESC
  `),

  /**
   * How many lots a seller has running and finished, for the /my tab labels.
   * @type {import('better-sqlite3').Statement}
   */
  countCreatedAuctionsByStatus: db.prepare(`
    SELECT COALESCE(SUM(status='active'), 0) AS active, COALESCE(SUM(status='finished'), 0) AS finished
      FROM auctions WHERE creator_id=?
  `),

  // Admin related

  /**
   * Retrieves admin information by user ID.
   * @type {import('better-sqlite3').Statement}
   */
  getAdmin: db.prepare(`SELECT * FROM admins WHERE user_id=?`),

  /**
   * Stores or updates an OTP code for an admin.
   * @type {import('better-sqlite3').Statement}
   */
  upsertAdminOtp: db.prepare(`
    INSERT INTO admins (user_id, username, first_name, last_name, otp_code, otp_expires_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      username=excluded.username, first_name=excluded.first_name, last_name=excluded.last_name, 
      otp_code=excluded.otp_code, otp_expires_at=excluded.otp_expires_at
  `),

  /**
   * Verifies an OTP code and clears it if valid.
   * @type {import('better-sqlite3').Statement}
   */
  verifyOtp: db.prepare(`
    UPDATE admins 
       SET otp_code=NULL, otp_expires_at=NULL 
     WHERE user_id=? AND otp_code=? AND otp_expires_at > ?
  `),

  /**
   * Grants admin rights to a user.
   * @type {import('better-sqlite3').Statement}
   */
  setAdmin: db.prepare(`
    INSERT INTO admins (user_id, username)
    VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET username=excluded.username
  `),

  /**
   * Retrieves all verified admins (pending-OTP admins are excluded).
   * @type {import('better-sqlite3').Statement}
   */
  getAllAdmins: db.prepare(`SELECT * FROM admins WHERE otp_code IS NULL`),

  /**
   * Deletes an admin record.
   * @type {import('better-sqlite3').Statement}
   */
  deleteAdmin: db.prepare(`DELETE FROM admins WHERE user_id=?`),

  /**
   * Retrieves OTP requests count for a user on a specific date.
   * @type {import('better-sqlite3').Statement}
   */
  getOtpRequestsCount: db.prepare(`SELECT count FROM admin_otp_requests WHERE user_id=? AND request_date=?`),

  /**
   * Increments the OTP requests count for a user on a specific date.
   * @type {import('better-sqlite3').Statement}
   */
  incrementOtpRequestsCount: db.prepare(`
    INSERT INTO admin_otp_requests (user_id, request_date, count)
    VALUES (?, ?, 1)
    ON CONFLICT(user_id, request_date) DO UPDATE SET count = count + 1
  `),

  /**
   * Retrieves all active auctions for the admin panel.
   * @type {import('better-sqlite3').Statement}
   */
  getAllActiveAuctions: db.prepare(`SELECT * FROM auctions WHERE status='active' ORDER BY message_id DESC`),

  /**
   * Retrieves active auctions with pagination.
   */
  getActiveAuctionsPaginated: db.prepare(`SELECT * FROM auctions WHERE status='active' ORDER BY message_id DESC LIMIT ? OFFSET ?`),

  /**
   * Counts all active auctions.
   */
  countActiveAuctions: db.prepare(`SELECT COUNT(*) as count FROM auctions WHERE status='active'`),
  countActiveAuctionsByUser: db.prepare(`SELECT COUNT(*) as count FROM auctions WHERE creator_id = ? AND status = 'active'`),

  /**
   * Retrieves recently finished auctions for the admin panel.
   * @type {import('better-sqlite3').Statement}
   */
  getRecentlyFinishedAuctions: db.prepare(`SELECT * FROM auctions WHERE status='finished' ORDER BY message_id DESC LIMIT 10`),

  /**
   * Retrieves finished auctions with pagination.
   */
  getFinishedAuctionsPaginated: db.prepare(`SELECT * FROM auctions WHERE status='finished' ORDER BY message_id DESC LIMIT ? OFFSET ?`),

  /**
   * Counts all finished auctions.
   */
  countFinishedAuctions: db.prepare(`SELECT COUNT(*) as count FROM auctions WHERE status='finished'`),

  /**
   * Restarts a finished auction.
   * @type {import('better-sqlite3').Statement}
   */
  restartAuction: db.prepare(`
    UPDATE auctions 
       SET status='active', end_at=?, current_price=min_bid, leader_id=NULL, leader_name=NULL, participants_count=0, close_notified=0
     WHERE chat_id=? AND message_id=?
  `),

  // Settings related

  /**
   * Retrieves a global setting by its key.
   * @type {import('better-sqlite3').Statement}
   */
  getSetting: db.prepare(`SELECT value FROM settings WHERE key=?`),

  /**
   * Sets or updates a global setting.
   * @type {import('better-sqlite3').Statement}
   */
  setSetting: db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`),

  // Binary assets (watermark PNG)

  /**
   * Retrieves a binary asset by its key.
   * @type {import('better-sqlite3').Statement}
   */
  getAsset: db.prepare(`SELECT data, mime FROM assets WHERE key=?`),

  /**
   * Stores or replaces a binary asset.
   * @type {import('better-sqlite3').Statement}
   */
  setAsset: db.prepare(`
    INSERT OR REPLACE INTO assets (key, data, mime, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
  `),

  /**
   * Deletes a binary asset by its key.
   * @type {import('better-sqlite3').Statement}
   */
  deleteAsset: db.prepare(`DELETE FROM assets WHERE key=?`),

  /**
   * Initializes default settings if they don't exist.
   */
  initDefaults: () => {
    const defaults = [
      { key: 'CONTINUOUS_MINUTES', value: '5' },
      { key: 'TZ', value: 'UTC' },
      { key: 'LOCALE', value: 'uk' },
      { key: 'CURRENCY', value: 'грн' },
      { key: 'CONTACT_NICKNAME', value: null }
    ];
    // Migrate legacy ADMIN_NICKNAME to CONTACT_NICKNAME
    const legacy = q.getSetting.get('ADMIN_NICKNAME');
    if (legacy) {
        q.setSetting.run('CONTACT_NICKNAME', legacy.value);
        db.prepare("DELETE FROM settings WHERE key='ADMIN_NICKNAME'").run();
    }
    for (const d of defaults) {
      const exists = q.getSetting.get(d.key);
      if (!exists) {
          q.setSetting.run(d.key, d.value);
      }
    }
  },

  /**
   * Retrieves the most recent bid for an auction.
   * @type {import('better-sqlite3').Statement}
   */
  getLastBid,

  /**
   * Deletes a bid by its internal rowid.
   * @type {import('better-sqlite3').Statement}
   */
  deleteBidByRowId,

  /**
   * Retrieves the new leader information after a bid is removed.
   * @type {import('better-sqlite3').Statement}
   */
  getNewLeader,

  /**
   * Counts the total number of unique participants for an auction.
   * @type {import('better-sqlite3').Statement}
   */
  countParticipants,

  /**
   * Resets an auction to its initial "no bids" state.
   * @type {import('better-sqlite3').Statement}
   */
  resetAuctionNoBids,

  /**
   * Retrieves all unique user IDs who have interacted with auctions.
   * @type {import('better-sqlite3').Statement}
   */
  getAllUsers: db.prepare(`SELECT DISTINCT user_id FROM participants`),

  /**
   * Counts unique users who have interacted with auctions.
   * @type {import('better-sqlite3').Statement}
   */
  countUsers: db.prepare(`SELECT COUNT(DISTINCT user_id) AS cnt FROM participants`),

  /**
   * Updates the stored post text of an auction (used after a continuous-mode extension).
   * @type {import('better-sqlite3').Statement}
   */
  updateAuctionFullText: db.prepare(`UPDATE auctions SET full_text=? WHERE chat_id=? AND message_id=?`),

  // Users
  getUserFromAnywhere: db.prepare(`
    SELECT COALESCE(
      (SELECT first_name || (CASE WHEN last_name IS NOT NULL THEN ' ' || last_name ELSE '' END) FROM admins WHERE user_id = ?),
      (SELECT first_name || (CASE WHEN last_name IS NOT NULL THEN ' ' || last_name ELSE '' END) FROM participants WHERE user_id = ? LIMIT 1),
      (SELECT '@' || username FROM admins WHERE user_id = ? AND username IS NOT NULL),
      (SELECT '@' || username FROM participants WHERE user_id = ? AND username IS NOT NULL LIMIT 1)
    ) as name
  `),

  /**
   * The latest @username we have seen for a user, from any table that records
   * it — newest bid or submission first, since handles can change.
   * @type {import('better-sqlite3').Statement}
   */
  getUsernameFromAnywhere: db.prepare(`
    SELECT COALESCE(
      (SELECT username FROM participants WHERE user_id = @id AND username IS NOT NULL ORDER BY rowid DESC LIMIT 1),
      (SELECT username FROM pending_auctions WHERE user_id = @id AND username IS NOT NULL ORDER BY id DESC LIMIT 1),
      (SELECT username FROM admins WHERE user_id = @id AND username IS NOT NULL)
    ) as username
  `),

  // Restart requests
  /**
   * Records a user's restart request, replacing an earlier one for the same auction.
   * @type {import('better-sqlite3').Statement}
   */
  upsertRestartRequest: db.prepare(`
    INSERT OR REPLACE INTO restart_requests (chat_id, message_id, user_id, user_name, min_bid, step, duration_days, hour)
    VALUES (@chat_id, @message_id, @user_id, @user_name, @min_bid, @step, @duration_days, @hour)
  `),
  /**
   * Open restart requests, oldest first. Joined to auctions so a request whose
   * auction was restarted or deleted some other way drops out of the queue.
   * @type {import('better-sqlite3').Statement}
   */
  getRestartRequests: db.prepare(`
    SELECT r.*, a.title FROM restart_requests r
      JOIN auctions a ON a.chat_id = r.chat_id AND a.message_id = r.message_id
     ORDER BY r.created_at ASC
  `),
  getRestartRequest: db.prepare(`
    SELECT r.*, a.title FROM restart_requests r
      JOIN auctions a ON a.chat_id = r.chat_id AND a.message_id = r.message_id
     WHERE r.chat_id = ? AND r.message_id = ?
  `),
  deleteRestartRequest: db.prepare(`DELETE FROM restart_requests WHERE chat_id=? AND message_id=?`),

  // Pending Auctions
  getPendingAuctions: db.prepare("SELECT * FROM pending_auctions WHERE status = 'pending' ORDER BY created_at DESC"),
  getPendingAuction: db.prepare("SELECT * FROM pending_auctions WHERE id = ?"),
  countApprovedAuctionsByUser: db.prepare("SELECT COUNT(*) as count FROM pending_auctions WHERE user_id = ? AND status = 'approved'"),
  countPendingAuctionsByUser: db.prepare("SELECT COUNT(*) as count FROM pending_auctions WHERE user_id = ? AND status = 'pending'"),
  insertPendingAuction: db.prepare(`
    INSERT INTO pending_auctions (user_id, username, first_name, last_name, title, full_text, photo_ids, min_bid, step, end_at, is_continuous, continuous_minutes, category, duration_days, end_hour)
    VALUES (:user_id, :username, :first_name, :last_name, :title, :full_text, :photo_ids, :min_bid, :step, :end_at, :is_continuous, :continuous_minutes, :category, :duration_days, :end_hour)
  `),
  updatePendingAuctionStatus: db.prepare("UPDATE pending_auctions SET status = ? WHERE id = ?"),
  getUserPendingAuctions: db.prepare("SELECT * FROM pending_auctions WHERE user_id = ? AND status = 'pending' ORDER BY created_at ASC, id ASC"),
  /**
   * Withdraws a submission by its author. Conditional on 'pending' so a request
   * an admin already approved or rejected can't be flipped back — changes === 0
   * tells the caller it was too late.
   */
  cancelPendingAuction: db.prepare("UPDATE pending_auctions SET status = 'cancelled' WHERE id = ? AND user_id = ? AND status = 'pending'"),
  deletePendingAuction: db.prepare("DELETE FROM pending_auctions WHERE id = ?"),

  // Notifications
  getNotification: db.prepare(`SELECT hours FROM notifications WHERE chat_id = ? AND message_id = ? AND user_id = ?`),
  setNotification: db.prepare(`INSERT OR REPLACE INTO notifications (chat_id, message_id, user_id, hours) VALUES (?, ?, ?, ?)`),
  deleteNotification: db.prepare(`DELETE FROM notifications WHERE chat_id = ? AND message_id = ? AND user_id = ?`),
  getAuctionNotifications: db.prepare(`SELECT user_id, hours FROM notifications WHERE chat_id = ? AND message_id = ?`),
  getAllActiveNotifications: db.prepare(`
    SELECT n.chat_id, n.message_id, n.user_id, n.hours, a.end_at, a.title
    FROM notifications n
    JOIN auctions a ON n.chat_id = a.chat_id AND n.message_id = a.message_id
    WHERE a.status = 'active'
  `),

  // Profile visibility probe cache (see services/visibility.js)
  getUserVisibility: db.prepare(`SELECT visible, checked_at FROM user_visibility WHERE user_id = ?`),
  setUserVisibility: db.prepare(`
    INSERT INTO user_visibility (user_id, visible, checked_at) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET visible = excluded.visible, checked_at = excluded.checked_at
  `),

  // Bans
  getBan: db.prepare(`SELECT * FROM banned_users WHERE user_id = ?`),
  /**
   * Bans a user. A user who is already banned keeps the original record, so
   * `changes === 0` means nothing changed.
   * @type {import('better-sqlite3').Statement}
   */
  insertBan: db.prepare(`
    INSERT OR IGNORE INTO banned_users (user_id, user_name, reason, banned_by)
    VALUES (?, ?, ?, ?)
  `),
  deleteBan: db.prepare(`DELETE FROM banned_users WHERE user_id = ?`),
  getBansPaginated: db.prepare(`SELECT * FROM banned_users ORDER BY created_at DESC, user_id DESC LIMIT ? OFFSET ?`),
  countBans: db.prepare(`SELECT COUNT(*) as count FROM banned_users`),

  // Ban requests
  insertBanRequest: db.prepare(`
    INSERT INTO ban_requests (requester_id, requester_name, target_id, target_role, chat_id, message_id, title, explanation)
    VALUES (@requester_id, @requester_name, @target_id, @target_role, @chat_id, @message_id, @title, @explanation)
  `),
  getBanRequest: db.prepare(`SELECT * FROM ban_requests WHERE id = ?`),
  getPendingBanRequests: db.prepare(`SELECT * FROM ban_requests WHERE status = 'pending' ORDER BY created_at ASC, id ASC`),
  countPendingBanRequests: db.prepare(`SELECT COUNT(*) as count FROM ban_requests WHERE status = 'pending'`),
  /**
   * An open request from this user about this auction, so the same complaint
   * can't be queued twice.
   * @type {import('better-sqlite3').Statement}
   */
  getPendingBanRequestFor: db.prepare(`
    SELECT id FROM ban_requests
     WHERE requester_id = ? AND chat_id = ? AND message_id = ? AND status = 'pending'
  `),
  /**
   * Settles a request. Only a pending one can be settled, so two admins acting
   * at once can't both confirm or decline it: `changes === 0` means another
   * admin got there first. Params: status, handled_by, decline_reason (null
   * unless declined with a reason), id.
   * @type {import('better-sqlite3').Statement}
   */
  settleBanRequest: db.prepare(`
    UPDATE ban_requests
       SET status = ?, handled_by = ?, decline_reason = ?, handled_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status = 'pending'
  `),

  // Support messages
  insertSupportMessage: db.prepare(`
    INSERT INTO support_messages (user_id, user_name, message, photo_ids)
    VALUES (?, ?, ?, ?)
  `),
  getSupportMessage: db.prepare(`SELECT * FROM support_messages WHERE id = ?`),

  /**
   * Retrieves support messages for the history panel, newest first. created_at
   * only has second granularity, so id breaks ties — without it two messages
   * from the same second could swap places between pages and one of them would
   * show up twice while the other never appeared.
   * @type {import('better-sqlite3').Statement}
   */
  getSupportMessagesPaginated: db.prepare(`SELECT * FROM support_messages ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`),

  /**
   * Counts all support messages, for the page count.
   * @type {import('better-sqlite3').Statement}
   */
  countSupportMessages: db.prepare(`SELECT COUNT(*) as count FROM support_messages`),
  // Only closes a message that is still open, so two admins replying at the
  // same time can't both deliver a reply. `changes === 0` means another admin
  // already answered it.
  updateSupportReply: db.prepare(`
    UPDATE support_messages
    SET admin_reply = ?, reply_photo_ids = ?, status = 'closed', replied_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status = 'open'
  `),

  // Seller stats (/my)
  /**
   * Bid and watcher counts of one auction, for the seller's /my card.
   * @type {import('better-sqlite3').Statement}
   */
  getAuctionStats: db.prepare(`
    SELECT (SELECT COUNT(*) FROM bids WHERE chat_id = @chat_id AND message_id = @message_id) AS bids,
           (SELECT COUNT(*) FROM notifications WHERE chat_id = @chat_id AND message_id = @message_id) AS watchers
  `),
  /**
   * Totals over everything a user has posted, for the /my summary.
   * @type {import('better-sqlite3').Statement}
   */
  getSellerSummary: db.prepare(`
    SELECT COUNT(*) AS total,
           COALESCE(SUM(status = 'active'), 0) AS active,
           COALESCE(SUM(status = 'finished' AND leader_id IS NOT NULL), 0) AS sold,
           COALESCE(SUM(status = 'finished' AND leader_id IS NULL), 0) AS unsold,
           COALESCE(SUM(CASE WHEN status = 'finished' AND leader_id IS NOT NULL THEN current_price END), 0) AS revenue,
           COALESCE(SUM(CASE WHEN status = 'finished' AND leader_id IS NOT NULL THEN min_bid END), 0) AS start_total,
           (SELECT COUNT(*) FROM bids b JOIN auctions a2
               ON a2.chat_id = b.chat_id AND a2.message_id = b.message_id
             WHERE a2.creator_id = @id) AS bids
      FROM auctions
     WHERE creator_id = @id
  `),

  // Notification preferences (see services/prefs.js)
  getUserPrefs: db.prepare(`SELECT * FROM user_prefs WHERE user_id = ?`),
  ensureUserPrefs: db.prepare(`INSERT OR IGNORE INTO user_prefs (user_id) VALUES (?)`),
  /**
   * Flips one on/off preference. The column name is whitelisted by the caller
   * (PREF_KINDS in services/prefs.js), never taken from callback data as is.
   */
  togglePref: Object.fromEntries(PREF_COLUMNS.map(col => [
    col, db.prepare(`UPDATE user_prefs SET ${col} = 1 - COALESCE(${col}, 1) WHERE user_id = ?`)
  ])),
  setQuietHours: db.prepare(`UPDATE user_prefs SET quiet_start = ?, quiet_end = ? WHERE user_id = ?`),

  // Messages held by quiet hours before they went silent instead
  getDeferredUsers: db.prepare(`SELECT DISTINCT user_id FROM deferred_messages`),
  getDeferredForUser: db.prepare(`SELECT * FROM deferred_messages WHERE user_id = ? ORDER BY id ASC`),
  deleteDeferred: db.prepare(`DELETE FROM deferred_messages WHERE id = ?`),

  // New-lot alerts
  getAlertCategories: db.prepare(`SELECT category FROM alert_categories WHERE user_id = ?`),
  addAlertCategory: db.prepare(`INSERT OR IGNORE INTO alert_categories (user_id, category) VALUES (?, ?)`),
  removeAlertCategory: db.prepare(`DELETE FROM alert_categories WHERE user_id = ? AND category = ?`),
  getCategorySubscribers: db.prepare(`SELECT user_id FROM alert_categories WHERE category = ?`),
  getAlertKeywords: db.prepare(`SELECT keyword FROM alert_keywords WHERE user_id = ? ORDER BY keyword`),
  addAlertKeyword: db.prepare(`INSERT OR IGNORE INTO alert_keywords (user_id, keyword) VALUES (?, ?)`),
  removeAlertKeyword: db.prepare(`DELETE FROM alert_keywords WHERE user_id = ? AND keyword = ?`),
  countAlertKeywords: db.prepare(`SELECT COUNT(*) AS count FROM alert_keywords WHERE user_id = ?`),

  // Past lots the posting wizards suggest a category and starting bid from
  getSuggestionHistory: db.prepare(`
    SELECT title, category, min_bid, status, leader_id IS NOT NULL AS sold
    FROM auctions
    WHERE title IS NOT NULL AND title <> ''
  `),
  getAllAlertKeywords: db.prepare(`SELECT user_id, keyword FROM alert_keywords`),

  // Ratings
  getRating: db.prepare(`SELECT * FROM ratings WHERE chat_id = ? AND message_id = ? AND rater_id = ? AND ratee_id = ?`),
  /**
   * Saves a rating. A rating is final: an earlier one of the same user for the same lot is kept
   * and nothing is written (check `.changes`).
   */
  insertRating: db.prepare(`
    INSERT INTO ratings (chat_id, message_id, rater_id, ratee_id, score)
    VALUES (@chat_id, @message_id, @rater_id, @ratee_id, @score)
    ON CONFLICT(chat_id, message_id, rater_id, ratee_id) DO NOTHING
  `),
  setRatingComment: db.prepare(`UPDATE ratings SET comment = ? WHERE chat_id = ? AND message_id = ? AND rater_id = ? AND ratee_id = ?`),
  getRatingSummary: db.prepare(`
    SELECT COALESCE(SUM(score > 0), 0) AS up, COALESCE(SUM(score < 0), 0) AS down
      FROM ratings WHERE ratee_id = ?
  `),
  getRecentRatingComments: db.prepare(`
    SELECT score, comment, created_at FROM ratings
     WHERE ratee_id = ? AND comment IS NOT NULL
     ORDER BY created_at DESC LIMIT ?
  `),
  /** Ratings a user received that carry a comment, newest first, with the lot they were given for. */
  getReceivedRatingComments: db.prepare(`
    SELECT r.chat_id, r.message_id, r.rater_id, r.score, r.comment, r.created_at, a.title, a.creator_id
      FROM ratings r
      LEFT JOIN auctions a ON a.chat_id = r.chat_id AND a.message_id = r.message_id
     WHERE r.ratee_id = ? AND r.comment IS NOT NULL
     ORDER BY r.created_at DESC LIMIT ?
  `),

  // Second-chance offers
  /**
   * Every bidder's best bid on a lot, highest first — the runner-up search
   * walks this list.
   * @type {import('better-sqlite3').Statement}
   */
  getBestBidsByUser: db.prepare(`
    SELECT b.user_id, MAX(b.amount) AS amount, p.username, p.first_name, p.last_name
      FROM bids b
      LEFT JOIN participants p
        ON p.chat_id = b.chat_id AND p.message_id = b.message_id AND p.user_id = b.user_id
     WHERE b.chat_id = ? AND b.message_id = ?
     GROUP BY b.user_id
     ORDER BY amount DESC
  `),
  /**
   * Everyone a lot was already offered to, and every winner it was taken from,
   * so a runner-up search never comes back to either.
   * @type {import('better-sqlite3').Statement}
   */
  getOfferParties: db.prepare(`
    SELECT offered_to AS user_id FROM second_chance_offers WHERE chat_id = @chat_id AND message_id = @message_id
    UNION
    SELECT previous_winner_id FROM second_chance_offers WHERE chat_id = @chat_id AND message_id = @message_id
  `),
  getPendingOfferFor: db.prepare(`
    SELECT * FROM second_chance_offers
     WHERE chat_id = ? AND message_id = ? AND status = 'pending'
     ORDER BY id DESC LIMIT 1
  `),
  getOffer: db.prepare(`SELECT * FROM second_chance_offers WHERE id = ?`),
  getAllPendingOffers: db.prepare(`SELECT * FROM second_chance_offers WHERE status = 'pending'`),
  /**
   * Whether a lot changed winner through an accepted offer. The bids table
   * knows nothing of that, so undoing a bid on such a lot is refused.
   * @type {import('better-sqlite3').Statement}
   */
  hasAcceptedOffer: db.prepare(`SELECT 1 FROM second_chance_offers WHERE chat_id = ? AND message_id = ? AND status = 'accepted' LIMIT 1`),
  /**
   * Whether anyone but the given users bid on a lot — the cheap check behind
   * showing the second-chance button; the full runner-up search runs on tap.
   * @type {import('better-sqlite3').Statement}
   */
  hasOtherBidder: db.prepare(`
    SELECT 1 FROM bids
     WHERE chat_id = @chat_id AND message_id = @message_id
       AND user_id NOT IN (@leader_id, COALESCE(@creator_id, -1))
     LIMIT 1
  `),
  insertOffer: db.prepare(`
    INSERT INTO second_chance_offers (chat_id, message_id, previous_winner_id, offered_to, amount, offered_by)
    VALUES (@chat_id, @message_id, @previous_winner_id, @offered_to, @amount, @offered_by)
  `),
  /**
   * Settles a pending offer. `changes === 0` means it was already settled (a
   * double tap, or the offer expired in the meantime).
   */
  settleOffer: db.prepare(`
    UPDATE second_chance_offers SET status = ?, handled_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status = 'pending'
  `),
  /**
   * Hands a finished lot to a new winner. Only applies while the lot still has
   * the winner the offer was made against, so a lot that changed hands since
   * (another offer, an undone bid) is left alone.
   */
  transferWinner: db.prepare(`
    UPDATE auctions SET leader_id = @leader_id, leader_name = @leader_name, current_price = @price
     WHERE chat_id = @chat_id AND message_id = @message_id
       AND status = 'finished' AND leader_id = @previous_winner_id
  `)
};

/**
 * Removes the last bid from an auction atomically and updates its state.
 * Returns { success: true, ... } or { success: false, reason: '...' }
 */
export const undoLastBidTransaction = db.transaction((chat_id, message_id) => {
    const auction = q.getAuction.get(chat_id, message_id);
    if (!auction) return { success: false, reason: 'not_found' };

    const lastBid = q.getLastBid.get(chat_id, message_id);
    if (!lastBid) return { success: false, reason: 'no_bids' };

    // A second-chance handover made someone the winner who may not hold the top
    // bid; recomputing the leader from the bids would quietly undo it.
    if (auction.status === 'finished' && q.hasAcceptedOffer.get(chat_id, message_id)) {
        return { success: false, reason: 'second_chance' };
    }

    // 1. Delete the last bid
    q.deleteBidByRowId.run(lastBid.rid);

    // 2. Get the new last bid
    const newLeader = q.getNewLeader.get(chat_id, message_id);
    const partCount = q.countParticipants.get(chat_id, message_id);
    const finalParticipants = partCount?.cnt ?? 0;

    if (newLeader) {
        const leaderName = newLeader.first_name + (newLeader.last_name ? ` ${newLeader.last_name}` : '');
        q.updateState.run(
            newLeader.amount,
            newLeader.user_id,
            leaderName,
            finalParticipants,
            auction.end_at,
            chat_id, message_id
        );
        return {
            success: true,
            removedBidUserId: lastBid.user_id,
            newLeaderId: newLeader.user_id,
            newLeaderName: leaderName,
            newPrice: newLeader.amount,
            participantsCount: finalParticipants,
            auctionTitle: auction.title
        };
    } else {
        // No bids left
        q.resetAuctionNoBids.run(chat_id, message_id);
        return {
            success: true,
            removedBidUserId: lastBid.user_id,
            newLeaderId: null,
            newLeaderName: null,
            newPrice: auction.min_bid,
            participantsCount: 0,
            auctionTitle: auction.title
        };
    }
});

/**
 * Places a bid atomically.
 * Checks if the auction is still active and if the price is still the expected one.
 * Returns { success: true, ... } or { success: false, reason: '...' }
 */
export const placeBidTransaction = db.transaction((chat_id, message_id, user, price) => {
    // 1. Get current auction state with a lock (SQLite's WAL mode and transactions handle this)
    const auction = q.getAuction.get(chat_id, message_id);
    if (!auction) return { success: false, reason: 'not_found' };

    // 2. Check if active
    const now = new Date();
    const end = new Date(auction.end_at);
    if (now >= end || auction.status !== 'active') {
        return { success: false, reason: 'finished' };
    }

    // 3. Check if price is still correct
    const expectedPrice = auction.leader_id ? auction.current_price + auction.step : auction.current_price;
    
    // Check if bid with this amount already exists from ANY user
    const bidExists = q.checkBidExists.get(chat_id, message_id, price);
    if (bidExists) {
        return { success: false, reason: 'bid_exists', expectedPrice };
    }

    if (price < expectedPrice) {
        return { success: false, reason: 'price_changed', expectedPrice };
    }

    // 4. Handle continuous auction extension
    let newEndAt = auction.end_at;
    let timeExtended = false;

    if (auction.is_continuous) {
        const remainingMs = end.getTime() - now.getTime();
        const extensionMs = auction.continuous_minutes * 60 * 1000;
        
        if (remainingMs <= extensionMs) {
            // Extend from the bid time (now), not the current end. This guarantees a
            // fresh full window after every last-minute bid, matching the documented
            // behavior ("every bid within the last N minutes extends it by N minutes").
            // Since remainingMs <= extensionMs, (now + extensionMs) is always >= end,
            // so the end time can never be shortened.
            const extendedDate = new Date(now.getTime() + extensionMs);
            newEndAt = extendedDate.toISOString();
            timeExtended = true;
        }
    }

    // 5. Upsert participant
    q.upsertParticipant.run(
        chat_id, message_id, user.id,
        user.username || null, user.first_name || null, user.last_name || null
    );

    // 6. Insert bid
    q.insertBid.run(chat_id, message_id, user.id, price, now.toISOString());

    // 7. Update auction state
    const partCount = q.countParticipants.get(chat_id, message_id);
    const finalParticipants = partCount?.cnt ?? 0;
    const leaderName = user.first_name + (user.last_name ? ` ${user.last_name}` : '');

    q.updateState.run(
        price,
        user.id,
        leaderName,
        finalParticipants,
        newEndAt,
        chat_id, message_id
    );

    return { 
        success: true, 
        previousLeaderId: auction.leader_id,
        auctionTitle: auction.title,
        auctionStep: auction.step,
        participantsCount: finalParticipants,
        timeExtended,
        newEndAt
    };
});
