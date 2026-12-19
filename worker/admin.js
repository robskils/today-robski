import { PLAN_KEYS } from './plans.js';
// The business admin dashboard (owner = user 1 only). Everything you need to run
// Kaya as a product: who's signed up, what they're on, how active they are,
// what the AI is costing, the invite/referral picture, and the switches that
// control the business (signup mode). Read-only queries + a few guarded writes.

// Rough USD per 1M tokens, for an at-a-glance "am I out of pocket" estimate.
const COST = { anthropic: { in: 15, out: 75 }, gemini: { in: 0.15, out: 0.6 } };
const estCost = (prov, inTok, outTok) => { const c = COST[prov] || { in: 0, out: 0 }; return (inTok / 1e6) * c.in + (outTok / 1e6) * c.out; };
const daysAgo = (n) => new Date(Date.now() - n * 86400 * 1000).toISOString();
const monthStart = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1).toISOString(); };

const one = async (env, sql, ...binds) => (await env.DB.prepare(sql).bind(...binds).first().catch(() => null)) || {};
const many = async (env, sql, ...binds) => ((await env.DB.prepare(sql).bind(...binds).all().catch(() => ({ results: [] }))).results) || [];

// Business settings live in the owner's settings rows so they can be flipped from
// the dashboard without a redeploy. `admin_public_signup` = '1' opens signup.
export async function isPublicSignup(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE user_id = 1 AND key = 'admin_public_signup'").first().catch(() => null);
  if (row && row.value != null) return row.value === '1';
  return env.PUBLIC_SIGNUP === '1';
}
// The default life areas a new account is seeded with. Stored as a JSON array of
// names in the owner's settings; the empty/absent case falls back in accounts.js.
async function getDefaultLifeAreas(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE user_id = 1 AND key = 'default_life_areas'").first().catch(() => null);
  if (row && row.value) { try { const a = JSON.parse(row.value); if (Array.isArray(a)) return a.map((s) => String(s)); } catch {} }
  // Keep in sync with DEFAULT_STARTERS in worker/accounts.js.
  return ['Work', 'Health & fitness', 'Money & admin', 'Personal growth', 'Travel & experiences', 'Creative', 'Learning', 'Family & friends', 'Home'];
}
export async function getAdminSettings(env) {
  return { publicSignup: await isPublicSignup(env), defaultLifeAreas: await getDefaultLifeAreas(env) };
}
export async function setAdminSettings(env, body) {
  if (typeof body.publicSignup === 'boolean') {
    await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (1, 'admin_public_signup', ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value")
      .bind(body.publicSignup ? '1' : '0').run();
  }
  if (Array.isArray(body.defaultLifeAreas)) {
    // De-dupe, trim, drop blanks, cap length - this feeds every future signup.
    const clean = [...new Set(body.defaultLifeAreas.map((s) => String(s || '').slice(0, 60).trim()).filter(Boolean))].slice(0, 30);
    await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (1, 'default_life_areas', ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value")
      .bind(JSON.stringify(clean)).run();
  }
  return getAdminSettings(env);
}

export async function adminOverview(env) {
  const total = (await one(env, 'SELECT COUNT(*) AS n FROM users')).n || 0;
  const new7 = (await one(env, 'SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', daysAgo(7))).n || 0;
  const new30 = (await one(env, 'SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', daysAgo(30))).n || 0;
  const active1 = (await one(env, 'SELECT COUNT(*) AS n FROM users WHERE last_seen >= ?', daysAgo(1))).n || 0;
  const active7 = (await one(env, 'SELECT COUNT(*) AS n FROM users WHERE last_seen >= ?', daysAgo(7))).n || 0;
  const active30 = (await one(env, 'SELECT COUNT(*) AS n FROM users WHERE last_seen >= ?', daysAgo(30))).n || 0;
  const plans = await many(env, 'SELECT plan, COUNT(*) AS n FROM users GROUP BY plan');
  const statuses = await many(env, 'SELECT status, COUNT(*) AS n FROM users GROUP BY status');
  const invTotal = (await one(env, 'SELECT COUNT(*) AS n FROM invites')).n || 0;
  const invUnused = (await one(env, 'SELECT COUNT(*) AS n FROM invites WHERE used_by IS NULL')).n || 0;
  // AI cost this month, by provider.
  const aiRows = await many(env, 'SELECT provider, SUM(in_tokens) AS inT, SUM(out_tokens) AS outT, COUNT(*) AS calls FROM ai_usage WHERE ts >= ? GROUP BY provider', monthStart());
  let aiCost = 0, aiCalls = 0; const ai = aiRows.map((r) => { const cost = estCost(r.provider, r.inT || 0, r.outT || 0); aiCost += cost; aiCalls += r.calls || 0; return { provider: r.provider, inTokens: r.inT || 0, outTokens: r.outT || 0, calls: r.calls || 0, cost }; });
  return {
    users: { total, new7, new30, active1, active7, active30 },
    plans: plans.reduce((o, r) => { o[r.plan || 'free'] = r.n; return o; }, {}),
    statuses: statuses.reduce((o, r) => { o[r.status || 'active'] = r.n; return o; }, {}),
    invites: { total: invTotal, unused: invUnused },
    ai: { byProvider: ai, totalCost: aiCost, calls: aiCalls, month: monthStart().slice(0, 7) },
    publicSignup: await isPublicSignup(env),
  };
}

// Users with the fields the dashboard needs, plus this-month AI token totals.
export async function adminUsers(env) {
  const users = await many(env, 'SELECT id, email, name, subdomain, plan, status, created_at, last_seen, invited_by, voucher, free_until FROM users ORDER BY id');
  const usage = await many(env, 'SELECT user_id, SUM(in_tokens) AS inT, SUM(out_tokens) AS outT, COUNT(*) AS calls FROM ai_usage WHERE ts >= ? GROUP BY user_id', monthStart());
  const uMap = {}; for (const r of usage) uMap[r.user_id] = r;
  return users.map((u) => {
    const g = uMap[u.id] || {};
    return { ...u, aiCalls: g.calls || 0, aiInTokens: g.inT || 0, aiOutTokens: g.outT || 0 };
  });
}

// Change a user's plan and/or status. The owner (1) can't be suspended or moved.
const PLANS = new Set(PLAN_KEYS);
const STATUSES = new Set(['active', 'suspended']);
export async function updateUser(env, id, body) {
  id = Number(id);
  if (!id) throw new Error('No such user.');
  if (id === 1) throw new Error('The owner account cannot be changed here.');
  const sets = [], binds = [];
  if (body.plan !== undefined) { if (!PLANS.has(body.plan)) throw new Error('Unknown plan.'); sets.push('plan = ?'); binds.push(body.plan); }
  if (body.status !== undefined) { if (!STATUSES.has(body.status)) throw new Error('Unknown status.'); sets.push('status = ?'); binds.push(body.status); }
  // Grant or change a free period, counted in whole months from today. 0 clears
  // it. This lets the owner adjust "free 3 months" to "free 12 months" long after
  // signup - the invite is spent, but the user's free_until is still ours to move.
  if (body.freeMonths !== undefined) {
    let fu = null;
    if (body.freeMonths === 'forever') {
      fu = '9999-12-31T00:00:00.000Z';   // sentinel: a free period that never ends
    } else {
      const m = Number(body.freeMonths);
      if (!Number.isFinite(m) || m < 0 || m > 120) throw new Error('Free period must be 0-120 months.');
      if (m > 0) { const d = new Date(); d.setMonth(d.getMonth() + m); fu = d.toISOString(); }
    }
    sets.push('free_until = ?'); binds.push(fu);
  }
  if (!sets.length) throw new Error('Nothing to change.');
  binds.push(id);
  await env.DB.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...binds).run();
  return adminUsers(env);
}

// AI usage per user this month, ranked by estimated cost.
export async function adminAiUsage(env) {
  const rows = await many(env, 'SELECT u.user_id, us.subdomain, us.email, u.provider, SUM(u.in_tokens) AS inT, SUM(u.out_tokens) AS outT, COUNT(*) AS calls FROM ai_usage u LEFT JOIN users us ON us.id = u.user_id WHERE u.ts >= ? GROUP BY u.user_id, u.provider', monthStart());
  const byUser = {};
  for (const r of rows) {
    const k = r.user_id; byUser[k] = byUser[k] || { userId: k, subdomain: r.subdomain, email: r.email, calls: 0, inTokens: 0, outTokens: 0, cost: 0 };
    byUser[k].calls += r.calls || 0; byUser[k].inTokens += r.inT || 0; byUser[k].outTokens += r.outT || 0;
    byUser[k].cost += estCost(r.provider, r.inT || 0, r.outT || 0);
  }
  return Object.values(byUser).sort((a, b) => b.cost - a.cost);
}
// What it costs to run Kaya, by month: the measured AI spend (from ai_usage)
// plus the fixed infrastructure baseline. FIXED is the known recurring bill -
// extend it as costs are added (domain, email, SMS…). (Robin, 2026-10-14.)
const FIXED = [{ label: 'Cloudflare (Workers Paid)', usd: 5 }];
export async function adminCosts(env, monthsBack = 6) {
  const rows = await many(env, "SELECT substr(ts,1,7) AS ym, provider, SUM(in_tokens) AS inT, SUM(out_tokens) AS outT, COUNT(*) AS calls FROM ai_usage GROUP BY ym, provider");
  const byMonth = {};
  for (const r of rows) { const m = byMonth[r.ym] = byMonth[r.ym] || { ai: 0, calls: 0 }; m.ai += estCost(r.provider, r.inT || 0, r.outT || 0); m.calls += r.calls || 0; }
  const fixedTotal = FIXED.reduce((s, f) => s + f.usd, 0);
  const months = [];
  const now = new Date();
  for (let i = 0; i < monthsBack; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const m = byMonth[ym] || { ai: 0, calls: 0 };
    months.push({ ym, ai: m.ai, calls: m.calls, fixed: fixedTotal, total: m.ai + fixedTotal });
  }
  return { months, fixed: FIXED, fixedTotal };
}
