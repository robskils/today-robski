// worker/mcp.js - a tiny Model Context Protocol (MCP) server so Claude (and any
// MCP client) can capture into Kaya and read from it, straight from a chat.
//
// Transport: Streamable HTTP, stateless, one POST endpoint at /mcp. Each request
// carries everything needed, so there are no sessions to keep. Auth is a single
// static token (env.MCP_TOKEN), sent either as an `Authorization: Bearer` header
// or as a `?key=` on the URL, and every tool is scoped to the owner
// (user 1) - this is a personal connector, not a multi-tenant one. It sits BEFORE
// the normal JWT auth gate (its own token, not the 7-day session JWT) and is
// completely inert until MCP_TOKEN is set, like the other optional integrations.
// (Robin, 2026-11-14: "capture into Kaya straight from Claude".)
//
// The tools delegate to the SAME handlers the app's API uses (createTask,
// createBlock, handleDay, searchBlocks), passed in as `deps`, so there is no
// second copy of that logic to drift.

const PROTOCOL_VERSION = '2025-06-18';           // echoed back unless the client asks for another
const SERVER_INFO = { name: 'Kaya', version: '1.0.0' };

// Priority is shown to people as First / Soon / Whenever, never P1-P4.
const PRIO_IN = { first: 'P1', soon: 'P2', whenever: 'P3' };
const PRIO_LABEL = { P1: 'First', P2: 'Soon', P3: 'Whenever' };

// "Cards" are the note + table blocks on Today / Notes / Tables. A card read/edit/
// delete tool resolves one by an id or a title slice, and lists candidates when
// several match so the wrong card is never touched.
const cardKind = (k) => (k === 'table' ? 'Table' : 'Note');
const cardList = (rows) => rows.slice(0, 10).map((r) => `- [${cardKind(r.kind)}] ${r.title || 'Untitled'} (id: ${r.id})`).join('\n');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version',
  'Access-Control-Max-Age': '86400',
};

