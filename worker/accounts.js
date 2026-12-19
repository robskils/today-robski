import { normPlan } from './plans.js';
/**
 * Onboarding for Kaya (multi-tenant). A signed-in email with no `users` row
 * yet is "unprovisioned" - it can reach only /api/me and /api/signup until it
 * claims an account (invite-gated, with a subdomain). Everything else needs a
 * provisioned user (see resolveUser in auth.js).
 *
 * Invite-only for now: no code, no account. Robin is user 1, provisioned by the
 * schema-tenant.sql backfill, so he never sees signup.
 */

import { sendCodeMail } from './auth.js';
import { sendBackupMail } from './backup-mail.js';
import { isPublicSignup } from './admin.js';
import { smtpSend, buildMessage } from './mail.js';
import { inviteEmail } from './invite-email.js';

// Names we keep for infrastructure / the product itself, never handed to a user.
const RESERVED_SUBDOMAINS = new Set([
  'www', 'app', 'api', 'mail', 'admin', 'root', 'support', 'help', 'status',
  'blog', 'staging', 'stage', 'dev', 'test', 'daybook', 'account', 'accounts',
  'billing', 'login', 'signup', 'me', 'settings', 'static', 'assets', 'cdn',
  'ns1', 'ns2', 'mx', 'smtp', 'imap', 'pop', 'webmail', 'about', 'legal',
  'privacy', 'terms', 'docs', 'book', 'go', 'auth', 'oauth',
]);
// 2-30 chars, letters/numbers/hyphens, no leading or trailing hyphen.
const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])$/;

export function normSubdomain(s) {
  const v = String(s || '').trim().toLowerCase();
  if (!SUBDOMAIN_RE.test(v)) return null;
  if (RESERVED_SUBDOMAINS.has(v)) return null;
  return v;
}

// Resolves by the account's primary email OR any *verified* alias in
// user_emails, so all of a person's addresses reach the one account - but an
// unconfirmed alias can't sign in until its owner proves control of it.
export async function getUserByEmail(env, email) {
  const e = String(email || '').toLowerCase();
  return env.DB.prepare(
    `SELECT id, email, name, subdomain, plan, status, created_at, totp_enabled FROM users
      WHERE email = ? OR id = (SELECT user_id FROM user_emails WHERE email = ? AND verified = 1)`,
  ).bind(e, e).first().catch(() => null);
}

// Is this subdomain free to claim?
async function subdomainTaken(env, sub) {
  return !!(await env.DB.prepare('SELECT id FROM users WHERE subdomain = ?').bind(sub).first().catch(() => null));
}

// The invitation waiting for this address: created for them by name and not yet
// redeemed. This is what lets someone accept an invitation without ever seeing a
// code - they click the link in the email, sign in, and we find their invite.
async function pendingInvite(env, email) {
  return env.DB.prepare(
    'SELECT code, email, plan, free, free_months, note, created_by, used_by FROM invites WHERE email = ? AND used_by IS NULL ORDER BY created_at DESC LIMIT 1',
  ).bind(String(email || '').toLowerCase()).first().catch(() => null);
}
export async function hasPendingInvite(env, email) {
  return !!(await pendingInvite(env, email));
}

// Printed invitations, reusable up to a cap. ROBIN is on Robin's business card
// (kaya.so/invite/robin): Premium is bring-your-own-key, so it carries no AI bill.
const OPEN_INVITES = { ROBIN: { plan: 'byok', free_months: 2, created_by: 1, cap: 250 } };

// Which invite is this signup running on? A typed code wins (someone was given
// one by hand); otherwise we look for the invitation emailed to this address.
// Returns the row, null (none), or a reason string the caller turns into an error.
//
// A code pinned to an email is a *hint for finding it*, not a lock: an invitation
// sent to a work address that someone then signs in with their personal one used
// to be a dead end, and the code itself - 8 characters, emailed to one person -
// is the credential.
async function resolveInvite(env, typed, email) {
  const code = String(typed || '').trim().toUpperCase();
  if (!code) return (await pendingInvite(env, email)) || null;
  // A code printed on something can't be single-use. An invitation made out to this
  // person is better than a printed one, so it wins; otherwise it counts its uses.
  const open = OPEN_INVITES[code];
  if (open) {
    const live = await pendingInvite(env, email); if (live) return live;
    const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE voucher = ?').bind(code).first().catch(() => null);
    if (!c || (c.n || 0) >= open.cap) return 'full';
    return { code, email: null, plan: open.plan, free: 1, free_months: open.free_months, created_by: open.created_by, used_by: null };
  }
  const inv = await env.DB.prepare('SELECT code, email, plan, free, free_months, created_by, used_by FROM invites WHERE code = ?')
    .bind(code).first().catch(() => null);
  // A stale code left in the browser must not beat a live invitation to this
  // address: that was a dead end, with no field to fix it from.
  if (!inv || inv.used_by) { const live = await pendingInvite(env, email); if (live) return live; }
  if (!inv) return 'unknown';
  if (inv.used_by) return 'used';
  return inv;
}

// Does this email + stashed code hold a valid, unused invitation? The sign-in
// gate uses it to decide whether to actually send a code when signup is
// invite-only, so a non-invited person is pointed at "request an invite" rather
// than a code that would dead-end at the invite-gated signup. (Robin, 2026-11-09.)
export async function inviteGrantsSignin(env, typed, email) {
  const inv = await resolveInvite(env, typed, email);
  return !!inv && typeof inv !== 'string';
}

