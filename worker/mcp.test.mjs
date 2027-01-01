// The MCP table tools (kaya_table_*). Run: node worker/mcp.test.mjs
//
// These tools WRITE to Robin's real tables and the live connector is token-gated,
// so they can't be exercised end-to-end from here. This pins the logic that would
// otherwise corrupt data silently: cell coercion by column type, the read-merge a
// cell edit depends on (updateBlock merges props shallowly, so a partial values bag
// would wipe the other cells), 1-based row addressing, and column add/rename/remove.
//
// env.DB and the createBlock/updateBlock deps are mocked over one in-memory block
// store, so a write through a tool is visible to the next read, exactly as D1 would.

import test from 'node:test';
import assert from 'node:assert/strict';
import { callTool } from './mcp.js';

// ---- a tiny in-memory stand-in for D1 + the two block deps ----
function makeEnv(initial) {
  const blocks = initial.map((b) => ({ archived: 0, user_id: 1, position: 0, body: null, parent_id: null, props: null, ...b }));
  const find = (id) => blocks.find((b) => b.id === id);
  const DB = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async all() {
              if (/kind IN \('note','table'\)/.test(sql)) {
                return { results: blocks.filter((b) => (b.kind === 'note' || b.kind === 'table') && !b.archived).map((b) => ({ id: b.id, kind: b.kind, title: b.title, body: b.body, props: b.props })) };
              }
              if (/kind = 'row'/.test(sql)) {
                const parent = args[0];
                return { results: blocks.filter((b) => b.kind === 'row' && b.parent_id === parent && !b.archived).sort((a, c) => a.position - c.position).map((b) => ({ id: b.id, props: b.props, position: b.position })) };
              }
              if (/kind = 'area'/.test(sql)) {
                return { results: blocks.filter((b) => b.kind === 'area' && !b.archived).map((b) => ({ id: b.id, title: b.title })) };
              }
              return { results: [] };
            },
            async first() { return null; },
            async run() { return {}; },
          };
        },
      };
    },
  };
  const deps = {
    async createBlock(request) {
      const b = await request.json();
      const parent = b.parent_id || null;
      const position = Math.max(-1, ...blocks.filter((x) => x.parent_id === parent).map((x) => x.position)) + 1;
      blocks.push({ id: 'new-' + blocks.length, kind: b.kind, parent_id: parent, position, title: b.title ?? null, body: b.body ?? null, props: b.props ? JSON.stringify(b.props) : null, archived: 0, user_id: 1 });
      return { ok: true };
    },
    async updateBlock(request, _env, id) {
      const b = await request.json();
      const row = find(id);
      if (!row) return { ok: false, clone: () => ({ json: async () => ({ error: 'not found' }) }) };
      if ('title' in b) row.title = b.title;
      if ('archived' in b) row.archived = b.archived ? 1 : 0;
      if ('props' in b) { let cur = {}; try { cur = row.props ? JSON.parse(row.props) : {}; } catch {} row.props = JSON.stringify({ ...cur, ...b.props }); }
      return { ok: true };
    },
  };
  return { env: { uid: 1, DB }, deps, blocks, find };
}

const cols = [
  { id: 'c1', name: 'Client', type: 'text' },
  { id: 'c2', name: 'Amount', type: 'currency' },
  { id: 'c3', name: 'Paid', type: 'checkbox' },
];
function seed() {
  return makeEnv([
    { id: 't1', kind: 'table', title: 'Invoices', props: JSON.stringify({ columns: cols }) },
    { id: 'r1', kind: 'row', parent_id: 't1', position: 0, props: JSON.stringify({ values: { c1: 'Globex', c2: 500, c3: false } }) },
    { id: 'r2', kind: 'row', parent_id: 't1', position: 1, props: JSON.stringify({ values: { c1: 'Initech', c2: 750, c3: true } }) },
    { id: 'a1', kind: 'area', title: 'Work' },
    { id: 'n1', kind: 'note', title: 'Journal', body: 'dear diary' },
  ]);
}
const valuesOf = (blocks, id) => JSON.parse(blocks.find((b) => b.id === id).props).values;
const columnsOf = (blocks, id) => JSON.parse(blocks.find((b) => b.id === id).props).columns;

test('add_row coerces by column type and appends', async () => {
  const { env, deps, blocks } = seed();
  const out = await callTool('kaya_table_add_row', { table: 'Invoices', cells: { Client: 'Acme', Amount: '1200', Paid: 'yes' } }, env, deps);
  assert.ok(!out.isError, out.content[0].text);
  const added = blocks.filter((b) => b.kind === 'row' && b.parent_id === 't1').sort((a, c) => a.position - c.position).pop();
  const v = JSON.parse(added.props).values;
  assert.equal(v.c1, 'Acme');
  assert.equal(v.c2, 1200);              // currency -> Number, not the string "1200"
  assert.strictEqual(v.c3, true);        // checkbox "yes" -> boolean true
  assert.equal(added.position, 2);       // appended after the two seeded rows
});