const TOOLS = [
  {
    name: 'kaya_add_task',
    description: 'Add a task to Kaya (Robin\'s life app). Use when Robin wants to remember to do something. You parse the wording yourself and pass a clean title.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'The task, as a short imperative line, e.g. "Call the dentist".' },
        priority: { type: 'string', enum: ['first', 'soon', 'whenever'], description: 'How urgent: first (do first), soon, or whenever. Omit if unsure.' },
        space: { type: 'string', description: 'Optional Life Space (life area) to file it under, by name, e.g. "Health". Ignored if no Space matches.' },
        duration: { type: 'number', description: 'Optional rough length in minutes.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'kaya_add_note',
    description: 'Save a note to Kaya - a title and optional longer body. Use for a thought, a snippet, or anything Robin wants to keep and find later.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'A short title for the note.' },
        body: { type: 'string', description: 'Optional note body (plain text; line breaks are kept).' },
        space: { type: 'string', description: 'Optional Life Space (life area) to file it under, by name. Ignored if no Space matches.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'kaya_today',
    description: 'Robin\'s day at a glance from Kaya: the calendar for a day plus his open priority (First) tasks. Use for "what\'s on today", planning, or a morning catch-up.',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'Optional day as YYYY-MM-DD. Defaults to today.' },
      },
    },
  },
  {
    name: 'kaya_search',
    description: 'Search everything in Kaya - notes, tables, people, Spaces, goals, tasks - by keyword, and get back what matches.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for, e.g. "Lisbon" or "tax".' },
      },
      required: ['query'],
    },
  },
  {
    name: 'kaya_complete_task',
    description: 'Mark a task in Kaya as done. Identify it by a distinctive part of its title (e.g. "pay rent"), or by its id. If several open tasks match, you get the list back to choose from, so the wrong one is never ticked.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'A distinctive part of the task\'s title, or its id.' },
      },
      required: ['task'],
    },
  },
  {
    name: 'kaya_update_task',
    description: 'Change a task in Kaya - its title, priority, Life Space, or due date. Identify it by a distinctive part of its current title, or its id. Only the fields you pass change; the rest stay as they are.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'A distinctive part of the task\'s current title, or its id.' },
        title: { type: 'string', description: 'A new title (optional).' },
        priority: { type: 'string', enum: ['first', 'soon', 'whenever'], description: 'New urgency: first, soon or whenever (optional).' },
        space: { type: 'string', description: 'Move it to this Life Space, by name (optional).' },
        due: { type: 'string', description: 'A due date as YYYY-MM-DD (optional).' },
      },
      required: ['task'],
    },
  },
  {
    name: 'kaya_read_card',
    description: 'Read the full contents of a card in Kaya - a note (its body text) or a table (its rows). Identify it by a distinctive part of its title, or its id. Read a card before editing it so you work from the current text. If several cards match, you get the list back with ids to choose from.',
    inputSchema: {
      type: 'object',
      properties: {
        card: { type: 'string', description: 'A distinctive part of the note or table\'s title, or its id.' },
      },
      required: ['card'],
    },
  },
  {
    name: 'kaya_edit_card',
    description: 'Edit a card in Kaya: change a note\'s title or body text, or retitle a table. Identify it by a distinctive part of its current title, or its id. Pass body to set a note\'s text (set append true to add to the end instead of replacing it). Only the fields you pass change. Read the card first if you mean to keep its existing text. This retitles a table; to change a table\'s rows, cells or columns use the kaya_table_* tools.',
    inputSchema: {
      type: 'object',
      properties: {
        card: { type: 'string', description: 'A distinctive part of the card\'s current title, or its id.' },
        title: { type: 'string', description: 'A new title (optional).' },
        body: { type: 'string', description: 'New body text for a note (optional). Replaces the current body unless append is true.' },
        append: { type: 'boolean', description: 'If true, add the body text to the end of the note instead of replacing it.' },
      },
      required: ['card'],
    },
  },
  {
    name: 'kaya_delete_card',
    description: 'Remove a note or table from Kaya. It is archived - taken out of the cards but kept, not permanently erased - so an accidental removal can be brought back. Identify it by a distinctive part of its title, or its id. If several match, you get the list back with ids, so the wrong one is never removed.',
    inputSchema: {
      type: 'object',
      properties: {
        card: { type: 'string', description: 'A distinctive part of the note or table\'s title, or its id.' },
      },
      required: ['card'],
    },
  },
  {
    name: 'kaya_add_event',
    description: 'Add an event to Robin\'s Kaya calendar. Give a title and the day; for a timed event add a start time and a length, or set all_day for a whole-day event. Use when Robin wants something on his calendar.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'What the event is, e.g. "Dentist".' },
        date: { type: 'string', description: 'The day, as YYYY-MM-DD. Defaults to today.' },
        start: { type: 'string', description: 'Start time on a 24-hour clock, HH:MM (e.g. "14:30"). Leave it out for an all-day event.' },
        duration: { type: 'number', description: 'Length in minutes (default 60). Ignored for an all-day event.' },
        all_day: { type: 'boolean', description: 'True for a whole-day event, with no start time.' },
        end_date: { type: 'string', description: 'For a multi-day all-day event, the last day it covers (inclusive), as YYYY-MM-DD.' },
        location: { type: 'string', description: 'Optional place.' },
        repeat: { type: 'string', enum: ['daily', 'weekdays', 'weekly', 'monthly', 'yearly'], description: 'Optional: make it repeat.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'kaya_edit_event',
    description: 'Change an event on Robin\'s Kaya calendar - its title, time, length or place. Find it by the day it is on (pass `on`) plus a distinctive part of its title, or by its id. Only the fields you pass change. If several events that day match, you get the list back with ids to choose from. For a whole-day event you can change the title or place here; move or re-date an all-day event in Kaya itself.',
    inputSchema: {
      type: 'object',
      properties: {
        event: { type: 'string', description: 'A distinctive part of the event\'s current title, or its id.' },
        on: { type: 'string', description: 'The day the event is currently on, as YYYY-MM-DD. Defaults to today. Needed to find it.' },
        title: { type: 'string', description: 'A new title (optional).' },
        date: { type: 'string', description: 'Move a timed event to this day, YYYY-MM-DD (optional).' },
        start: { type: 'string', description: 'New start time, HH:MM on a 24-hour clock (optional, timed events).' },
        duration: { type: 'number', description: 'New length in minutes (optional, timed events).' },
        location: { type: 'string', description: 'New place, or an empty string to clear it (optional).' },
      },
      required: ['event'],
    },
  },
  {
    name: 'kaya_table_add_row',
    description: 'Add a row to a table in Kaya. Identify the table by a distinctive part of its title, or its id. Pass cells as an object mapping column NAME to value, e.g. {"Client":"Acme","Amount":1200,"Paid":true}. Read the table first with kaya_read_card to see its column names and types. Columns you leave out are left blank; unknown column names are reported and skipped (add one with kaya_table_add_column). The new row is appended at the end.',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string', description: 'A distinctive part of the table\'s title, or its id.' },
        cells: { type: 'object', additionalProperties: true, description: 'Column name -> value. Text, date, select and url take a string (a date as YYYY-MM-DD); number and currency take a number; a checkbox (tick) takes true or false; a page/Space column takes the Space name.' },
      },
      required: ['table', 'cells'],
    },
  },
  {
    name: 'kaya_table_edit_row',
    description: 'Change cells in an existing table row in Kaya. Identify the table by its title or id, and the row either by its number as shown in kaya_read_card (row 1 is the first) or by `match` text that appears in exactly one row. Pass cells as an object mapping column NAME to the new value; only the cells you pass change. Read the table first so you work from the current values and the right row number.',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string', description: 'A distinctive part of the table\'s title, or its id.' },
        row: { type: 'number', description: 'The row number as shown by kaya_read_card (1-based). Use this or `match`.' },
        match: { type: 'string', description: 'Text appearing in exactly one row (any cell), to pick the row instead of a number.' },
        cells: { type: 'object', additionalProperties: true, description: 'Column name -> new value. Same value formats as kaya_table_add_row.' },
      },
      required: ['table', 'cells'],
    },
  },
  {
    name: 'kaya_table_delete_row',
    description: 'Remove a row from a table in Kaya. It is archived (recoverable in Kaya), not permanently erased. Identify the table by its title or id, and the row by its number from kaya_read_card (1-based) or by `match` text that appears in exactly one row.',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string', description: 'A distinctive part of the table\'s title, or its id.' },
        row: { type: 'number', description: 'The row number from kaya_read_card (1-based). Use this or `match`.' },
        match: { type: 'string', description: 'Text appearing in exactly one row, to pick it instead of a number.' },
      },
      required: ['table'],
    },
  },
  {
    name: 'kaya_table_add_column',
    description: 'Add a column to a table in Kaya. Identify the table by its title or id. Give the column a name and a type: text, number, currency, date, checkbox, select (a pick-list - pass options), url, or page (links to a Space). Existing rows get the new column blank.',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string', description: 'A distinctive part of the table\'s title, or its id.' },
        name: { type: 'string', description: 'The column heading.' },
        type: { type: 'string', enum: ['text', 'number', 'currency', 'date', 'checkbox', 'select', 'url', 'page'], description: 'The kind of value the column holds. Defaults to text.' },
        options: { type: 'array', items: { type: 'string' }, description: 'For a select column, the choices to offer.' },
      },
      required: ['table', 'name'],
    },
  },
  {
    name: 'kaya_table_edit_column',
    description: 'Rename a column, change its type or select-options, or remove it, in a Kaya table. Identify the table by its title or id and the column by its current name or id. Pass name to rename, type to change its kind, options to set a select column\'s choices, or remove true to delete the column (its cells are left behind harmlessly and stop showing).',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string', description: 'A distinctive part of the table\'s title, or its id.' },
        column: { type: 'string', description: 'The column\'s current name, or its id.' },
        name: { type: 'string', description: 'A new heading (optional).' },
        type: { type: 'string', enum: ['text', 'number', 'currency', 'date', 'checkbox', 'select', 'url', 'page'], description: 'A new type (optional).' },
        options: { type: 'array', items: { type: 'string' }, description: 'Replace a select column\'s choices (optional).' },
        remove: { type: 'boolean', description: 'If true, delete the column.' },
      },
      required: ['table', 'column'],
    },
  },
];

// ---- small helpers ----
function tsEq(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a.length || a.length !== b.length) return false;
  let out = 0; for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}
