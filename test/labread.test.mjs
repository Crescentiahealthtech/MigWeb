// The lab report reader (src/labread.js, POST /api/lab-read): no Gemini and no
// Supabase here, the caller's session and Gemini are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { labRead, cleanRead, geminiConfig, allow, resetLimits, LAB_READ, PROMPT } from '../src/labread.js';

const FILE = new Uint8Array(2048).map((_, i) => (i * 7 + 3) % 256);
const FILE_B64 = Buffer.from(FILE).toString('base64');
const DESK = { username: 'desk1', role: 'nurse', permissions: ['emr.write'], actor: { username: 'desk1', role: 'nurse', doctorId: '' } };

const upload = (headers = {}, body = FILE, type = 'image/jpeg') => new Request('https://migweb.example/api/lab-read', {
  method: 'POST', body, headers: { 'content-type': type, 'x-session-token': 'tok', 'x-patient-id': 'p-001', ...headers }
});
const gemini = (obj, status = 200) => new Response(JSON.stringify(status === 200
  ? { candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }], usageMetadata: { promptTokenCount: 700, candidatesTokenCount: 400 } }
  : { error: { message: 'x' } }), { status });
const READ = { lab: 'Metro Labs', reportDate: '2026-12-08', tests: [
  { test: 'Complete Blood Count', parameter: 'Haemoglobin', value: '8.2', unit: 'g/dL', range: '13.0 - 17.0', flag: 'l' },
  { test: 'Complete Blood Count', parameter: 'WBC', value: '9100', unit: '/cumm', range: '4000 - 11000', flag: '' },
  { test: 'x', parameter: '', value: '5' }, { test: 'x', parameter: 'Blank', value: '' }] };

function deps(over = {}) {
  const calls = { audit: [], fetch: [] };
  return { calls, who: async (t) => (t === 'tok' ? DESK : null), audit: async (w, d) => { calls.audit.push([w, d]); },
           fetch: async (url, init) => { calls.fetch.push([url, JSON.parse(init.body)]); return gemini(READ); }, ...over };
}
const env = (more = {}) => ({ GEMINI_API_KEY: 'k', ...more });
const run = (req, d = deps(), e = env()) => labRead(req, e, d);

test.beforeEach(() => resetLimits());

test('off without a key; the session is required; the right permission is required', async () => {
  assert.equal((await run(upload(), deps(), {})).status, 503);
  assert.equal((await run(upload({ 'x-session-token': 'nope' }))).status, 401);
  assert.equal((await run(upload({ 'x-session-token': '' }))).status, 401);
  // Reception holds patient.register but may not enter a report (External_Lab.gs would refuse its Save).
  for (const permissions of [['dashboard.read'], ['patient.register', 'patient.write', 'billing.write'], []]) {
    const d = deps({ who: async () => ({ username: 'x', permissions }) });
    assert.equal((await run(upload(), d)).status, 403);
    assert.equal(d.calls.fetch.length, 0);
    assert.equal(d.calls.audit.length, 0);
  }
  for (const p of ['emr.write', 'ward.write', 'lab.result']) {
    assert.equal((await run(upload(), deps({ who: async () => ({ username: 'x', permissions: [p] }) }))).status, 200, p);
  }
});

test('refuses other file types, empty files and files over 6 MB, before calling Gemini', async () => {
  const d = deps();
  assert.equal((await run(upload({}, FILE, 'text/html'), d)).status, 415);
  assert.equal((await run(upload({}, new Uint8Array(0)), d)).status, 400);
  assert.equal((await run(upload({ 'content-length': String(LAB_READ.MAX_BYTES + 1) }), d)).status, 413);
  assert.equal((await run(upload({}, new Uint8Array(LAB_READ.MAX_BYTES + 1)), d)).status, 413);
  assert.equal(d.calls.fetch.length, 0);
});

test('a Gemini reply is cleaned: flags H/L only, rows without a name or value dropped', async () => {
  const d = deps();
  const r = await run(upload(), d);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { success: true, lab: 'Metro Labs', reportDate: '2026-12-08', tests: [
    { test: 'Complete Blood Count', parameter: 'Haemoglobin', value: '8.2', unit: 'g/dL', range: '13.0 - 17.0', flag: 'L' },
    { test: 'Complete Blood Count', parameter: 'WBC', value: '9100', unit: '/cumm', range: '4000 - 11000', flag: '' }] });
  const [url, sent] = d.calls.fetch[0];
  assert.match(url, /gemini-2\.5-flash-lite:generateContent$/);
  assert.equal(sent.contents[0].parts[0].inline_data.data, FILE_B64);
  assert.equal(sent.contents[0].parts[1].text, PROMPT);
  assert.equal(sent.generationConfig.temperature, 0);
  assert.equal(sent.generationConfig.thinkingConfig.thinkingBudget, 0);
  assert.equal(sent.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_MEDIUM');
  assert.equal(sent.generationConfig.maxOutputTokens, 4000);
});

test('an odd date or flag, long text and a non-object are made safe', () => {
  assert.deepEqual(cleanRead(null), { lab: '', reportDate: '', tests: [] });
  const r = cleanRead({ lab: 'L'.repeat(500), reportDate: '08/12/2026', tests: [null, { parameter: 'P', value: 'V', flag: 'HH' }, 'x'] });
  assert.equal(r.lab.length, 120);
  assert.equal(r.reportDate, '');
  assert.deepEqual(r.tests, [{ test: '', parameter: 'P', value: 'V', unit: '', range: '', flag: '' }]);
});

