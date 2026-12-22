import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleLightMessage } from './mail.js';

// The cached "light" body stores re-signable attachment refs, not baked URLs. On a
// cache hit assembleLightMessage() re-mints the links and re-embeds inline cid images,
// producing the SAME object the live fetch returned - the property that makes caching
// attachment-heavy mail safe. A deterministic `sign` stands in for signedAttUrl.
const sign = async (spec) => `https://x/api/mail/attachment?part=${spec.part ?? ''}&idx=${spec.idx ?? ''}&name=${encodeURIComponent(spec.name || '')}`;

test('inline cid image is embedded in the body and dropped from chips', async () => {
  const light = {
    subject: 'Re: long thread', from: { address: 'a@b.c', name: 'A' }, to: [], cc: [],
    date: '2026-12-22T10:00:00.000Z', messageId: '<m1@x>', text: 'hello', invite: null, unsub: false,
    html: '<p>See logo <img src="cid:logo1"></p>',
    attachments: [
      { part: '2', filename: 'logo.png', size: 400000, type: 'image/png', encoding: 'base64', cid: 'logo1' },
      { part: '3', filename: 'report.pdf', size: 90000, type: 'application/pdf', encoding: 'base64', cid: null },
    ],
  };
  const out = await assembleLightMessage(light, 42, sign);
  // The cid image is now a real URL in the body, not a cid: reference.
  assert.ok(!out.html.includes('cid:logo1'), 'cid: placeholder should be gone');
  assert.ok(out.html.includes('part=2'), 'body should point at the signed part URL');
  // Only the non-embedded attachment remains as a chip.
  assert.equal(out.attachments.length, 1);
  assert.equal(out.attachments[0].filename, 'report.pdf');
  assert.ok(out.attachments[0].url.includes('part=3'));
  // Scalar fields carry through untouched, and the uid is the one we re-signed against.
  assert.equal(out.uid, 42);
  assert.equal(out.subject, 'Re: long thread');
  assert.equal(out.text, 'hello');
  assert.equal(out.messageId, '<m1@x>');
});

test('no attachments -> empty chips, body unchanged', async () => {
  const light = { subject: 's', from: null, to: [], cc: [], date: '', messageId: '<m2@x>', text: 't', invite: null, unsub: false, html: '<p>plain</p>', attachments: [] };
  const out = await assembleLightMessage(light, 7, sign);
  assert.equal(out.attachments.length, 0);
  assert.equal(out.html, '<p>plain</p>');
});

test('a cid ref with no matching inline image stays a chip (not embedded)', async () => {
  // Defensive: if the html does not actually reference the cid, the image must remain a
  // downloadable chip rather than silently vanishing.
  const light = {
    subject: 's', from: null, to: [], cc: [], date: '', messageId: '<m3@x>', text: '', invite: null, unsub: false,
    html: '<p>no images here</p>',
    attachments: [{ part: '2', filename: 'pic.jpg', size: 10, type: 'image/jpeg', encoding: 'base64', cid: 'ghost' }],
  };
  const out = await assembleLightMessage(light, 1, sign);
  assert.equal(out.attachments.length, 1);
  assert.equal(out.attachments[0].filename, 'pic.jpg');
});