// What an invitation link says about itself, for the welcome before sign-in. The
// code is the credential and is private to whoever it was sent to.
const PLAN_LABEL = { free: 'Free', byok: 'Premium', managed: 'Premium Plus' };
export async function inviteInfo(env, code0) {
  const code = String(code0 || '').trim().toUpperCase().slice(0, 24);
  if (!code) return {};
  const open = OPEN_INVITES[code];
  const inv = open
    ? { code, email: null, plan: open.plan, free: 1, free_months: open.free_months, created_by: open.created_by, note: null, used_by: null }
    : await env.DB.prepare('SELECT code, email, plan, free, free_months, note, created_by, used_by FROM invites WHERE code = ?').bind(code).first().catch(() => null);
  if (!inv || inv.used_by) return {};
  const who = inv.created_by ? await env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(inv.created_by).first().catch(() => null) : null;
  const from = inv.created_by === 1 ? 'Robin' : String((who && who.name) || 'A friend').trim().split(/\s+/)[0];
  const asked = inv.created_by === 1 && !open
    ? await env.DB.prepare('SELECT value FROM settings WHERE user_id = 1 AND key = ?').bind(`invite_asked_${code}`).first().catch(() => null) : null;
  return {
    kind: asked ? 'asked' : inv.created_by === 1 ? 'robin' : 'friend',
    from, name: asked ? asked.value : '', note: asked ? '' : (inv.note || ''), email: inv.email || '',
    plan: inv.plan || 'free', planLabel: PLAN_LABEL[inv.plan] || 'Free', months: inv.free ? (inv.free_months || 0) : 0,
  };
}

// Claim an account for a signed-in, allow-listed email.
export async function handleSignup(request, env, email, json, err) {
  const existing = await getUserByEmail(env, email);
  if (existing) return json({ user: existing, already: true }, request);

  const b = await request.json().catch(() => ({}));

  // The invitation comes first: if there isn't one, nothing else on the form
  // matters, and "pick a username" is noise in front of "you need an invite".
  // Invite-gated for now, but fully public-ready: set env.PUBLIC_SIGNUP='1' to
  // drop the requirement and let anyone sign up (free plan).
  const publicSignup = await isPublicSignup(env);
  const inv = await resolveInvite(env, b.invite, email);
  if (inv === 'unknown') return err('That invite code is not valid.', request, 400);
  if (inv === 'full') return err('These invitations have all been taken. You can ask for one at kaya.so.', request, 400);
  if (inv === 'used') return err('That invitation has already been used. Ask whoever invited you to send a fresh one.', request, 400);
  if (!inv && !publicSignup) return err('Kaya is invite-only for now - you need an invitation from a member.', request, 403);

  const name = String(b.name || '').trim().slice(0, 40) || email.split('@')[0];
  // Usernames are derived automatically now - people no longer pick one at signup.
  // Keep it unique (append a number if the base is taken) and fall back to the
  // email's local part, then a generic stem. It still powers the public /u/<handle>
  // card link. (Robin, 2026-10-15.)
  const subBase = normSubdomain(b.subdomain) || normSubdomain(email.split('@')[0] || '') || 'member';
  let sub = subBase;
  for (let i = 2; await subdomainTaken(env, sub); i++) {
    if (i > 9999) { sub = (subBase.slice(0, 18) + Date.now().toString(36)).slice(0, 30); break; }
    sub = (subBase + i).slice(0, 30);
  }

  // A code can carry a different plan and the BYO-key "free" flag.
  const code = inv ? inv.code : null;
  const plan = inv ? normPlan(inv.plan || 'byok') : 'free';
  const free = inv && inv.free ? 1 : 0;
  const invitedBy = inv ? (inv.created_by || null) : null;
  const now = new Date().toISOString();
  // A time-limited free invite stamps when the free run ends (billing, when it
  // exists, reads this); no limit or a paid invite leaves it null.
  let freeUntil = null;
  if (inv && inv.free && inv.free_months) { const d = new Date(); d.setMonth(d.getMonth() + Number(inv.free_months)); freeUntil = d.toISOString(); }
  const res = await env.DB.prepare(
    'INSERT INTO users (email, name, subdomain, plan, status, invited_by, voucher, free_until, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(email.toLowerCase(), name, sub, plan, 'active', invitedBy, code || null, freeUntil, now).run();
  const uid = res.meta.last_row_id;
  if (code) await env.DB.prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE code = ?').bind(uid, now, code).run();
  await seedNewUser(env, uid);
  // A friend's invitation connects you both, and tells them you've arrived. Robin's
  // own invitations don't, or everyone with his card would land in his contacts.
  if (invitedBy && invitedBy !== 1) {
    try {
      await env.DB.batch([
        env.DB.prepare("INSERT OR IGNORE INTO friends (user_id, friend_id, status, created_at) VALUES (?,?,'accepted',?)").bind(uid, invitedBy, now),
        env.DB.prepare("INSERT OR IGNORE INTO friends (user_id, friend_id, status, created_at) VALUES (?,?,'accepted',?)").bind(invitedBy, uid, now),
      ]);
      await env.DB.prepare('INSERT INTO messages (from_id, to_id, body, ts) VALUES (?,?,?,?)').bind(uid, invitedBy, `${name} has joined Kaya from your invitation.`, now).run();
    } catch (e) { console.error('invite connect:', e.message); }
  }
  return json({ user: await getUserByEmail(env, email), free: !!free }, request, 201);
}

// A newcomer's default Today lanes. Robin's own lanes are his zen practice
// (Zazen, Forró...) and don't belong to a stranger; these are the generic set
// he chose. Stored per-account in lanes_config, so each member edits, adds and
// removes their own from day one via the Time streams settings. `other` is added
// automatically as the catch-all. Rest is the optional siesta; the rest are
// ordinary tracked lanes that can receive tasks. minutes = the daily target ring
// (0 = no ring, like a relationship you don't put a quota on).
const DEFAULT_LANES = [
  { key: 'body', label: 'Body / Health', hue: 145, minutes: 45 },
  { key: 'hobbies', label: 'Hobbies', hue: 25, minutes: 45 },
  { key: 'work', label: 'Work', hue: 220, minutes: 180 },
  { key: 'family', label: 'Family', hue: 70, minutes: 0 },
  { key: 'rest', label: 'Rest', hue: 305, minutes: 45, optional: true, practice: true },
  { key: 'personal', label: 'Personal', hue: 190, minutes: 30 },
  { key: 'reflect', label: 'Reflect', hue: 268, minutes: 15 },
];
// A starter life area maps onto the lane it most naturally feeds, so tasks tagged
// to that area land in the right Today lane. Titles must match STARTERS below.
const STARTER_AREA_LANE = {
  Work: 'work', 'Health & fitness': 'body', 'Money & admin': 'personal',
  'Personal growth': 'reflect', 'Travel & experiences': 'hobbies', Creative: 'hobbies',
  Learning: 'reflect', 'Family & friends': 'family', Home: 'personal',
};
// The life areas (Spaces) every new account is seeded with. The owner can override
// this list from the Admin dashboard (settings key 'default_life_areas'); this is the
// fallback when they haven't. (Robin, 2026-12-19: this nine-Space set is the default -
// keep it in sync with the same fallback in worker/admin.js.)
const DEFAULT_STARTERS = ['Work', 'Health & fitness', 'Money & admin', 'Personal growth', 'Travel & experiences', 'Creative', 'Learning', 'Family & friends', 'Home'];
export async function defaultLifeAreas(env) {
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE user_id = 1 AND key = 'default_life_areas'").first();
    if (row && row.value) { const a = JSON.parse(row.value); if (Array.isArray(a) && a.length) return a.map((s) => String(s).slice(0, 60).trim()).filter(Boolean); }
  } catch {}
  return DEFAULT_STARTERS;
}