test('model settings: 2.5 thinking budget, 3.x thinking level, plain drops both', () => {
  assert.equal(geminiConfig('gemini-2.5-flash-lite').thinkingConfig.thinkingBudget, 0);
  assert.equal(geminiConfig('gemini-3-flash').thinkingConfig.thinkingLevel, 'minimal');
  const p = geminiConfig('gemini-2.5-flash-lite', true);
  assert.equal(p.thinkingConfig, undefined);
  assert.equal(p.mediaResolution, undefined);
  assert.equal(p.responseMimeType, 'application/json');
});

test('LAB_AI_MODEL chooses the model', async () => {
  const d = deps();
  await run(upload(), d, env({ LAB_AI_MODEL: 'gemini-3-flash' }));
  assert.match(d.calls.fetch[0][0], /gemini-3-flash:generateContent$/);
});

test('one retry on 503; a second 503 is reported busy', async () => {
  let n = 0;
  const once = deps({ fetch: async () => (++n === 1 ? gemini({}, 503) : gemini(READ)) });
  assert.equal((await run(upload(), once)).status, 200);
  assert.equal(n, 2);
  n = 0;
  const twice = deps({ fetch: async () => { n++; return gemini({}, 503); } });
  const r = await run(upload(), twice);
  assert.equal(r.status, 503);
  assert.equal(n, 2);
});

test('429 gives the allowance message; other failures a plain one', async () => {
  const r429 = await run(upload(), deps({ fetch: async () => gemini({}, 429) }));
  assert.equal(r429.status, 429);
  assert.match(r429.body.message, /allowance/);
  const r500 = await run(upload(), deps({ fetch: async () => gemini({}, 500) }));
  assert.equal(r500.status, 502);
});

test('a 400 is retried once with the plainer settings', async () => {
  const sent = [];
  const d = deps({ fetch: async (u, init) => { sent.push(JSON.parse(init.body).generationConfig); return sent.length === 1 ? gemini({}, 400) : gemini(READ); } });
  assert.equal((await run(upload(), d)).status, 200);
  assert.ok(sent[0].thinkingConfig && !sent[1].thinkingConfig);
});

test('a reader that never answers is cut off after the timeout', async () => {
  const saved = LAB_READ.TIMEOUT_MS;
  LAB_READ.TIMEOUT_MS = 30;
  try {
    const d = deps({ fetch: (u, init) => new Promise((ok, no) => init.signal.addEventListener('abort', () => no(new Error('aborted')))) });
    assert.equal((await run(upload(), d)).status, 504);
  } finally { LAB_READ.TIMEOUT_MS = saved; }
});

test('garbled or empty replies are errors, not values', async () => {
  const bad = new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'not json' }] } }] }), { status: 200 });
  assert.equal((await run(upload(), deps({ fetch: async () => bad }))).status, 502);
  const none = new Response(JSON.stringify({ candidates: [{ finishReason: 'SAFETY' }] }), { status: 200 });
  const r = await run(upload(), deps({ fetch: async () => none }));
  assert.equal(r.status, 502);
  assert.match(r.body.message, /SAFETY/);
});

test('30 reads an hour per person, then a refusal; others are not held up', () => {
  const now = Date.now();
  for (let i = 0; i < LAB_READ.PER_HOUR; i++) assert.equal(allow('desk1', now + i), true);
  assert.equal(allow('desk1', now + 100), false);
  assert.equal(allow('desk2', now + 100), true);
  assert.equal(allow('desk1', now + 3600001 + 100), true);
});

test('the file is not echoed, logged or audited: only counts', async () => {
  const logs = [];
  const keep = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = (...a) => logs.push(a.map(String).join(' '));
  let r, d;
  try {
    d = deps();
    r = await run(upload(), d);
    await run(upload(), deps({ fetch: async () => gemini({}, 500) }));
  } finally { Object.assign(console, keep); }
  const everything = JSON.stringify(r.body) + logs.join('\n') + JSON.stringify(d.calls.audit);
  assert.ok(!everything.includes(FILE_B64.slice(0, 60)));
  assert.deepEqual(d.calls.audit[0][1], { patientId: 'P-001', values: 2, source: 'PHOTO_AI', kind: 'photo' });
  assert.ok(logs.some((l) => /lab-read/.test(l) && /"rows":2/.test(l) && /"in":700/.test(l)));
});

test('no audit entry, no answer', async () => {
  const d = deps({ audit: async () => { throw new Error('down'); } });
  await assert.rejects(run(upload(), d), /down/);
});

test('PDFs are accepted and sent as PDFs', async () => {
  const d = deps();
  assert.equal((await run(upload({}, FILE, 'application/pdf'), d)).status, 200);
  assert.equal(d.calls.fetch[0][1].contents[0].parts[0].inline_data.mime_type, 'application/pdf');
  assert.equal(d.calls.audit[0][1].kind, 'pdf');
});

test('the Worker route: POST only, and off (503) until GEMINI_API_KEY is set', async () => {
  const wenv = { SUPABASE_URL: 'https://x.supabase.co', FIREBASE_PROJECT_ID: 'cresrxdemo', ASSETS: { fetch: () => new Response('asset') } };
  const r = await worker.fetch(upload(), wenv);
  assert.equal(r.status, 503);
  assert.equal((await r.json()).success, false);
  const g = await worker.fetch(new Request('https://migweb.example/api/lab-read'), wenv);
  assert.equal(g.status, 404);
});
