// Lab report reader: a photo or PDF of an outside lab's report → its values.
//
//   POST /api/lab-read   body: the file itself (image/jpeg, image/png,
//                        image/webp or application/pdf, at most MAX_BYTES)
//                        headers: X-Session-Token (the app's session),
//                                 X-Patient-Id (for the audit only)
//                        answer: { success, lab, reportDate, tests:[{test,
//                                 parameter, value, unit, range, flag}] }
//
// The file goes browser → this Worker → Gemini and nowhere else: it is not
// stored, not logged and not echoed back. Only counts are logged. What is read
// is checked by the front desk against the paper (External_Lab_Entry.html)
// before anything is saved, so a wrong reading costs a correction, not a record.
//
// Settings (Cloudflare → Workers → migweb → Variables and Secrets):
//   GEMINI_API_KEY   secret: a paid-tier key (paid keys are not used for training).
//                    Empty = the reader is off; the form says so and takes values by hand.
//   LAB_AI_MODEL     optional; default gemini-2.5-flash-lite

export const LAB_READ = {
  MAX_BYTES: 6 * 1024 * 1024,
  TIMEOUT_MS: 25000,
  PER_HOUR: 30,
  MAX_ROWS: 300,
  MODEL: 'gemini-2.5-flash-lite',
  // Who may read: exactly the people who may enter an outside report (External_Lab.gs
  // EXL_WRITE_PERMS), so a read is never offered to someone whose Save would be refused.
  // Reception holds none of these today (RBAC.gs); see docs/LAB_REPORT_READER.md.
  PERMISSIONS: ['emr.write', 'ward.write', 'lab.result']
};

const MIMES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

export const PROMPT =
  'Indian medical laboratory report. Extract every result row.\n' +
  'lab: laboratory name. reportDate: YYYY-MM-DD (sample or report date).\n' +
  'tests[]: test (panel, e.g. Complete Blood Count), parameter (as printed),\n' +
  'value (as printed, number or text), unit, range (reference range as printed),\n' +
  'flag (H/L if printed). Skip headers, method notes, signatures, comments.\n' +
  'Plain JSON. Empty string if absent.';

export function schema() {
  const str = { type: 'STRING' };
  return {
    type: 'OBJECT',
    properties: {
      lab: str, reportDate: str,
      tests: {
        type: 'ARRAY',
        items: { type: 'OBJECT', properties: { test: str, parameter: str, value: str, unit: str, range: str, flag: str },
                 required: ['parameter', 'value'] }
      }
    },
    required: ['tests']
  };
}

/** JSON only, no thinking, medium image detail, output capped; `plain` leaves out what a model may not take. */
export function geminiConfig(model, plain) {
  const c = { responseMimeType: 'application/json', responseSchema: schema(), temperature: 0, maxOutputTokens: 4000 };
  if (plain) return c;
  c.mediaResolution = 'MEDIA_RESOLUTION_MEDIUM';
  if (/^gemini-2\.5/.test(model)) c.thinkingConfig = { thinkingBudget: 0 };
  else if (/^gemini-3/.test(model)) c.thinkingConfig = { thinkingLevel: 'minimal' };
  return c;
}

const clip = (v, n) => String(v === null || v === undefined ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);

/** The model's JSON, made safe for the form: strings clipped, flags H/L only, empty rows dropped. */
export function cleanRead(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const date = clip(o.reportDate, 10);
  const tests = (Array.isArray(o.tests) ? o.tests : []).slice(0, LAB_READ.MAX_ROWS).map((t) => {
    t = t && typeof t === 'object' ? t : {};
    const flag = clip(t.flag, 4).toUpperCase();
    return { test: clip(t.test, 120), parameter: clip(t.parameter, 120), value: clip(t.value, 60),
             unit: clip(t.unit, 30), range: clip(t.range, 60), flag: flag === 'H' || flag === 'L' ? flag : '' };
  }).filter((t) => t.parameter && t.value);
  return { lab: clip(o.lab, 120), reportDate: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '', tests };
}

/** base64 of bytes, in pieces so a big file does not overflow the call stack. */
export function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// Reads per person per hour, per Worker instance: a stuck camera cannot burn the quota
// (each instance keeps its own count, so the cap is a floor, not an exact limit).
const USED = new Map();
export function allow(who, now = Date.now()) {
  const key = String(who || '');
  const recent = (USED.get(key) || []).filter((t) => t > now - 3600000);
  if (recent.length >= LAB_READ.PER_HOUR) { USED.set(key, recent); return false; }
  recent.push(now);
  USED.set(key, recent);
  if (USED.size > 500) for (const [k, v] of USED) if (!v.some((t) => t > now - 3600000)) USED.delete(k);
  return true;
}
export const resetLimits = () => USED.clear();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Asks Gemini. Returns { ok:true, read, usage } or { ok:false, status, message }.
 * One retry on 503; on 400 once more with the plainer settings. Nothing of the
 * file or of Gemini's error text is kept.
 */