// First-run defaults so the app is usable immediately: the day window, a starter
// set of Today lanes with their targets, and a starter set of life areas mapped
// onto those lanes. The owner (1) is never seeded - these run once, at signup.
async function seedNewUser(env, uid) {
  const now = new Date().toISOString();
  const lanes = DEFAULT_LANES.map((l) => ({ key: l.key, label: l.label, hue: l.hue, ...(l.practice ? { practice: true } : {}), ...(l.optional ? { optional: true } : {}) }));

  // A blank Life Areas page doesn't tell a newcomer that Kaya orbits their
  // life areas. Seed the common ones (a Wheel-of-Life spread) so tasks, notes,
  // goals and spending categories all have somewhere to land. Ordinary blocks:
  // rename, recolour or delete any. Hues walk the wheel from a blue base so each
  // reads distinct. Keep their ids to map each area onto its Today lane.
  const STARTERS = await defaultLifeAreas(env);
  const areaMap = {};
  const areaStmts = STARTERS.map((title, i) => {
    const id = crypto.randomUUID();
    areaMap[id] = STARTER_AREA_LANE[title] || 'other';
    const hue = Math.round((210 + i * 137.5) % 360);
    return env.DB.prepare(
      `INSERT INTO blocks (id, kind, parent_id, position, title, body, props, created_at, updated_at, archived, user_id)
       VALUES (?, 'area', NULL, ?, ?, NULL, ?, ?, ?, 0, ?)`,
    ).bind(id, i, title, JSON.stringify({ hue }), now, now, uid);
  });

  const settings = [
    ['day_start', '360'], ['day_end', '1380'],
    ['lanes_config', JSON.stringify(lanes)],
    ['area_lanes', JSON.stringify(areaMap)],
    ...DEFAULT_LANES.filter((l) => l.minutes > 0).map((l) => [`target_${l.key}`, String(l.minutes)]),
  ];
  const setStmts = settings.map(([k, v]) =>
    env.DB.prepare('INSERT OR IGNORE INTO settings (user_id, key, value) VALUES (?, ?, ?)').bind(uid, k, v));

  await env.DB.batch([...areaStmts, ...setStmts]);
}