const jres = (obj, status = 200) => new Response(obj == null ? null : JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS },
});
const rpcOk = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcErr = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const hhmm = (min) => { const m = Math.max(0, Math.min(1439, Math.round(Number(min) || 0))); return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };
const internalReq = (body) => new Request('https://kaya.internal/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
async function resErr(res) { try { const j = await res.clone().json(); return j.error || j.message || ('HTTP ' + res.status); } catch { return 'HTTP ' + res.status; } }
async function resolveSpace(env, name) {
  const n = String(name || '').trim().toLowerCase(); if (!n) return null;
  const { results } = await env.DB.prepare("SELECT id, title FROM blocks WHERE kind = 'area' AND user_id = ? AND archived = 0").bind(env.uid).all().catch(() => ({ results: [] }));
  const rows = results || [];
  return rows.find((r) => String(r.title || '').trim().toLowerCase() === n)
      || rows.find((r) => String(r.title || '').trim().toLowerCase().includes(n))
      || null;
}
// Resolve the task a complete/update tool should act on. `q` is a block id or a
// slice of the title. Returns { task } for one clear OPEN-task match, { many } to
// disambiguate, or { none }. Only open tasks (not done, not a keep-in-touch nudge)
// match, so "mark the rent task done" can't re-tick or disturb the wrong thing.
async function findOpenTask(env, q) {
  const s = String(q || '').trim(); if (!s) return { none: true };
  const { results } = await env.DB.prepare("SELECT id, title, props FROM blocks WHERE kind = 'task' AND user_id = ? AND archived = 0").bind(env.uid).all().catch(() => ({ results: [] }));
  const open = (results || []).filter((r) => { let p = {}; try { p = r.props ? JSON.parse(r.props) : {}; } catch {} return !p.done && !p.kit; });
  const byId = open.find((r) => r.id === s);
  if (byId) return { task: byId };
  const low = s.toLowerCase();
  const hits = open.filter((r) => String(r.title || '').toLowerCase().includes(low));
  if (hits.length === 1) return { task: hits[0] };
  if (hits.length > 1) return { many: hits };
  return { none: true };
}
// Resolve the card (a note or table) a read/edit/delete tool should act on. `q` is
// a block id or a slice of the title. Returns { card } for one clear match, { many }
// to disambiguate, or { none }. Only live (not archived) notes and tables match.
async function findCard(env, q) {
  const s = String(q || '').trim(); if (!s) return { none: true };
  const { results } = await env.DB.prepare("SELECT id, kind, title, body, props FROM blocks WHERE kind IN ('note','table') AND user_id = ? AND archived = 0").bind(env.uid).all().catch(() => ({ results: [] }));
  const rows = results || [];
  const byId = rows.find((r) => r.id === s);
  if (byId) return { card: byId };
  const low = s.toLowerCase();
  const hits = rows.filter((r) => String(r.title || '').toLowerCase().includes(low));
  if (hits.length === 1) return { card: hits[0] };
  if (hits.length > 1) return { many: hits };
  return { none: true };
}
// ---- table helpers (the kaya_table_* tools) ----
// A table block carries props.columns = [{id, name, type, options?}]; each row is a
// child block (kind 'row') whose props.values maps a column id to that cell's value.
// updateBlock MERGES props shallowly, so to change one cell or one column we read the
// whole values/columns, change it, and send the whole thing back. The MCP type names
// mirror the app's own labels; "page" (or "space") is the app's word for an 'area'
// column that links to a Space.
const TABLE_COL_TYPES = ['text', 'number', 'currency', 'date', 'checkbox', 'select', 'url', 'area'];
function mcpColType(t) { const s = String(t || '').trim().toLowerCase(); if (s === 'page' || s === 'space') return 'area'; return TABLE_COL_TYPES.includes(s) ? s : 'text'; }
function colTypeLabel(t) { return t === 'area' ? 'page' : (t || 'text'); }
function newColId() { return 'c' + Math.random().toString(36).slice(2, 8); }
// A cell as plain text, for rendering and for matching a row by its contents.
function cellText(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map((x) => (x && x.name) ? x.name : String(x)).join(', ');
  if (typeof v === 'boolean') return v ? 'yes' : '';
  return String(v);
}
// Find a column by id, then exact name, then a name slice (all case-insensitive).
function resolveColumn(cols, q) {
  const s = String(q || '').trim(); if (!s) return null;
  const low = s.toLowerCase();
  return cols.find((c) => c.id === s)
      || cols.find((c) => String(c.name || '').trim().toLowerCase() === low)
      || cols.find((c) => String(c.name || '').toLowerCase().includes(low))
      || null;
}
// Coerce an incoming value to what the column stores. { value } to set it, or
// { skip } to leave it, either way with an optional human `warn`.
async function coerceCell(env, col, raw) {
  const t = col.type || 'text';
  if (raw == null || raw === '') return { value: null };
  if (t === 'checkbox') { const s = String(raw).trim().toLowerCase(); return { value: raw === true || ['true', 'yes', 'y', '1', 'on'].includes(s) }; }
  if (t === 'number' || t === 'currency') { const n = Number(raw); return Number.isFinite(n) ? { value: n } : { value: String(raw), warn: `"${col.name}" wanted a number but got "${raw}"` }; }
  if (t === 'area') { const sp = await resolveSpace(env, String(raw)); return sp ? { value: sp.id } : { value: null, warn: `no Space called "${raw}" for "${col.name}", left blank` }; }
  if (t === 'attach') return { skip: true, warn: `"${col.name}" holds attachments - add those in Kaya itself` };
  return { value: String(raw) };   // text, date, select, url
}
// Map an incoming {columnName: value} bag to a {colId: value} patch, collecting
// unknown column names and any coercion warnings to report back.
async function mapCells(env, cols, cells) {
  const patch = {}; const warns = []; const unknown = [];
  for (const [key, raw] of Object.entries(cells || {})) {
    const col = resolveColumn(cols, key);
    if (!col) { unknown.push(key); continue; }
    const c = await coerceCell(env, col, raw);
    if (c.warn) warns.push(c.warn);
    if (c.skip) continue;
    patch[col.id] = c.value;
  }
  return { patch, warns, unknown };
}
// Live rows of a table, in order, each as { id, position, values }.
async function tableRows(env, tableId) {
  const { results } = await env.DB.prepare("SELECT id, props, position FROM blocks WHERE kind = 'row' AND parent_id = ? AND user_id = ? AND archived = 0 ORDER BY position").bind(tableId, env.uid).all().catch(() => ({ results: [] }));
  return (results || []).map((r) => { let p = {}; try { p = r.props ? JSON.parse(r.props) : {}; } catch {} return { id: r.id, position: r.position, values: p.values || {} }; });
}
// Pick a row by its 1-based number (as kaya_read_card lists them) or by `match` text
// in any cell. Returns { row }, { many }, { none, count } or { need } (nothing given).
function findRowIn(rows, cols, rowNum, match) {
  if (rowNum != null && String(rowNum).trim() !== '') {
    const n = Math.round(Number(rowNum));
    if (Number.isFinite(n) && n >= 1 && n <= rows.length) return { row: rows[n - 1] };
    return { none: true, count: rows.length };
  }
  const s = String(match || '').trim();
  if (!s) return { need: true };
  const low = s.toLowerCase();
  const hits = rows.filter((r) => cols.some((c) => cellText(r.values[c.id]).toLowerCase().includes(low)));
  if (hits.length === 1) return { row: hits[0] };
  if (hits.length > 1) return { many: hits };
  return { none: true, count: rows.length };
}
// Resolve the table a kaya_table_* tool should act on. Returns { err } to fail with,
// or { table, props, cols }.
async function resolveTable(env, q) {
  const f = await findCard(env, q);
  if (f.none) return { err: `No table in Kaya matches "${q}".` };
  if (f.many) return { err: `Several cards match "${q}" - pass the id of the right one:\n` + cardList(f.many) };
  const c = f.card;
  if (c.kind !== 'table') return { err: `"${c.title || 'Untitled'}" is a note, not a table. Use kaya_edit_card for a note.` };
  let props = {}; try { props = c.props ? JSON.parse(c.props) : {}; } catch {}
  const cols = Array.isArray(props.columns) ? props.columns : [];
  return { table: c, props, cols };
}

// "HH:MM" on a 24-hour clock, or "h"/"h:mm" with am/pm -> minutes past midnight,
// or null when it isn't a time we understand.
function parseClock(s) {
  const t = String(s == null ? '' : s).trim().toLowerCase();
  let m = t.match(/^(\d{1,2}):(\d{2})\s*(am|pm)?$/);
  if (m) { let h = +m[1]; const mi = +m[2]; if (m[3]) { if (h === 12) h = 0; if (m[3] === 'pm') h += 12; } if (h > 23 || mi > 59) return null; return h * 60 + mi; }
  m = t.match(/^(\d{1,2})\s*(am|pm)$/);
  if (m) { let h = +m[1]; if (h === 12) h = 0; if (m[2] === 'pm') h += 12; if (h > 23) return null; return h * 60; }
  return null;
}
// The day after an ISO date (UTC arithmetic, safe for a date-only value).
function addDayISO(iso) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); }
// The stored props of a NATIVE event block (its master, with any ::date stripped),
// or null when the id isn't one of ours - i.e. it's a Google (or feed) event, which
// the edit path then patches instead of rebuilding.
async function nativeEventState(env, id) {
  const master = String(id || '').split('::')[0];
  const row = await env.DB.prepare("SELECT title, props FROM blocks WHERE id = ? AND kind = 'event' AND user_id = ? AND archived = 0").bind(master, env.uid).first().catch(() => null);
  if (!row) return null;
  let p = {}; try { p = row.props ? JSON.parse(row.props) : {}; } catch {}
  return { title: row.title, p };
}
// Resolve the calendar event an edit should act on, among a day's events (native +
// Google, exactly as kaya_today lists them). `q` is an event id or a title slice.
// Returns { event, day } for one clear match, { many, day } to disambiguate, or
// { none, day }.
async function findDayEvent(env, deps, onDay, q) {
  const u = new URL('https://kaya.internal/api/day' + (isDay(onDay) ? `?date=${onDay}` : ''));
  const res = await deps.handleDay(internalReq({}), env, u);
  const data = await res.json().catch(() => ({}));
  const day = data.day || (isDay(onDay) ? onDay : '');
  const events = Array.isArray(data.events) ? data.events : [];
  const s = String(q || '').trim();
  const byId = events.find((e) => String(e.id) === s);
  if (byId) return { event: byId, day };
  const low = s.toLowerCase();
  const hits = low ? events.filter((e) => String(e.title || '').toLowerCase().includes(low)) : [];
  if (hits.length === 1) return { event: hits[0], day };
  if (hits.length > 1) return { many: hits, day };
  return { none: true, day };
}

