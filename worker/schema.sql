-- today.robski.uk schema

-- The day itself. Owned by this app.
-- start_min NULL = a floating block: an intention for today with no fixed time.
-- Not every commitment wants a clock against it; a siesta happens when lunch
-- and energy say so, and pinning it at 14:00 just manufactures guilt.
CREATE TABLE IF NOT EXISTS slots (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  day        TEXT NOT NULL,     -- YYYY-MM-DD, local (Europe/Lisbon)
  lane       TEXT NOT NULL,
  tana_id    TEXT,              -- legacy one-task link (holds a task block id), NULL for a bare practice block
  title      TEXT NOT NULL,
  start_min  INTEGER,           -- minutes from local midnight, NULL = floating
  duration   INTEGER NOT NULL,  -- minutes
  done       INTEGER DEFAULT 0,
  note       TEXT,
  url        TEXT,              -- carried over when the slot came from an activity
  event_id   TEXT,              -- Google Calendar event this block was adopted from
  alerted_min INTEGER,          -- the start_min a 5-min SMS was sent for; NULL = none
  notify     INTEGER DEFAULT 0, -- opt-in: text me 5 min before this block starts (chosen per item in the Today planner)
  activity_id INTEGER,          -- the practice (activities.id) this block came from; NULL for a task/ad-hoc block
  created_at TEXT NOT NULL
);
-- One block per calendar event, so clicking a sat Zazen twice can't count it
-- twice. Partial index: ordinary blocks all have NULL here.
CREATE UNIQUE INDEX IF NOT EXISTS idx_slots_event
  ON slots(day, event_id) WHERE event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_slots_day ON slots(day, start_min);

-- Tasks dropped into a block. A block is a container of time; any number of
-- tasks can live in it. tana_id is a legacy column name: it now holds the task
-- block's id. slots.tana_id is the legacy one-task link, kept so old rows read.
CREATE TABLE IF NOT EXISTS slot_tasks (
  slot_id  INTEGER NOT NULL,
  tana_id  TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  -- How long this task is meant to take *in this block*, minutes. Its own
  -- length, not the block's: a 10-min task in a 90-min block stays 10.
  -- NULL = fall back to the task's own duration, then a default. Editing it
  -- never touches slots.duration.
  duration INTEGER,
  PRIMARY KEY (slot_id, tana_id)
);
CREATE INDEX IF NOT EXISTS idx_slot_tasks ON slot_tasks(slot_id, position);

-- Old one-task slots become one-row containers, so there's a single code path.
INSERT OR IGNORE INTO slot_tasks (slot_id, tana_id, position)
  SELECT id, tana_id, 0 FROM slots WHERE tana_id IS NOT NULL;

-- One is chosen per day, deterministically from the date, so it stays with you
-- all day rather than reshuffling on every reload.
CREATE TABLE IF NOT EXISTS quotes (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  text   TEXT NOT NULL UNIQUE,
  author TEXT
);