test('add_row reports unknown columns but still writes the known ones', async () => {
  const { env, deps, blocks } = seed();
  const out = await callTool('kaya_table_add_row', { table: 'Invoices', cells: { Client: 'Umbrella', Nope: 'x' } }, env, deps);
  assert.ok(!out.isError);
  assert.match(out.content[0].text, /Nope/);
  const added = blocks.filter((b) => b.kind === 'row' && b.parent_id === 't1').pop();
  assert.equal(JSON.parse(added.props).values.c1, 'Umbrella');
});

test('edit_row by number changes only the named cell (read-merge keeps the rest)', async () => {
  const { env, deps, blocks } = seed();
  const out = await callTool('kaya_table_edit_row', { table: 'Invoices', row: 1, cells: { Amount: 999 } }, env, deps);
  assert.ok(!out.isError, out.content[0].text);
  const v = valuesOf(blocks, 'r1');
  assert.equal(v.c2, 999);
  assert.equal(v.c1, 'Globex');          // untouched
  assert.strictEqual(v.c3, false);       // untouched
});

test('edit_row by match finds the one row', async () => {
  const { env, deps, blocks } = seed();
  const out = await callTool('kaya_table_edit_row', { table: 'Invoices', match: 'Initech', cells: { Paid: 'no' } }, env, deps);
  assert.ok(!out.isError, out.content[0].text);
  assert.strictEqual(valuesOf(blocks, 'r2').c3, false);
});

test('edit_row with an out-of-range number fails clearly', async () => {
  const { env, deps } = seed();
  const out = await callTool('kaya_table_edit_row', { table: 'Invoices', row: 9, cells: { Amount: 1 } }, env, deps);
  assert.ok(out.isError);
  assert.match(out.content[0].text, /2 rows/);
});

test('delete_row archives it', async () => {
  const { env, deps, find } = seed();
  const out = await callTool('kaya_table_delete_row', { table: 'Invoices', row: 2 }, env, deps);
  assert.ok(!out.isError, out.content[0].text);
  assert.equal(find('r2').archived, 1);
});

test('add_column appends a typed column; page maps to area', async () => {
  const { env, deps, blocks } = seed();
  await callTool('kaya_table_add_column', { table: 'Invoices', name: 'Due', type: 'date' }, env, deps);
  await callTool('kaya_table_add_column', { table: 'Invoices', name: 'Space', type: 'page' }, env, deps);
  const cs = columnsOf(blocks, 't1');
  assert.equal(cs.length, 5);
  assert.equal(cs[3].name, 'Due');
  assert.equal(cs[3].type, 'date');
  assert.equal(cs[4].type, 'area');      // "page" stored as the app's 'area'
});

test('add_column refuses a duplicate name', async () => {
  const { env, deps } = seed();
  const out = await callTool('kaya_table_add_column', { table: 'Invoices', name: 'Client' }, env, deps);
  assert.ok(out.isError);
  assert.match(out.content[0].text, /already has a column/);
});

test('a page/area cell resolves a Space name to its id', async () => {
  const { env, deps, blocks } = seed();
  await callTool('kaya_table_add_column', { table: 'Invoices', name: 'Space', type: 'page' }, env, deps);
  const spaceCol = columnsOf(blocks, 't1').find((c) => c.name === 'Space');
  await callTool('kaya_table_add_row', { table: 'Invoices', cells: { Client: 'Wayne', Space: 'Work' } }, env, deps);
  const added = blocks.filter((b) => b.kind === 'row' && b.parent_id === 't1').pop();
  assert.equal(JSON.parse(added.props).values[spaceCol.id], 'a1');   // resolved to the area id
});

test('edit_column renames, and remove deletes', async () => {
  const { env, deps, blocks } = seed();
  await callTool('kaya_table_edit_column', { table: 'Invoices', column: 'Client', name: 'Customer' }, env, deps);
  assert.equal(columnsOf(blocks, 't1')[0].name, 'Customer');
  await callTool('kaya_table_edit_column', { table: 'Invoices', column: 'Paid', remove: true }, env, deps);
  assert.ok(!columnsOf(blocks, 't1').some((c) => c.id === 'c3'));
});

test('table tools refuse a note', async () => {
  const { env, deps } = seed();
  const out = await callTool('kaya_table_add_row', { table: 'Journal', cells: { x: 1 } }, env, deps);
  assert.ok(out.isError);
  assert.match(out.content[0].text, /is a note, not a table/);
});

test('read_card numbers rows and shows column types', async () => {
  const { env, deps } = seed();
  const out = await callTool('kaya_read_card', { card: 'Invoices' }, env, deps);
  assert.ok(!out.isError, out.content[0].text);
  assert.match(out.content[0].text, /Columns: Client \[text\], Amount \[currency\], Paid \[checkbox\]/);
  assert.match(out.content[0].text, /\n1 \| Globex \| 500 \| \n/);   // numbered, false checkbox renders blank
  assert.match(out.content[0].text, /\n2 \| Initech \| 750 \| yes/);
});