export async function mcpHandler(request, env, url, deps) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (!env.MCP_TOKEN) return jres({ error: 'MCP is not enabled' }, 404);           // inert until configured
  if (request.method === 'GET') return jres({ error: 'this server has no event stream; POST JSON-RPC' }, 405);
  if (request.method !== 'POST') return jres({ error: 'method not allowed' }, 405);

  // The token can arrive as an `Authorization: Bearer` header (Claude Code and any
  // client that sends headers) or as a `?key=` on the URL - the Claude app's "add
  // custom connector" box takes a URL only, so there the key has to ride in it.
  const tok = ((request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim())
    || (url.searchParams.get('key') || '').trim();
  if (!tsEq(tok, env.MCP_TOKEN)) return jres(rpcErr(null, -32001, 'unauthorized'), 401);

  let msg; try { msg = await request.json(); } catch { return jres(rpcErr(null, -32700, 'parse error'), 400); }
  if (Array.isArray(msg)) return jres(rpcErr(null, -32600, 'JSON-RPC batches are not supported'), 400);
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;

  // Everything runs as the owner (user 1), exactly as the auth gate scopes a
  // normal request before calling these same handlers.
  const owner = await env.DB.prepare('SELECT id, name, email, subdomain FROM users WHERE id = 1').first().catch(() => null);
  const uenv = { ...env, uid: 1, user: owner || { id: 1 }, tz: env.tz };

  try {
    // A JSON-RPC message with no id is a notification: accept it, reply nothing.
    // (The only ones a client sends us are notifications/initialized and the like.)
    if (isNotification) return new Response(null, { status: 202, headers: CORS });
    if (method === 'initialize') {
      const pv = (params && typeof params.protocolVersion === 'string') ? params.protocolVersion : PROTOCOL_VERSION;
      return jres(rpcOk(id, { protocolVersion: pv, capabilities: { tools: {} }, serverInfo: SERVER_INFO }));
    }
    if (method === 'ping') return jres(rpcOk(id, {}));
    if (method === 'tools/list') return jres(rpcOk(id, { tools: TOOLS }));
    if (method === 'tools/call') {
      const out = await callTool(params && params.name, (params && params.arguments) || {}, uenv, deps);
      return jres(rpcOk(id, out));
    }
    return jres(rpcErr(id, -32601, `method not found: ${method}`));
  } catch (e) {
    return jres(rpcErr(id, -32603, (e && e.message) ? e.message : 'internal error'));
  }
}