-- A wide pool of living-well wisdom: mostly warm, accessible lines (Stoic, poetic,
INSERT OR IGNORE INTO quotes (text, author) VALUES
  ('To study the Way is to study the self. To study the self is to forget the self.', 'Dōgen Zenji'),
  ('If you cannot find the truth right where you are, where else do you expect to find it?', 'Dōgen Zenji'),
  ('A flower falls, even though we love it; and a weed grows, even though we do not love it.', 'Dōgen Zenji'),
  ('Before enlightenment, chop wood, carry water. After enlightenment, chop wood, carry water.', 'Zen proverb'),
  ('Sitting quietly, doing nothing, spring comes, and the grass grows by itself.', 'Zenrin Kushū'),
  ('When you eat, eat. When you walk, walk.', 'Zen teaching'),
  ('Do not seek the truth; only cease to cherish opinions.', 'Sengcan'),
  ('In the beginner''s mind there are many possibilities, but in the expert''s there are few.', 'Shunryu Suzuki'),
  ('Each moment is absolute, alive, and significant.', 'Shunryu Suzuki'),
  ('The most important thing is to find out what is the most important thing.', 'Shunryu Suzuki'),
  ('Without accepting the fact that everything changes, we cannot find perfect composure.', 'Shunryu Suzuki'),
  ('Each of you is perfect the way you are — and you can use a little improvement.', 'Shunryu Suzuki'),
  ('Seek not to follow in the footsteps of the wise. Seek what they sought.', 'Matsuo Bashō'),
  ('The obstacle is the path.', 'Zen proverb'),
  ('To be a lamp unto yourself is to light the way for others.', 'Sōtō teaching'),
  ('Just this. Just this moment, nothing more.', 'Zen teaching'),
  ('Do not be too hard, lest you break. Do not be too soft, lest you be squeezed.', 'Zen proverb'),
  ('When walking, just walk. Above all, do not wobble.', 'Yunmen'),
  -- Broadened beyond Sōtō Zen for a wider audience: inspiring, hopeful lines from
  -- across the world's contemplative traditions - Sufi, Buddhist, Taoist,
  -- Christian, Vedantic (2026-09-30).
  ('Yesterday I was clever, so I wanted to change the world. Today I am wise, so I am changing myself.', 'Rumi'),
  ('You are not a drop in the ocean. You are the entire ocean in a drop.', 'Rumi'),
  ('Let yourself be silently drawn by the strange pull of what you love.', 'Rumi'),
  ('Grief can be the garden of compassion.', 'Rumi'),
  ('Thousands of candles can be lit from a single candle, and its life will not be shortened. Happiness never decreases by being shared.', 'The Buddha'),
  ('Peace comes from within. Do not seek it without.', 'The Buddha'),
  ('Drop by drop is the water pot filled.', 'The Buddha'),
  ('Walk as if you are kissing the Earth with your feet.', 'Thich Nhat Hanh'),
  ('The present moment is filled with joy and happiness. If you are attentive, you will see it.', 'Thich Nhat Hanh'),
  ('Nature does not hurry, yet everything is accomplished.', 'Lao Tzu'),
  ('When I let go of what I am, I become what I might be.', 'Lao Tzu'),
  ('The journey of a thousand miles begins with a single step.', 'Lao Tzu'),
  ('Flow with whatever may happen, and let your mind be free.', 'Zhuangzi'),
  ('Let nothing disturb you, let nothing frighten you. All is passing; patience obtains all.', 'Teresa of Ávila'),
  ('Start by doing what is necessary, then what is possible, and suddenly you are doing the impossible.', 'Francis of Assisi'),
  ('For it is in giving that we receive.', 'Francis of Assisi'),
  ('If the only prayer you ever say in your whole life is thank you, it will be enough.', 'Meister Eckhart'),
  ('Arise, awake, and stop not till the goal is reached.', 'Swami Vivekananda'),
  ('Happiness is your true nature. Seek it within.', 'Ramana Maharshi'),
  ('The river that flows in you also flows in me.', 'Kabir'),
  ('Faith is the bird that feels the light and sings when the dawn is still dark.', 'Rabindranath Tagore'),
  ('The butterfly counts not months but moments, and has time enough.', 'Rabindranath Tagore'),
  ('It does not matter how slowly you go, as long as you do not stop.', 'Confucius'),
  ('Don''t ask what the world needs. Ask what makes you come alive, and go do it.', 'Howard Thurman'),
  ('We must let go of the life we planned, to have the life that is waiting for us.', 'Joseph Campbell'),
  ('Life shrinks or expands in proportion to one''s courage.', 'Anaïs Nin'),
  ('Enjoy the little things, for one day you may look back and realise they were the big things.', 'Kurt Vonnegut'),
  ('Who looks outside, dreams; who looks inside, awakes.', 'Carl Jung'),
  ('Happiness is not ready-made. It comes from your own actions.', 'Dalai Lama'),
  ('People will never forget how you made them feel.', 'Maya Angelou'),
  ('Even after all this time, the sun never says to the earth, "You owe me."', 'Hafiz');

-- Email sign-in codes. One outstanding code per address; deleted on use.
-- attempts caps brute force, sent_at throttles resends.
CREATE TABLE IF NOT EXISTS otp_codes (
  email      TEXT PRIMARY KEY,
  code       TEXT NOT NULL,
  expires_at INTEGER NOT NULL,   -- unix seconds
  attempts   INTEGER DEFAULT 0,
  sent_at    INTEGER NOT NULL
);

-- Repeatable things with a URL and a usual length, attached to a lane.
-- Not tasks: a task is done once and disappears, an activity is done again
-- tomorrow. Yoga, chi kung, a sit. Owned here.
CREATE TABLE IF NOT EXISTS activities (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  lane     TEXT NOT NULL,
  title    TEXT NOT NULL,
  url      TEXT,
  duration INTEGER NOT NULL DEFAULT 30,   -- minutes
  position INTEGER NOT NULL DEFAULT 0,
  -- Today redesign (2026-09): a practice hangs off a Life Area, can carry a note
  -- (+ a follow-along video), repeats on chosen weekdays at a time, and is flagged
  -- timed (goes on the day canvas) and/or tracked (feeds a habit streak).
  area     TEXT,                              -- a kind='area' block id (nullable)
  note     TEXT,                              -- rich HTML, like a Lifebook note
  video    TEXT,                              -- a follow-along video URL (nullable)
  timed    INTEGER NOT NULL DEFAULT 1,        -- 1 = takes time, shows on the day
  tracked  INTEGER NOT NULL DEFAULT 1,        -- 1 = feeds a habit streak
  days     TEXT,                              -- repeat weekdays, CSV of getDay() 0=Sun..6=Sat; NULL = not scheduled
  time_min INTEGER,                           -- default schedule time, mins from midnight; NULL = none
  cadence  TEXT,                              -- tracking target: "<n>d" every n days, "<n>w" n times/week; NULL = just log it
  -- optional P1-P4 on a rhythm, so the planner filters it like tasks; NULL = none
  priority TEXT,
  -- a habit you're BREAKING (e.g. smoking): the streak counts clean days and a
  -- tick marks a slip. avoid_since is the day the clean count starts from.
  avoid INTEGER NOT NULL DEFAULT 0,
  avoid_since TEXT,
  -- connected extras (JSON): { notes:[{id,title}], links:[{url,title}], contacts:[id] }
  meta TEXT
);
CREATE INDEX IF NOT EXISTS idx_activities_lane ON activities(lane, position);

INSERT OR IGNORE INTO activities (id, lane, title, url, duration, position) VALUES
  (1, 'body', 'Yoga Download',      'https://www.yogadownload.com/', 50, 0),
  (2, 'body', 'Apple Health+',      NULL, 50, 1),
  -- Ba Duan Jin. Eight, not seven.
  (3, 'body', '8 Pieces of Brocade', NULL, 30, 2),
  (8, 'body', 'Body Strength App', NULL, 20, 3),
  (9, 'body', 'Holmes Place',      NULL, 90, 4),
  (4, 'music', 'Forró',       NULL, 60, 0),
  (5, 'music', 'Percussion',  NULL, 30, 1),
  (6, 'music', 'Singing',     NULL, 30, 2),
  (7, 'music', 'Songwriting', NULL, 60, 3);

-- Per-lane daily minute targets, and misc settings. Editable in the UI.
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Email aliases: extra addresses that sign in to the same account. The primary
-- address lives on users.email; every other address a person uses maps here.
CREATE TABLE IF NOT EXISTS user_emails (
  email    TEXT PRIMARY KEY,
  user_id  INTEGER NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0   -- 1 once the owner confirmed the address by code
);

-- Cross-account sharing: one row grants one friend access to one block (note or
-- task). can_edit = 1 is collaborative (the default), 0 is view-only. Access is
-- re-derived from this table on every read/write; a deleted row revokes at once.
CREATE TABLE IF NOT EXISTS shares (
  block_id   TEXT NOT NULL,
  owner_id   INTEGER NOT NULL,
  friend_id  INTEGER NOT NULL,
  can_edit   INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  PRIMARY KEY (block_id, friend_id)
);
CREATE INDEX IF NOT EXISTS idx_shares_friend ON shares(friend_id);

-- Sharing ONE contact (minus the private info) with a friend. Unlike `shares`
-- (which grants whole-block read access), a contact share carries a WHITELIST of
-- which prop keys the recipient may see (`fields`); the server redacts to it on
-- every read, so the recipient never receives body ("Notes to self") or any key
-- off the list. Name is always included. Revoked by deleting the row. (Robin,
-- 2026-11-15: "share a contact, minus the private info; I say how much I share.")
CREATE TABLE IF NOT EXISTS contact_shares (
  contact_id TEXT NOT NULL,
  owner_id   INTEGER NOT NULL,
  friend_id  INTEGER NOT NULL,
  fields     TEXT NOT NULL,     -- JSON array of whitelisted prop keys
  created_at TEXT NOT NULL,
  PRIMARY KEY (contact_id, friend_id)
);
CREATE INDEX IF NOT EXISTS idx_contact_shares_friend ON contact_shares(friend_id);

-- Assigning a task to a friend. One row per (task, assignee); status is
-- 'pending' until they accept, then 'accepted' (at which point a shares row
-- grants them edit access to the one task block, so status syncs both ways).
CREATE TABLE IF NOT EXISTS assignments (
  task_id    TEXT NOT NULL,
  from_id    INTEGER NOT NULL,
  to_id      INTEGER NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, to_id)
);
CREATE INDEX IF NOT EXISTS idx_assignments_to ON assignments(to_id);