export async function askGemini(env, mime, b64, call = fetch) {
  const model = String(env.LAB_AI_MODEL || LAB_READ.MODEL);
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  const deadline = Date.now() + LAB_READ.TIMEOUT_MS;
  const send = async (plain) => {
    const left = deadline - Date.now();
    if (left <= 0) return { timeout: true };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), left);
    try {
      const res = await call(url, {
        method: 'POST', signal: ctl.signal,
        headers: { 'content-type': 'application/json', 'x-goog-api-key': String(env.GEMINI_API_KEY) },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ inline_data: { mime_type: mime, data: b64 } }, { text: PROMPT }] }],
          generationConfig: geminiConfig(model, plain)
        })
      });
      return { res };
    } catch (e) {
      return { timeout: ctl.signal.aborted };
    } finally { clearTimeout(timer); }
  };

  let plain = false, tried503 = false, got;
  for (;;) {
    got = await send(plain);
    if (got.timeout) return { ok: false, status: 504, message: 'The reader took too long.' };
    if (!got.res) return { ok: false, status: 502, message: 'The reader could not be reached.' };
    const code = got.res.status;
    if (code === 503 && !tried503) { tried503 = true; await got.res.body?.cancel?.().catch(() => {}); await wait(800); continue; }
    if (code === 400 && !plain) { plain = true; await got.res.body?.cancel?.().catch(() => {}); continue; }
    break;
  }
  const code = got.res.status;
  if (code === 429) return { ok: false, status: 429, message: 'The reader\'s allowance is used up for now.' };
  if (code === 503) return { ok: false, status: 503, message: 'The reader is busy.' };
  if (code !== 200) { console.error('lab-read: Gemini answered', code); return { ok: false, status: 502, message: 'The reader could not read this file.' }; }
  let g;
  try { g = await got.res.json(); } catch (e) { return { ok: false, status: 502, message: 'The reader sent an unreadable answer.' }; }
  const cand = (g.candidates || [])[0] || {};
  const text = ((cand.content || {}).parts || []).map((p) => p.text || '').join('');
  if (!text) return { ok: false, status: 502, message: 'The reader returned nothing (' + (cand.finishReason || 'no reason given') + ').' };
  let raw;
  try { raw = JSON.parse(text); } catch (e) { return { ok: false, status: 502, message: 'The reader sent an unreadable answer.' }; }
  const u = g.usageMetadata || {};
  return { ok: true, read: cleanRead(raw), usage: { input: u.promptTokenCount || 0, output: u.candidatesTokenCount || 0 } };
}

/**
 * The handler. `who(token)` gives the session's identity (app.js identity) or null;
 * `audit(who, details)` records the read (awaited: no entry, no read).
 */
export async function labRead(request, env, deps) {
  const t0 = Date.now();
  const out = (body, status = 200) => ({ body, status });
  if (!env.GEMINI_API_KEY) return out({ success: false, message: 'Automatic reading is not set up on this server.' }, 503);

  const token = String(request.headers.get('x-session-token') || '').trim();
  const who = token && token.length <= 200 ? await deps.who(token) : null;
  if (!who) return out({ success: false, message: 'Sign in again.' }, 401);
  if (!LAB_READ.PERMISSIONS.some((p) => (who.permissions || []).includes(p))) {
    return out({ success: false, message: 'Your login may not add lab reports.' }, 403);
  }

  const mime = String(request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!MIMES.includes(mime)) return out({ success: false, message: 'Send a photo (JPEG, PNG, WebP) or a PDF.' }, 415);
  const declared = Number(request.headers.get('content-length'));
  if (declared > LAB_READ.MAX_BYTES) return out({ success: false, message: 'The file is over 6 MB.' }, 413);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length) return out({ success: false, message: 'No file was sent.' }, 400);
  if (bytes.length > LAB_READ.MAX_BYTES) return out({ success: false, message: 'The file is over 6 MB.' }, 413);

  if (!allow(who.username)) return out({ success: false, message: 'Too many reports read this hour. Enter the values by hand, or try later.' }, 429);

  const got = await askGemini(env, mime, toBase64(bytes), deps.fetch || fetch);
  if (!got.ok) return out({ success: false, message: got.message }, got.status);

  const patientId = String(request.headers.get('x-patient-id') || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 40);
  await deps.audit(who, { patientId, values: got.read.tests.length, source: 'PHOTO_AI', kind: mime === 'application/pdf' ? 'pdf' : 'photo' });
  console.log('lab-read', JSON.stringify({ rows: got.read.tests.length, in: got.usage.input, out: got.usage.output, ms: Date.now() - t0 }));
  return out({ success: true, ...got.read });
}