export async function callTool(name, args, env, deps) {
  const text = (t) => ({ content: [{ type: 'text', text: t }] });
  const fail = (t) => ({ content: [{ type: 'text', text: t }], isError: true });

  if (name === 'kaya_add_task') {
    const title = String(args.title || '').trim();
    if (!title) return fail('A task needs a title.');
    const prio = PRIO_IN[String(args.priority || '').toLowerCase()] || null;
    const dur = Number(args.duration);
    let area = null, spaceNote = '';
    if (args.space) { const s = await resolveSpace(env, args.space); if (s) area = s.id; else spaceNote = ` (no Space called "${args.space}", so it's unfiled)`; }
    const body = { title, priority: prio || undefined, area: area || undefined, duration: (Number.isFinite(dur) && dur > 0) ? Math.round(dur) : undefined };
    const res = await deps.createTask(internalReq(body), env);
    if (!res.ok) return fail('Kaya would not take the task: ' + await resErr(res));
    return text(`Added task "${title}"${prio ? ` - ${PRIO_LABEL[prio]}` : ''}${spaceNote}.`);
  }

  if (name === 'kaya_add_note') {
    const title = String(args.title || '').trim();
    if (!title) return fail('A note needs a title.');
    const noteBody = args.body != null ? String(args.body) : '';
    let props, spaceNote = '';
    if (args.space) { const s = await resolveSpace(env, args.space); if (s) props = { area: s.id }; else spaceNote = ` (no Space called "${args.space}", so it's unfiled)`; }
    const res = await deps.createBlock(internalReq({ kind: 'note', title, body: noteBody, props }), env);
    if (!res.ok) return fail('Kaya would not take the note: ' + await resErr(res));
    return text(`Saved note "${title}"${spaceNote}.`);
  }

  if (name === 'kaya_today') {
    const date = isDay(args.date) ? args.date : undefined;
    const u = new URL('https://kaya.internal/api/day' + (date ? `?date=${date}` : ''));
    const res = await deps.handleDay(internalReq({}), env, u);
    const data = await res.json().catch(() => ({}));
    const day = data.day || date || 'today';
    const events = (data.events || []).slice().sort((a, b) => (Number(a.start_min) || 0) - (Number(b.start_min) || 0))
      .map((e) => `- ${e.allDay ? 'All day' : hhmm(e.start_min)} · ${e.title || '(no title)'}`);
    // Open First (P1) tasks - the morning-brief set: not done, not a keep-in-touch nudge.
    const { results: trows } = await env.DB.prepare("SELECT title, props FROM blocks WHERE kind = 'task' AND user_id = ? AND archived = 0").bind(env.uid).all().catch(() => ({ results: [] }));
    const first = [];
    for (const r of (trows || [])) { let p = {}; try { p = r.props ? JSON.parse(r.props) : {}; } catch {} if (p.done || p.kit || p.priority !== 'P1') continue; first.push('- ' + (r.title || 'Untitled')); }
    const out = [`Kaya - ${day}`, '',
      events.length ? 'Calendar:\n' + events.join('\n') : 'Calendar: nothing scheduled.', '',
      first.length ? `First / priority tasks (${first.length}):\n` + first.join('\n') : 'No open priority tasks.'];
    if (data.calendar_error) out.push('', '(Note: a calendar could not be reached this time.)');
    return text(out.join('\n'));
  }

  if (name === 'kaya_search') {
    const q = String(args.query || '').trim();
    if (!q) return fail('Give me something to search for.');
    const u = new URL('https://kaya.internal/api/search?q=' + encodeURIComponent(q));
    const res = await deps.searchBlocks(internalReq({}), env, u);
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows) || !rows.length) return text(`No matches in Kaya for "${q}".`);
    const KIND = { area: 'Space', goal: 'Goal', contact: 'Person', table: 'Table', note: 'Note', row: 'Row', task: 'Task' };
    const lines = rows.slice(0, 30).map((b) => {
      const k = KIND[b.kind] || b.kind;
      const label = b.title || (b.kind === 'row' ? (b.parentTitle ? `${b.parentTitle} (row)` : 'Row') : 'Untitled');
      return `- [${k}] ${label}`;
    });
    const more = rows.length > lines.length ? `\n…and ${rows.length - lines.length} more.` : '';
    return text(`${rows.length} match${rows.length === 1 ? '' : 'es'} for "${q}":\n` + lines.join('\n') + more);
  }

  if (name === 'kaya_complete_task') {
    const f = await findOpenTask(env, args.task);
    if (f.none) return fail(`No open task matches "${args.task}".`);
    if (f.many) return fail(`Several open tasks match "${args.task}" - pass the id of the right one:\n` + f.many.slice(0, 10).map((r) => `- ${r.title || 'Untitled'} (id: ${r.id})`).join('\n'));
    try { await deps.setTaskDone(env, f.task.id, true); } catch (e) { return fail('Kaya would not complete it: ' + ((e && e.message) || 'error')); }
    return text(`Marked "${f.task.title || 'Untitled'}" done.`);
  }

  if (name === 'kaya_update_task') {
    const f = await findOpenTask(env, args.task);
    if (f.none) return fail(`No open task matches "${args.task}".`);
    if (f.many) return fail(`Several open tasks match "${args.task}" - pass the id of the right one:\n` + f.many.slice(0, 10).map((r) => `- ${r.title || 'Untitled'} (id: ${r.id})`).join('\n'));
    const body = {}; const props = {};
    const newTitle = args.title != null ? String(args.title).trim() : '';
    if (newTitle) body.title = newTitle;
    if (args.priority) { const pr = PRIO_IN[String(args.priority).toLowerCase()]; if (pr) props.priority = pr; }
    if (isDay(args.due)) props.due = args.due;
    let spaceNote = '';
    if (args.space) { const sp = await resolveSpace(env, args.space); if (sp) props.area = sp.id; else spaceNote = ` (no Space called "${args.space}", so that was left alone)`; }
    if (Object.keys(props).length) body.props = props;
    if (!('title' in body) && !body.props) return fail('Nothing to change - pass a new title, priority, space or due date.');
    const res = await deps.updateBlock(internalReq(body), env, f.task.id);
    if (!res.ok) return fail('Kaya would not update the task: ' + await resErr(res));
    const bits = [body.title ? 'title' : '', props.priority ? `priority ${PRIO_LABEL[props.priority]}` : '', props.due ? `due ${props.due}` : '', props.area ? 'Space' : ''].filter(Boolean).join(', ');
    return text(`Updated "${newTitle || f.task.title || 'the task'}"${bits ? ` - ${bits}` : ''}${spaceNote}.`);
  }

  if (name === 'kaya_read_card') {
    const f = await findCard(env, args.card);
    if (f.none) return fail(`No note or table in Kaya matches "${args.card}".`);
    if (f.many) return fail(`Several cards match "${args.card}" - pass the id of the right one:\n` + cardList(f.many));
    const c = f.card;
    const title = c.title || 'Untitled';
    if (c.kind === 'note') {
      const b = (c.body != null && String(c.body).length) ? String(c.body) : '(no body text)';
      return text(`Note: ${title} (id: ${c.id})\n\n${b}`);
    }
    // A table: columns live on the table's props, each row is a child block whose
    // props.values maps column id -> cell value. Render as a simple pipe table.
    let props = {}; try { props = c.props ? JSON.parse(c.props) : {}; } catch {}
    const cols = Array.isArray(props.columns) ? props.columns : [];
    const { results: rr } = await env.DB.prepare("SELECT props FROM blocks WHERE kind = 'row' AND parent_id = ? AND user_id = ? AND archived = 0 ORDER BY position").bind(c.id, env.uid).all().catch(() => ({ results: [] }));
    const rowRows = rr || [];
    if (!cols.length && !rowRows.length) return text(`Table: ${title} (id: ${c.id})\n\n(empty table)`);
    const shown = rowRows.slice(0, 60);
    // Number each row (1-based) so kaya_table_edit_row / kaya_table_delete_row can
    // name one, and show each column's type so edits use the right value shape.
    const bodyRows = shown.map((r, i) => { let rp = {}; try { rp = r.props ? JSON.parse(r.props) : {}; } catch {} const vals = rp.values || {}; return `${i + 1} | ` + cols.map((col) => cellText(vals[col.id])).join(' | '); });
    const legend = cols.length ? `Columns: ${cols.map((col) => `${col.name || '(unnamed)'} [${colTypeLabel(col.type)}]`).join(', ')}` : '';
    const head = cols.length ? ['# | ' + cols.map((col) => col.name || '').join(' | '), ['---', ...cols.map(() => '---')].join(' | ')] : [];
    const more = rowRows.length > shown.length ? `\n…and ${rowRows.length - shown.length} more rows.` : '';
    const tip = '\n\nChange it with kaya_table_add_row, kaya_table_edit_row or kaya_table_delete_row (use the row numbers above), and kaya_table_add_column / kaya_table_edit_column.';
    return text(`Table: ${title} (id: ${c.id}) - ${rowRows.length} row${rowRows.length === 1 ? '' : 's'}\n${legend ? `\n${legend}\n` : ''}\n` + [...head, ...bodyRows].join('\n') + more + tip);
  }

  if (name === 'kaya_edit_card') {
    const f = await findCard(env, args.card);
    if (f.none) return fail(`No note or table in Kaya matches "${args.card}".`);
    if (f.many) return fail(`Several cards match "${args.card}" - pass the id of the right one:\n` + cardList(f.many));
    const c = f.card;
    const body = {};
    const newTitle = args.title != null ? String(args.title).trim() : '';
    if (newTitle) body.title = newTitle;
    if (args.body != null) {
      if (c.kind !== 'note') return fail(`"${c.title || 'Untitled'}" is a table - use kaya_table_edit_row to change its cells, or kaya_table_add_row / kaya_table_add_column. kaya_edit_card only retitles a table.`);
      const incoming = String(args.body);
      body.body = args.append ? ((c.body ? c.body + '\n' : '') + incoming) : incoming;
    }
    if (!('title' in body) && !('body' in body)) return fail('Nothing to change - pass a new title, or a body for a note.');
    const res = await deps.updateBlock(internalReq(body), env, c.id);
    if (!res.ok) return fail('Kaya would not save the change: ' + await resErr(res));
    const bits = [body.title ? 'title' : '', ('body' in body) ? (args.append ? 'added to the body' : 'body') : ''].filter(Boolean).join(', ');
    return text(`Updated ${cardKind(c.kind).toLowerCase()} "${newTitle || c.title || 'Untitled'}" - ${bits}.`);
  }

  if (name === 'kaya_delete_card') {
    const f = await findCard(env, args.card);
    if (f.none) return fail(`No note or table in Kaya matches "${args.card}".`);
    if (f.many) return fail(`Several cards match "${args.card}" - pass the id of the right one:\n` + cardList(f.many));
    const c = f.card;
    const res = await deps.updateBlock(internalReq({ archived: 1 }), env, c.id);
    if (!res.ok) return fail('Kaya would not remove it: ' + await resErr(res));
    return text(`Archived ${cardKind(c.kind).toLowerCase()} "${c.title || 'Untitled'}" - it's out of your cards now (kept, not permanently erased, so it can be brought back).`);
  }

  if (name === 'kaya_add_event') {
    const title = String(args.title || '').trim();
    if (!title) return fail('An event needs a title.');
    if (args.date != null && String(args.date).trim() && !isDay(args.date)) return fail('The date must look like 2026-12-25.');
    if (args.end_date != null && String(args.end_date).trim() && !isDay(args.end_date)) return fail('The end date must look like 2026-12-25.');
    const body = { title };
    if (isDay(args.date)) body.day = args.date;
    if (args.location != null) body.location = String(args.location);
    const rep = String(args.repeat || '').trim().toLowerCase();
    if (['daily', 'weekdays', 'weekly', 'monthly', 'yearly'].includes(rep)) body.repeat = rep;
    if (args.all_day) {
      body.allDay = true;
      // The tool takes the inclusive last day; createEvent wants the exclusive end.
      if (isDay(args.end_date)) body.end_date = addDayISO(args.end_date);
    } else {
      const sm = parseClock(args.start);
      if (sm == null) return fail('Give a start time like 14:30, or set all_day for a whole-day event.');
      const dur = Number(args.duration);
      body.start_min = sm;
      body.duration = (Number.isFinite(dur) && dur >= 5) ? Math.round(dur) : 60;
    }
    const res = await deps.createEvent(internalReq(body), env);
    if (!res.ok) return fail('Kaya would not add the event: ' + await resErr(res));
    const when = body.allDay ? `all day on ${body.day || 'today'}` : `${hhmm(body.start_min)} on ${body.day || 'today'}`;
    return text(`Added "${title}" - ${when}${body.repeat ? `, repeating ${body.repeat}` : ''}${body.location ? `, at ${body.location}` : ''}.`);
  }

  if (name === 'kaya_edit_event') {
    if (args.date != null && String(args.date).trim() && !isDay(args.date)) return fail('The new date must look like 2026-12-25.');
    const f = await findDayEvent(env, deps, args.on, args.event);
    const onWord = f.day || (isDay(args.on) ? args.on : 'that day');
    if (f.none) return fail(`No event on ${onWord} matches "${args.event}". If it's not today, tell me the day it's on as YYYY-MM-DD (the \`on\` field).`);
    if (f.many) return fail(`Several events on ${onWord} match "${args.event}" - pass the id of the right one:\n` + f.many.slice(0, 10).map((e) => `- ${e.title || '(no title)'} · ${e.allDay ? 'all day' : hhmm(e.start_min)} (id: ${e.id})`).join('\n'));
    const ev = f.event;
    const isAllDay = !!ev.allDay;
    const newTitle = args.title != null ? String(args.title).trim() : '';
    const wantTiming = (args.date != null && String(args.date).trim() !== '') || args.start != null || args.duration != null;
    if (isAllDay && wantTiming) return fail(`"${ev.title || 'That event'}" is an all-day event - I can change its title or place here, but move or re-date an all-day event in Kaya itself.`);
    if (!newTitle && args.location === undefined && !wantTiming) return fail('Nothing to change - pass a new title, time, date or place.');
    const nat = await nativeEventState(env, ev.id);
    const body = {};
    if (newTitle) body.title = newTitle;
    if (args.location !== undefined) body.location = String(args.location || '').trim();
    if (nat) {
      // The native edit path rebuilds the whole event from the body, so send a full,
      // faithful timing (its stored values, with any change applied) or it rejects it.
      if (!body.title) body.title = nat.title || ev.title || '';
      const p = nat.p || {};
      if (p.allDay) {
        body.allDay = true;
        if (isDay(p.date)) body.day = p.date; else if (f.day) body.day = f.day;
        if (isDay(p.end_date)) body.end_date = p.end_date;
      } else {
        body.allDay = false;
        body.day = isDay(args.date) ? args.date : (isDay(p.date) ? p.date : f.day);
        const sm = args.start != null ? parseClock(args.start) : (Number(p.start_min) || 0);
        if (sm == null) return fail('I did not understand that start time - try "14:30".');
        body.start_min = sm;
        const dur = Number(args.duration);
        body.duration = (args.duration != null && Number.isFinite(dur) && dur >= 5) ? Math.round(dur) : (Number(p.duration) || 60);
      }
    } else if (wantTiming) {
      // A Google event: a patch. Changing the time sends the whole timing (the event's
      // current values, with the change applied) since start and end go together.
      body.day = isDay(args.date) ? args.date : f.day;
      const sm = args.start != null ? parseClock(args.start) : (Number(ev.start_min) || 0);
      if (sm == null) return fail('I did not understand that start time - try "14:30".');
      body.start_min = sm;
      const dur = Number(args.duration);
      body.duration = (args.duration != null && Number.isFinite(dur) && dur >= 5) ? Math.round(dur) : (Number(ev.duration) || 60);
    }
    if (!('title' in body) && !('location' in body) && !('day' in body) && !('start_min' in body)) return fail('Nothing to change - pass a new title, time, date or place.');
    const res = await deps.updateEvent(internalReq(body), env, ev.id);
    if (!res.ok) return fail('Kaya would not update the event: ' + await resErr(res));
    const bits = [newTitle ? 'title' : '', (args.start != null || args.duration != null) ? `time ${hhmm(body.start_min)}` : '', isDay(args.date) ? `date ${args.date}` : '', (args.location !== undefined) ? 'place' : ''].filter(Boolean).join(', ');
    return text(`Updated "${newTitle || ev.title || 'the event'}"${bits ? ` - ${bits}` : ''}.`);
  }

  if (name === 'kaya_table_add_row') {
    const r = await resolveTable(env, args.table);
    if (r.err) return fail(r.err);
    const c = r.table, cols = r.cols;
    if (!cols.length) return fail(`"${c.title || 'Untitled'}" has no columns yet - add one with kaya_table_add_column first.`);
    const cells = (args.cells && typeof args.cells === 'object' && !Array.isArray(args.cells)) ? args.cells : null;
    if (!cells || !Object.keys(cells).length) return fail('Pass cells as an object mapping column name to value, e.g. {"Client":"Acme","Amount":1200}.');
    const { patch, warns, unknown } = await mapCells(env, cols, cells);
    if (!Object.keys(patch).length) return fail(`None of those column names matched "${c.title || 'Untitled'}". Its columns are: ${cols.map((x) => x.name || '(unnamed)').join(', ')}.`);
    const res = await deps.createBlock(internalReq({ kind: 'row', parent_id: c.id, props: { values: patch } }), env);
    if (!res.ok) return fail('Kaya would not add the row: ' + await resErr(res));
    const notes = [unknown.length ? `ignored unknown column${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}` : '', ...warns].filter(Boolean).join('; ');
    return text(`Added a row to "${c.title || 'Untitled'}"${notes ? ` (${notes})` : ''}.`);
  }

  if (name === 'kaya_table_edit_row') {
    const r = await resolveTable(env, args.table);
    if (r.err) return fail(r.err);
    const c = r.table, cols = r.cols;
    const cells = (args.cells && typeof args.cells === 'object' && !Array.isArray(args.cells)) ? args.cells : null;
    if (!cells || !Object.keys(cells).length) return fail('Pass cells as an object mapping column name to the new value.');
    const rows = await tableRows(env, c.id);
    if (!rows.length) return fail(`"${c.title || 'Untitled'}" has no rows yet - add one with kaya_table_add_row.`);
    const fr = findRowIn(rows, cols, args.row, args.match);
    if (fr.need) return fail('Tell me which row: pass row (its number from kaya_read_card) or match (text from the row).');
    if (fr.none) return fail(`No row ${args.row != null ? `number ${args.row}` : `matching "${args.match}"`} - "${c.title || 'Untitled'}" has ${fr.count} row${fr.count === 1 ? '' : 's'}.`);
    if (fr.many) return fail(`Several rows match "${args.match}" (${fr.many.length}) - read the table and pass the row number instead.`);
    const { patch, warns, unknown } = await mapCells(env, cols, cells);
    if (!Object.keys(patch).length) return fail(`None of those column names matched "${c.title || 'Untitled'}". Its columns are: ${cols.map((x) => x.name || '(unnamed)').join(', ')}.`);
    const merged = { ...fr.row.values, ...patch };
    const res = await deps.updateBlock(internalReq({ props: { values: merged } }), env, fr.row.id);
    if (!res.ok) return fail('Kaya would not save the row: ' + await resErr(res));
    const changed = Object.keys(patch).map((id) => (cols.find((x) => x.id === id) || {}).name).filter(Boolean).join(', ');
    const notes = [unknown.length ? `ignored ${unknown.join(', ')}` : '', ...warns].filter(Boolean).join('; ');
    return text(`Updated ${changed || 'the row'} in "${c.title || 'Untitled'}"${notes ? ` (${notes})` : ''}.`);
  }

  if (name === 'kaya_table_delete_row') {
    const r = await resolveTable(env, args.table);
    if (r.err) return fail(r.err);
    const c = r.table, cols = r.cols;
    const rows = await tableRows(env, c.id);
    if (!rows.length) return fail(`"${c.title || 'Untitled'}" has no rows.`);
    const fr = findRowIn(rows, cols, args.row, args.match);
    if (fr.need) return fail('Tell me which row: pass row (its number from kaya_read_card) or match (text from the row).');
    if (fr.none) return fail(`No row ${args.row != null ? `number ${args.row}` : `matching "${args.match}"`} - "${c.title || 'Untitled'}" has ${fr.count} row${fr.count === 1 ? '' : 's'}.`);
    if (fr.many) return fail(`Several rows match "${args.match}" (${fr.many.length}) - read the table and pass the row number instead.`);
    const res = await deps.updateBlock(internalReq({ archived: 1 }), env, fr.row.id);
    if (!res.ok) return fail('Kaya would not remove the row: ' + await resErr(res));
    return text(`Removed a row from "${c.title || 'Untitled'}" (archived - recoverable in Kaya).`);
  }

  if (name === 'kaya_table_add_column') {
    const r = await resolveTable(env, args.table);
    if (r.err) return fail(r.err);
    const c = r.table, cols = r.cols;
    const colName = String(args.name || '').trim();
    if (!colName) return fail('A column needs a name.');
    if (resolveColumn(cols, colName) && String((resolveColumn(cols, colName).name || '')).toLowerCase() === colName.toLowerCase()) return fail(`"${c.title || 'Untitled'}" already has a column called "${colName}".`);
    const type = mcpColType(args.type);
    const col = { id: newColId(), name: colName, type };
    if (type === 'select' && Array.isArray(args.options)) col.options = args.options.map((o) => String(o)).filter(Boolean);
    const res = await deps.updateBlock(internalReq({ props: { columns: [...cols, col] } }), env, c.id);
    if (!res.ok) return fail('Kaya would not add the column: ' + await resErr(res));
    return text(`Added column "${colName}" (${colTypeLabel(type)}) to "${c.title || 'Untitled'}".`);
  }

  if (name === 'kaya_table_edit_column') {
    const r = await resolveTable(env, args.table);
    if (r.err) return fail(r.err);
    const c = r.table, cols = r.cols;
    const col = resolveColumn(cols, args.column);
    if (!col) return fail(`No column called "${args.column}" in "${c.title || 'Untitled'}". Its columns are: ${cols.map((x) => x.name || '(unnamed)').join(', ') || '(none)'}.`);
    if (args.remove) {
      const res = await deps.updateBlock(internalReq({ props: { columns: cols.filter((x) => x.id !== col.id) } }), env, c.id);
      if (!res.ok) return fail('Kaya would not remove the column: ' + await resErr(res));
      return text(`Removed column "${col.name || '(unnamed)'}" from "${c.title || 'Untitled'}".`);
    }
    const updated = { ...col }; const changed = [];
    if (args.name != null && String(args.name).trim()) { updated.name = String(args.name).trim(); changed.push('name'); }
    if (args.type != null && String(args.type).trim()) { updated.type = mcpColType(args.type); changed.push('type'); }
    if (Array.isArray(args.options)) { updated.options = args.options.map((o) => String(o)).filter(Boolean); changed.push('options'); }
    if (!changed.length) return fail('Nothing to change - pass name, type, options, or remove true.');
    const res = await deps.updateBlock(internalReq({ props: { columns: cols.map((x) => (x.id === col.id ? updated : x)) } }), env, c.id);
    if (!res.ok) return fail('Kaya would not change the column: ' + await resErr(res));
    return text(`Updated column "${updated.name || '(unnamed)'}" in "${c.title || 'Untitled'}" (${changed.join(', ')}).`);
  }

  return fail(`Unknown tool: ${name}`);
}