-- Meeting notes: one shared note per pair of friends, taken together (e.g. during
-- a call). Keyed by the sorted pair so either side reaches the same note.
CREATE TABLE IF NOT EXISTS meetings (
  lo         INTEGER NOT NULL,
  hi         INTEGER NOT NULL,
  note_id    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (lo, hi)
);

-- Webinars: a scheduled group call anyone can join by link (no account). The
-- public page at /w/<id> embeds a Jitsi room by default, or an external stream
-- (e.g. YouTube) when the host supplies one.
CREATE TABLE IF NOT EXISTS webinars (
  id          TEXT PRIMARY KEY,      -- short public slug
  host_id     INTEGER NOT NULL,
  title       TEXT NOT NULL,
  description TEXT,
  starts_at   TEXT,                  -- ISO datetime, optional
  stream_url  TEXT,                  -- external stream; NULL = use the Jitsi room
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webinars_host ON webinars(host_id);

-- Pending alias confirmations: a 6-digit code emailed to a newly added address.
-- Separate from otp_codes (sign-in) so an unverified alias can't be used to log
-- in, and the code is bound to the account that requested it.
CREATE TABLE IF NOT EXISTS alias_codes (
  email      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  code       TEXT NOT NULL,
  expires_at INTEGER NOT NULL,   -- unix seconds
  attempts   INTEGER DEFAULT 0,
  sent_at    INTEGER NOT NULL
);

-- Zazen is an hour, and is the only target Robin has actually specified.
-- The rest are starting guesses, all editable.
INSERT OR IGNORE INTO settings (key, value) VALUES
  ('target_zazen',      '60'),
  ('target_body',       '50'),   -- one Body activity, which is 50 minutes
  ('target_music',      '60'),   -- Music & Dance, one hour a day
  ('target_art',        '30'),
  ('target_portuguese', '30'),
  ('target_work',       '180'),
  ('target_mylife',     '30'),
  ('target_rest',       '60'),
  ('day_start',    '360'),   -- 06:00
  ('day_end',      '1380');  -- 23:00

-- ── Lifebook: the block core ───────────────────────────────────────
-- The one model the whole Life app sits on. A task, a note, a table, a table
-- row - all the same thing: a block. This is what lets a note hold a task and
-- a task link to a table row without three separate silos.
--
-- Blocks are OWNED here: this is the source of truth, and tasks now live as
-- blocks (kind='task'). Nothing syncs it from anywhere.
CREATE TABLE IF NOT EXISTS blocks (
  id         TEXT PRIMARY KEY,        -- app-generated, crypto.randomUUID()
  kind       TEXT NOT NULL,           -- task | note | table | row | text ...
  parent_id  TEXT,                    -- nesting; NULL = top level
  position   REAL NOT NULL DEFAULT 0, -- order among siblings; REAL so a new
                                      -- block slots between two by averaging
  title      TEXT,                    -- name / first line
  body       TEXT,                    -- markdown or long content (notes)
  props      TEXT,                    -- JSON: typed fields (status, due, cols…)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_blocks_parent ON blocks(parent_id, position);
CREATE INDEX IF NOT EXISTS idx_blocks_kind   ON blocks(kind, archived);

-- [[links]] between blocks. Directed: from references to. The reverse read
-- (who points at me) is the backlink panel, hence the index on to_id.
CREATE TABLE IF NOT EXISTS block_links (
  from_id TEXT NOT NULL,
  to_id   TEXT NOT NULL,
  PRIMARY KEY (from_id, to_id)
);
CREATE INDEX IF NOT EXISTS idx_block_links_to ON block_links(to_id);

-- Mail accounts for life.robski.uk/mail. The Worker speaks IMAP/SMTP to these
-- over Cloudflare TCP sockets (worker/mail.js). The password is AES-256-GCM
-- encrypted at rest with a key derived from AUTH_SECRET - never stored plain.
CREATE TABLE IF NOT EXISTS mail_accounts (
  id        TEXT PRIMARY KEY,
  email     TEXT NOT NULL,
  name      TEXT,
  color     TEXT,
  imap_host TEXT NOT NULL,
  imap_port INTEGER NOT NULL DEFAULT 993,
  smtp_host TEXT NOT NULL,
  smtp_port INTEGER NOT NULL DEFAULT 465,
  username  TEXT NOT NULL,
  pass_enc  TEXT NOT NULL,
  position  INTEGER NOT NULL DEFAULT 0,
  signature TEXT,             -- rendered, email-safe HTML (appended on send)
  sig_data  TEXT,             -- JSON of the structured signature builder fields
  blocked   TEXT              -- JSON array of blocked sender addresses
);

-- Background inbox cache: the cron syncs the latest INBOX headers here so
-- opening Mail reads from D1 (fast) instead of a live IMAP fetch (slow).
-- Bodies are never cached; they load on demand. Holds no passwords.
CREATE TABLE IF NOT EXISTS mail_cache (
  account TEXT NOT NULL, mailbox TEXT NOT NULL, uid INTEGER NOT NULL,
  subject TEXT, from_addr TEXT, from_name TEXT, date TEXT,
  seen INTEGER DEFAULT 0, flagged INTEGER DEFAULT 0,
  message_id TEXT, in_reply_to TEXT, refs TEXT, preview TEXT, synced_at TEXT,
  PRIMARY KEY (account, mailbox, uid)
);
CREATE INDEX IF NOT EXISTS mail_cache_list ON mail_cache(account, mailbox, date DESC);
CREATE TABLE IF NOT EXISTS mail_cache_meta (
  account TEXT NOT NULL, mailbox TEXT NOT NULL, unseen INTEGER DEFAULT 0, synced_at TEXT,
  PRIMARY KEY (account, mailbox)
);
-- Parsed message bodies, keyed by their immutable Message-ID. A body never
-- changes, so once fetched from IMAP it can be re-served from here with no
-- connection at all - instant re-opens, across reloads and devices, in any
-- folder. Only messages WITHOUT downloadable attachments are cached (attachment
-- URLs are signed and time-bound, so those re-fetch live). Pruned by age.
CREATE TABLE IF NOT EXISTS mail_body_cache (
  user_id INTEGER NOT NULL, account INTEGER NOT NULL, message_id TEXT NOT NULL,
  payload TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, cached_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, account, message_id)
);
CREATE INDEX IF NOT EXISTS mail_body_cache_age ON mail_body_cache(cached_at);

-- Web Push subscriptions (one per installed browser/device). The worker sends
-- an encrypted push when new mail arrives, and the service worker badges the
-- app icon. Dead endpoints (404/410) are pruned on send.
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint   TEXT PRIMARY KEY,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  email      TEXT,
  created_at TEXT NOT NULL
);