// ── Invites ───────────────────────────────────────────────────────────
// Any member can invite others (referral model); Robin (user 1) is admin and
// sees/controls everything. A member sees only their own invites.
export async function listInvites(env) {
  const admin = env.uid === 1;
  const stmt = admin
    ? env.DB.prepare('SELECT code, email, plan, free, free_months, note, used_by, used_at, created_at, created_by FROM invites ORDER BY created_at DESC')
    : env.DB.prepare('SELECT code, email, plan, free, free_months, note, used_by, used_at, created_at, created_by FROM invites WHERE created_by = ? ORDER BY created_at DESC').bind(env.uid);
  const { results } = await stmt.all();
  return results || [];
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no ambiguous 0/O/1/I
function randomCode() {
  let s = '';
  for (const n of crypto.getRandomValues(new Uint8Array(8))) s += CODE_ALPHABET[n % CODE_ALPHABET.length];
  return s;
}
const MEMBER_INVITE_CAP = 5;   // unused invites a non-admin member may hold at once
// A gift is the whole reel-them-in move: 6 months of Premium, free, that anyone
// (owner or member) can hand to up to ten friends. It costs us next to nothing -
// Premium is BYO-key, so there's no AI bill behind it, just the flat hosting we
// already pay. Nobody chooses a *plan* when they invite any more; a plain invite
// lands the newcomer on Free and they upgrade themselves if they ever want to.
const GIFT_MONTHS = 6;         // a gift = this many months of Premium, free
export const GIFT_LIMIT = 10;  // lifetime gift invites per member
export async function giftsUsed(env) {
  const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM invites WHERE created_by = ? AND free = 1 AND free_months = ?')
    .bind(env.uid, GIFT_MONTHS).first().catch(() => ({ n: 0 }));
  return c ? (c.n || 0) : 0;
}
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const joinLink = (code) => `https://kaya.so/join/${code}`;

// Create an invite and, when it names an address, *send it*. The inviter types
// their friend's email and a note and the invitation lands in their inbox with a
// one-click link - nobody copies a code between two apps. Leaving the email blank
// still just mints a code to share by hand.
export async function createInvite(env, input) {
  const admin = env.uid === 1;
  // Nobody picks a *plan* to invite someone - you just invite them, and they land
  // on Free. The one choice is whether to make it a gift: 6 months of Premium,
  // free (see GIFT_LIMIT). That's it.
  const email = (String(input.email || '').trim().toLowerCase()) || null;
  if (email && !EMAIL_RE.test(email)) throw new Error('That does not look like an email address.');
  if (email && await getUserByEmail(env, email)) throw new Error(`${email} is already on Kaya.`);

  // Inviting the same person twice re-sends their standing invitation rather than
  // leaving two live codes with one name on them. That also means a re-send never
  // trips the cap: it costs no new invite. Its gift stands as first set -
  // changing it is what a fresh code is for.
  const existing = email ? await pendingInvite(env, email) : null;
  if (!admin && !existing) {
    const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM invites WHERE created_by = ? AND used_by IS NULL').bind(env.uid).first().catch(() => ({ n: 0 }));
    if ((c.n || 0) >= MEMBER_INVITE_CAP) throw new Error(`You already have ${MEMBER_INVITE_CAP} invitations open. Wait for one to be accepted before sending more.`);
  }

  const gift = !!input.gift;
  if (gift && !(existing && existing.free) && (await giftsUsed(env)) >= GIFT_LIMIT) {
    throw new Error(`You've given out all ${GIFT_LIMIT} of your free 6-month gifts.`);
  }

  const code = existing ? existing.code
    : (String(input.code || '').trim() || randomCode()).toUpperCase().slice(0, 24);
  {
    let plan, free, fm;
    // The owner (admin) gets the full range: pick the plan outright, and set any
    // free period (in months) on top - not just the members' one-tap 6-month gift.
    if (admin && (input.plan !== undefined || input.freeMonths !== undefined)) {
      plan = ['free', 'byok', 'managed'].includes(String(input.plan)) ? String(input.plan) : 'free';
      const fmN = Math.max(0, Math.min(120, Math.round(Number(input.freeMonths) || 0)));
      free = fmN > 0 ? 1 : 0;
      fm = fmN > 0 ? fmN : null;
    } else {
      // Members (and a plain owner invite): a gift is Premium (BYO-key), free for
      // GIFT_MONTHS; otherwise Free.
      plan = gift ? 'byok' : 'free';
      free = gift ? 1 : 0;
      fm = gift ? GIFT_MONTHS : null;
    }
    const note = String(input.message || input.note || '').trim().slice(0, 600) || null;
    const ownerChoice = admin && (input.plan !== undefined || input.freeMonths !== undefined);
    if (!existing) {
      await env.DB.prepare(
        'INSERT INTO invites (code, email, plan, free, free_months, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(code, email, plan, free, fm, note, env.uid, new Date().toISOString()).run();
    } else if (ownerChoice || (gift && !existing.free)) {
      // Asking again with a plan (owner) or a gift (anyone) changes the standing
      // invitation. Silently keeping the old terms lost both. A gift counts
      // against whoever gave it, so the invitation moves to them.
      await env.DB.prepare('UPDATE invites SET plan = ?, free = ?, free_months = ?, note = COALESCE(?, note), created_by = ? WHERE code = ?')
        .bind(plan, free, fm, note, ownerChoice ? existing.created_by : env.uid, code).run();
    } else if (note) {
      await env.DB.prepare('UPDATE invites SET note = ? WHERE code = ?').bind(note, code).run();
    }
  }

  // Inviting someone who asked: remember their name, so their welcome can use it.
  if (admin && email) {
    try {
      const asked = await env.DB.prepare('SELECT name FROM invite_requests WHERE email = ? ORDER BY created_at DESC LIMIT 1').bind(email).first();
      if (asked && asked.name) await env.DB.prepare('INSERT OR REPLACE INTO settings (user_id, key, value) VALUES (1, ?, ?)').bind(`invite_asked_${code}`, String(asked.name).slice(0, 120)).run();
    } catch (e) { console.error('invite asked:', e.message); }
  }

  let sent = false, sendError = null;
  if (email && input.send !== false) {
    try { await sendInviteMail(env, { to: email, code, message: input.message || (existing && existing.note) || '' }); sent = true; }
    catch (e) { sendError = e.message || 'Could not send the email.'; }
  }
  return { code, email, link: joinLink(code), sent, sendError, reused: !!existing };
}

// Send (or re-send) one unused invitation. The inviter can nudge someone whose
// invite got lost without minting a second code.
export async function resendInvite(env, code) {
  const c = String(code || '').trim().toUpperCase();
  const inv = await env.DB.prepare('SELECT code, email, note, created_by, used_by FROM invites WHERE code = ?').bind(c).first().catch(() => null);
  if (!inv) throw new Error('No such invite.');
  if (env.uid !== 1 && inv.created_by !== env.uid) throw new Error('That is not your invite.');
  if (inv.used_by) throw new Error('That invitation has already been used.');
  if (!inv.email) throw new Error('That invite has no email address on it - share its link instead.');
  await sendInviteMail(env, { to: inv.email, code: inv.code, message: inv.note || '' });
  return { code: inv.code, email: inv.email, sent: true };
}

// Cancel (delete) an unused invitation you sent, freeing the slot. A used one is
// left alone - it's now an account, not an invite. Owner (1) can cancel any.
export async function cancelInvite(env, code) {
  const c = String(code || '').trim().toUpperCase();
  const inv = await env.DB.prepare('SELECT code, created_by, used_by FROM invites WHERE code = ?').bind(c).first().catch(() => null);
  if (!inv) throw new Error('No such invite.');
  if (env.uid !== 1 && inv.created_by !== env.uid) throw new Error('That is not your invite.');
  if (inv.used_by) throw new Error("That invitation has already been used - it can't be cancelled.");
  await env.DB.prepare('DELETE FROM invites WHERE code = ?').bind(c).run();
  return { code: c, cancelled: true };
}

// ── The invitation email ──────────────────────────────────────────────
// From Kaya, but *about* the person who sent it: "Robin has invited you to
// join Kaya". Replies go to the inviter, so a "what is this?" reaches a human.
async function sendInviteMail(env, { to, code, message }) {
  // The name goes into a Subject header, so strip anything that could start a
  // header line of its own.
  const from = String((env.user && env.user.name) || 'Someone').replace(/[\r\n]+/g, ' ').trim().slice(0, 40) || 'Someone';
  const subject = `${from} has invited you to join Kaya`;
  const link = joinLink(code);
  // A touch of the inviter's Kaya card in the email (tagline + colour).
  let tagline = '', accent = '';
  try { const row = await env.DB.prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'card_profile'").bind(env.uid).first(); if (row && row.value) { const c = JSON.parse(row.value) || {}; tagline = String(c.tagline || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 140); accent = c.accent || ''; } } catch {}
  const html = inviteEmail({ from, message, link, tagline, accent });
  const text = `${from} has invited you to join Kaya.\n\n${message ? `"${message}"\n\n` : ''}Accept the invitation: ${link}\n\nKaya is a calm home for your day - your calendar, mail, tasks, notes, money and more, all in one place. You own everything in it, and it's private to you.`;
  const replyTo = (env.user && env.user.email) || null;

  if (env.BRIEF_SMTP_PASS) {
    // Same sender as the morning brief: a real Purelymail mailbox, so SPF/DKIM
    // pass natively with no Resend domain to verify (see CLAUDE.md).
    const acct = {
      email: env.BRIEF_FROM || 'contact@daybook.fyi', name: 'Kaya',
      username: env.BRIEF_SMTP_USER || 'contact@daybook.fyi',
      smtp_host: 'smtp.purelymail.com', smtp_port: 465, pass: env.BRIEF_SMTP_PASS,
    };
    try {
      await smtpSend(env, acct, { rcpts: [to], raw: buildMessage(acct, { to, subject, html, text, replyTo }) });
      return;
    } catch (e) { console.error('smtp invite send failed, falling back to Cloudflare:', String((e && e.message) || e)); }
  }
  const res = await sendBackupMail(env, { to, subject, html, text, replyTo });
  if (!res.ok) throw new Error(`Could not send the invitation (${res.status}).`);
}

// ── Account ───────────────────────────────────────────────────────────
// Name, primary email, extra email aliases, phone, plan. All scoped to env.uid.
export async function getAccount(env) {
  const u = await env.DB.prepare('SELECT id, email, name, subdomain, plan, status, ai_anthropic_enc, ai_openai_enc, ai_gemini_enc, totp_enabled FROM users WHERE id = ?').bind(env.uid).first();
  const al = await env.DB.prepare('SELECT email, verified FROM user_emails WHERE user_id = ? ORDER BY email').bind(env.uid).all().catch(() => ({ results: [] }));
  const ph = await env.DB.prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'phone'").bind(env.uid).first().catch(() => null);
  const sms = await env.DB.prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'sms_block_alerts'").bind(env.uid).first().catch(() => null);
  const brief = await env.DB.prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'brief_enabled'").bind(env.uid).first().catch(() => null);
  const qOff = await env.DB.prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'quote_off'").bind(env.uid).first().catch(() => null);
  const aiOff = await env.DB.prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'ai_off'").bind(env.uid).first().catch(() => null);
  const surfEmail = await env.DB.prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'surface_email'").bind(env.uid).first().catch(() => null);
  const surfSms = await env.DB.prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'surface_sms'").bind(env.uid).first().catch(() => null);
  const wkStart = await env.DB.prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'week_start'").bind(env.uid).first().catch(() => null);
  const curr = await env.DB.prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'currency'").bind(env.uid).first().catch(() => null);
  const wheelAreas = await env.DB.prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'wheel_areas'").bind(env.uid).first().catch(() => null);
  const mpush = await env.DB.prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'mail_push'").bind(env.uid).first().catch(() => null);
  const aiFeat = await env.DB.prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'ai_features'").bind(env.uid).first().catch(() => null);
  let aiFeatures = {}; try { aiFeatures = aiFeat && aiFeat.value ? (JSON.parse(aiFeat.value) || {}) : {}; } catch { aiFeatures = {}; }
  const aiProv = await env.DB.prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'ai_provider'").bind(env.uid).first().catch(() => null);
  // The provider actually in force: the explicit pick if its key is set, else
  // whichever key they have (OpenAI, then Claude, then Gemini). The client reads
  // this to show "connected" and to pick the right get-a-key link.
  const aiHas = { anthropic: !!(u && u.ai_anthropic_enc), openai: !!(u && u.ai_openai_enc), gemini: !!(u && u.ai_gemini_enc) };
  const aiPick = aiProv && aiProv.value;
  const aiProvider = (['anthropic', 'openai', 'gemini'].includes(aiPick) && aiHas[aiPick]) ? aiPick
    : aiHas.openai ? 'openai' : aiHas.anthropic ? 'anthropic' : aiHas.gemini ? 'gemini' : (aiPick || '');
  return {
    aiFeatures,   // { featureKey: false } for any Claude use the user has switched off (absent = on)
    weekStart: (wkStart && /^[0-6]$/.test(wkStart.value)) ? Number(wkStart.value) : 1,   // 0=Sun..6=Sat; default Monday
    currency: (curr && /^[A-Z]{3}$/.test(curr.value)) ? curr.value : 'EUR',   // display currency for the money tools
    wheelAreas: !!(wheelAreas && wheelAreas.value === '1'),   // show the Wheel of Life on Space pages; default off (opt in from Settings)
    name: (u && u.name) || '', email: (u && u.email) || '', subdomain: (u && u.subdomain) || '',
    plan: (u && u.plan) || 'free', status: (u && u.status) || 'active',
    phone: ph ? ph.value : '', smsAlerts: !sms || sms.value !== '0',
    briefEmail: !brief || brief.value !== '0',
    surfaceEmail: !surfEmail || surfEmail.value !== '0',   // default on
    surfaceSms: !surfSms || surfSms.value !== '0',          // default on (only sends if a phone is on file)
    dailyQuote: !(qOff && qOff.value === '1'),
    mailPush: !(mpush && mpush.value === '0'),   // new-mail push alerts; default on
    aiOff: !!(aiOff && aiOff.value === '1'),
    aliases: (al.results || []).map((r) => ({ email: r.email, verified: !!r.verified })),
    // Never return the keys themselves - only whether one is stored.
    aiAnthropicSet: aiHas.anthropic, aiOpenaiSet: aiHas.openai, aiGeminiSet: aiHas.gemini,
    aiProvider,   // the connected provider actually in force ('' = none yet), drives the UI
    aiAnySet: aiHas.anthropic || aiHas.openai || aiHas.gemini,
    totpEnabled: !!(u && u.totp_enabled),
    isOwner: env.uid === 1,
  };
}
export async function patchAccount(env, body) {
  if (body.name !== undefined) await env.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind(String(body.name).slice(0, 60), env.uid).run();
  if (body.subdomain !== undefined) {
    const sub = normSubdomain(body.subdomain);
    if (!sub) throw new Error('That username has invalid characters or is reserved. Use a-z, 0-9 and hyphens.');
    const taken = await env.DB.prepare('SELECT id FROM users WHERE subdomain = ? AND id <> ?').bind(sub, env.uid).first().catch(() => null);
    if (taken) throw new Error(`"${sub}" is taken - try another.`);
    await env.DB.prepare('UPDATE users SET subdomain = ? WHERE id = ?').bind(sub, env.uid).run();
  }
  if (body.phone !== undefined) await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?, 'phone', ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value").bind(env.uid, String(body.phone).slice(0, 40)).run();
  if (body.briefEmail !== undefined) await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?, 'brief_enabled', ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value").bind(env.uid, body.briefEmail ? '1' : '0').run();
  if (body.dailyQuote !== undefined) await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?, 'quote_off', ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value").bind(env.uid, body.dailyQuote ? '0' : '1').run();
  if (body.mailPush !== undefined) await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?, 'mail_push', ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value").bind(env.uid, body.mailPush ? '1' : '0').run();
  if (body.aiOff !== undefined) await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?, 'ai_off', ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value").bind(env.uid, body.aiOff ? '1' : '0').run();
  if (body.aiFeatures !== undefined && body.aiFeatures && typeof body.aiFeatures === 'object') {
    // Keep only known feature keys as booleans, so a client can't bloat the row.
    const allow = ['wellbeing', 'divination', 'reviews', 'mail', 'money', 'import'];
    const clean = {}; for (const k of allow) { if (body.aiFeatures[k] === false) clean[k] = false; }
    await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?, 'ai_features', ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value").bind(env.uid, JSON.stringify(clean)).run();
  }
  if (body.surfaceEmail !== undefined) await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?, 'surface_email', ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value").bind(env.uid, body.surfaceEmail ? '1' : '0').run();
  if (body.surfaceSms !== undefined) await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?, 'surface_sms', ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value").bind(env.uid, body.surfaceSms ? '1' : '0').run();
  if (body.weekStart !== undefined) { const w = Number(body.weekStart); if (Number.isInteger(w) && w >= 0 && w <= 6) await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?, 'week_start', ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value").bind(env.uid, String(w)).run(); }
  if (body.currency !== undefined) { const c = String(body.currency).toUpperCase(); if (/^[A-Z]{3}$/.test(c)) await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?, 'currency', ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value").bind(env.uid, c).run(); }
  if (body.wheelAreas !== undefined) await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?, 'wheel_areas', ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value").bind(env.uid, body.wheelAreas ? '1' : '0').run();
  return getAccount(env);
}
// Adding an alias no longer trusts the owner on its own: the address is stored
// unverified and a 6-digit code is emailed to it. Only once the owner enters
// that code (proving they control the inbox) does the alias become usable to
// sign in - so nobody can attach someone else's address to their account.
export async function addAlias(env, email) {
  const e = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new Error('That does not look like an email address.');
  const u = await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(env.uid).first().catch(() => null);
  if (u && String(u.email).toLowerCase() === e) throw new Error('That is already your primary address.');
  // A clash with someone else's account (primary or a verified alias) is a hard
  // stop. An unverified alias already sitting on *your* account just re-sends.
  const clash = await env.DB.prepare(
    'SELECT user_id FROM users WHERE email = ? UNION SELECT user_id FROM user_emails WHERE email = ? AND (verified = 1 OR user_id <> ?)',
  ).bind(e, e, env.uid).first().catch(() => null);
  if (clash) throw new Error('That email is already in use.');
  await env.DB.prepare('INSERT OR IGNORE INTO user_emails (email, user_id, verified) VALUES (?, ?, 0)').bind(e, env.uid).run();
  // If the code can't be sent, don't leave a stranded pending alias behind.
  try { await sendAliasCode(env, e); }
  catch (err) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM user_emails WHERE email = ? AND user_id = ? AND verified = 0').bind(e, env.uid),
      env.DB.prepare('DELETE FROM alias_codes WHERE email = ? AND user_id = ?').bind(e, env.uid),
    ]);
    throw err;
  }
  return getAccount(env);
}
// Email (or re-email) the confirmation code for a pending alias on this account.
export async function sendAliasCode(env, email) {
  const e = String(email || '').trim().toLowerCase();
  const own = await env.DB.prepare('SELECT verified FROM user_emails WHERE email = ? AND user_id = ?').bind(e, env.uid).first().catch(() => null);
  if (!own) throw new Error('That address is not on your account.');
  if (own.verified) throw new Error('That address is already confirmed.');
  const now = Math.floor(Date.now() / 1000);
  const recent = await env.DB.prepare('SELECT sent_at FROM alias_codes WHERE email = ?').bind(e).first().catch(() => null);
  if (recent && now - recent.sent_at < 30) throw new Error(`Hold on ${30 - (now - recent.sent_at)}s before asking for another code.`);
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0');
  await env.DB.prepare(
    `INSERT INTO alias_codes (email, user_id, code, expires_at, attempts, sent_at) VALUES (?, ?, ?, ?, 0, ?)
     ON CONFLICT(email) DO UPDATE SET user_id = excluded.user_id, code = excluded.code, expires_at = excluded.expires_at, attempts = 0, sent_at = excluded.sent_at`,
  ).bind(e, env.uid, code, now + 600, now).run();
  const res = await sendCodeMail(env, e, code, 'alias');
  if (!res.ok) { console.error('alias code send:', res.status, await res.text().catch(() => '')); throw new Error('Could not send the code. Try again shortly.'); }
  return { ok: true };
}
// Confirm a pending alias with the code emailed to it.
export async function verifyAlias(env, email, code) {
  const e = String(email || '').trim().toLowerCase();
  const c = String(code || '').trim();
  if (!e || !c) throw new Error('Missing email or code.');
  const row = await env.DB.prepare('SELECT code, expires_at, attempts, user_id FROM alias_codes WHERE email = ?').bind(e).first().catch(() => null);
  if (!row || row.user_id !== env.uid) throw new Error('No code outstanding for that address. Send a new one.');
  const now = Math.floor(Date.now() / 1000);
  if (now > row.expires_at) { await env.DB.prepare('DELETE FROM alias_codes WHERE email = ?').bind(e).run(); throw new Error('That code has expired. Send a new one.'); }
  if (row.attempts >= 5) { await env.DB.prepare('DELETE FROM alias_codes WHERE email = ?').bind(e).run(); throw new Error('Too many attempts. Send a new code.'); }
  if (String(row.code) !== c) { await env.DB.prepare('UPDATE alias_codes SET attempts = attempts + 1 WHERE email = ?').bind(e).run(); throw new Error('Incorrect code.'); }
  await env.DB.batch([
    env.DB.prepare('UPDATE user_emails SET verified = 1 WHERE email = ? AND user_id = ?').bind(e, env.uid),
    env.DB.prepare('DELETE FROM alias_codes WHERE email = ?').bind(e),
  ]);
  return getAccount(env);
}
// Change the primary sign-in email to a CONFIRMED alias. The old address is kept
// as a verified alias (so it still signs in - and so the person's current session,
// whose token names the old address, keeps resolving: no surprise logout), and it
// gets a heads-up email. (Robin, 2026-10-28.)
export async function setPrimaryEmail(env, email) {
  const e = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new Error('That does not look like an email address.');
  const u = await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(env.uid).first().catch(() => null);
  const old = u ? String(u.email || '').toLowerCase() : '';
  if (!old) throw new Error('No account found.');
  if (old === e) return getAccount(env);
  const ver = await env.DB.prepare('SELECT 1 AS ok FROM user_emails WHERE email = ? AND user_id = ? AND verified = 1').bind(e, env.uid).first().catch(() => null);
  if (!ver) throw new Error('Confirm the new address first.');
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET email = ? WHERE id = ?').bind(e, env.uid),
    env.DB.prepare('DELETE FROM user_emails WHERE email = ? AND user_id = ?').bind(e, env.uid),
    env.DB.prepare('INSERT OR IGNORE INTO user_emails (email, user_id, verified) VALUES (?, ?, 1)').bind(old, env.uid),
    env.DB.prepare('UPDATE user_emails SET verified = 1, user_id = ? WHERE email = ?').bind(env.uid, old),
    env.DB.prepare('DELETE FROM alias_codes WHERE email = ?').bind(e),
  ]);
  try { await sendPrimaryChangedMail(env, { to: old, newEmail: e }); } catch (err) { console.error('primary-changed mail:', err && err.message); }
  return getAccount(env);
}
// A security heads-up to the OLD address when the primary email changes.
async function sendPrimaryChangedMail(env, { to, newEmail }) {
  const esc = (s) => String(s == null ? '' : s).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
  const subject = 'Your Kaya sign-in email was changed';
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#1b1820">
    <div style="font:600 22px/1.2 Georgia,serif;margin-bottom:14px">Kaya</div>
    <p style="font-size:15px;line-height:1.6;margin:0 0 12px">The sign-in email on your Kaya account was changed to <b>${esc(newEmail)}</b>.</p>
    <p style="font-size:15px;line-height:1.6;margin:0 0 12px">This address still works as a sign-in too, so you won't be locked out.</p>
    <p style="font-size:14px;line-height:1.6;color:#6b6676;margin:0">If you didn't make this change, reply to this email right away and we'll help secure your account.</p>
  </div>`;
  const text = `The sign-in email on your Kaya account was changed to ${newEmail}.\n\nThis address still works as a sign-in too, so you won't be locked out.\n\nIf you didn't make this change, reply to this email right away.`;
  if (env.BRIEF_SMTP_PASS) {
    const acct = { email: env.BRIEF_FROM || 'contact@daybook.fyi', name: 'Kaya', username: env.BRIEF_SMTP_USER || 'contact@daybook.fyi', smtp_host: 'smtp.purelymail.com', smtp_port: 465, pass: env.BRIEF_SMTP_PASS };
    try {
      await smtpSend(env, acct, { rcpts: [to], raw: buildMessage(acct, { to, subject, html, text }) });
      return;
    } catch (e) { console.error('smtp send failed, falling back to Cloudflare:', String((e && e.message) || e)); }
  }
  const res = await sendBackupMail(env, { to, subject, html, text });
  if (!res.ok) console.error('backup mail:', res.status, await res.text());
}
// Permanently delete this account and everything it owns. Irreversible; the
// owner (user 1) is protected. Best-effort per table so a missing table/column
// never blocks the rest. Portfolio data lives in a separate DB and is untouched.
export async function closeAccount(env) {
  const uid = env.uid;
  if (uid === 1) throw new Error('The owner account cannot be closed here.');
  const email = env.user && env.user.email ? String(env.user.email).toLowerCase() : null;
  const del = async (sql, ...binds) => { try { await env.DB.prepare(sql).bind(...binds).run(); } catch {} };
  // Mail cache is keyed by the account id, so clear it before the accounts go.
  await del('DELETE FROM mail_cache WHERE account IN (SELECT id FROM mail_accounts WHERE user_id = ?)', uid);
  await del('DELETE FROM mail_cache_meta WHERE account IN (SELECT id FROM mail_accounts WHERE user_id = ?)', uid);
  await del('DELETE FROM mail_accounts WHERE user_id = ?', uid);
  await del('DELETE FROM blocks WHERE user_id = ?', uid);
  await del('DELETE FROM block_links WHERE user_id = ?', uid);
  await del('DELETE FROM slots WHERE user_id = ?', uid);
  await del('DELETE FROM slot_tasks WHERE user_id = ?', uid);
  await del('DELETE FROM settings WHERE user_id = ?', uid);
  await del('DELETE FROM ai_usage WHERE user_id = ?', uid);
  await del('DELETE FROM push_subs WHERE user_id = ?', uid);
  await del('DELETE FROM webinars WHERE host_id = ?', uid);
  await del('DELETE FROM shares WHERE owner_id = ? OR friend_id = ?', uid, uid);
  await del('DELETE FROM assignments WHERE from_id = ? OR to_id = ?', uid, uid);
  await del('DELETE FROM friends WHERE user_id = ? OR friend_id = ?', uid, uid);
  await del('DELETE FROM messages WHERE from_id = ? OR to_id = ?', uid, uid);
  await del('DELETE FROM meetings WHERE lo = ? OR hi = ?', uid, uid);
  await del('DELETE FROM invites WHERE created_by = ? AND used_by IS NULL', uid);
  await del('DELETE FROM alias_codes WHERE user_id = ?', uid);
  await del('DELETE FROM user_emails WHERE user_id = ?', uid);
  if (email) await del('DELETE FROM otp_codes WHERE email = ?', email);
  // Portfolio holdings live in their own D1, so purge them there too - otherwise a
  // member who tracked a portfolio leaves orphaned rows behind on closure.
  if (env.PORTFOLIO_DB) {
    for (const sql of ['DELETE FROM positions WHERE user_id = ?', 'DELETE FROM sales WHERE user_id = ?', 'DELETE FROM snapshots WHERE user_id = ?']) {
      try { await env.PORTFOLIO_DB.prepare(sql).bind(uid).run(); } catch {}
    }
  }
  await del('DELETE FROM users WHERE id = ?', uid);
  return { closed: true };
}
export async function removeAlias(env, email) {
  const e = String(email || '').toLowerCase();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM user_emails WHERE email = ? AND user_id = ?').bind(e, env.uid),
    env.DB.prepare('DELETE FROM alias_codes WHERE email = ? AND user_id = ?').bind(e, env.uid),
  ]);
  return getAccount(env);
}