-- Invite requests from the public marketing site (name/email/why). Emailed to
-- the owner as they arrive; kept here so nothing is lost if an email bounces.
CREATE TABLE IF NOT EXISTS invite_requests (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT,
  email      TEXT,
  why        TEXT,
  heard      TEXT,
  source     TEXT,
  handled    INTEGER DEFAULT 0,
  created_at TEXT NOT NULL
);

-- Feedback people send from the Guide; the owner reviews it under Admin > Feedback.
CREATE TABLE IF NOT EXISTS feedback (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER,
  email      TEXT,
  page       TEXT,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- The Exchange: notes AND routines people share to a shelf others browse and Take a
-- copy of. The instance owner (user 1) approves what goes live. One row per shared
-- item. For a note, block_id is the note block and kind='note'; for a routine,
-- activity_id is the activities row, block_id is the synthetic key 'act-<id>' (so the
-- unique index still gives one row per routine) and kind='routine'.
CREATE TABLE IF NOT EXISTS exchange (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  block_id     TEXT NOT NULL,                   -- note block id, or 'act-<id>' for a routine
  owner_id     INTEGER NOT NULL,                -- who shared it
  token        TEXT NOT NULL,                   -- the note's shareToken (/n/ view); '' for a routine
  status       TEXT NOT NULL DEFAULT 'pending', -- pending | live | unlisted | declined
  anon         INTEGER NOT NULL DEFAULT 0,      -- 1 = name hidden on the shelf
  title        TEXT,
  preview      TEXT,
  submitted_at TEXT NOT NULL,
  reviewed_at  TEXT,
  kind         TEXT NOT NULL DEFAULT 'note',    -- note | routine
  activity_id  INTEGER,                         -- the shared activities row, for a routine
  -- JSON for routine display: { rhythm, hasVideo, duration }
  meta         TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_exchange_block ON exchange(block_id);
CREATE INDEX IF NOT EXISTS idx_exchange_status ON exchange(status, id);

-- A quiet "arigato": one person saying a shelf item helped them. Gratitude, not a
-- score - anonymous (we never show who), reversible (tick off = row gone), and shown
-- only as a count. One row per (item, person); giving your own share a thank-you is
-- not offered, so a sharer can't inflate their own.
CREATE TABLE IF NOT EXISTS exchange_kudos (
  exchange_id INTEGER NOT NULL,
  user_id     INTEGER NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (exchange_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_exchange_kudos_item ON exchange_kudos(exchange_id);
