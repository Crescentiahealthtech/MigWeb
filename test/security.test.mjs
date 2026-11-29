// The Worker's own protections: cross-site calls, the headers on every
// answer, and the key that lets only this Worker ask Apps Script to flush.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { withFlush, withDrain, setProxyKey } from '../src/app.js';

const EXEC = 'https://script.google.com/macros/s/AKfyc-test/exec';
const env = (more = {}) => ({ APP_EXEC_URL: EXEC, SUPABASE_URL: 'https://x.supabase.co', EDGE_OFF: 'all',
  ASSETS: { fetch: () => new Response('asset') }, ...more });
const ctx = { waitUntil() {} };
const post = (headers, body = '{"fn":"getAppBuild","args":[]}') =>
  new Request('https://safa.example/rpc', { method: 'POST', headers, body });

test('another site cannot call /rpc: Origin, Sec-Fetch-Site, or a form post', async () => {
  const sent = [];
  globalThis.fetch = async (u, o) => { sent.push(o); return new Response('{"ok":true,"v":1}', { headers: { 'Content-Type': 'application/json' } }); };
  assert.equal((await worker.fetch(post({ 'Content-Type': 'application/json', Origin: 'https://evil.example' }), env(), ctx)).status, 403);
  assert.equal((await worker.fetch(post({ 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' }), env(), ctx)).status, 403);
  assert.equal((await worker.fetch(post({ 'Content-Type': 'text/plain' }), env(), ctx)).status, 415);
  assert.equal(sent.length, 0);
  const ok = await worker.fetch(post({ 'Content-Type': 'application/json', Origin: 'https://safa.example', 'Sec-Fetch-Site': 'same-origin' }), env(), ctx);
  assert.equal(ok.status, 200);
  assert.equal(sent.length, 1);
});

test('every answer carries HSTS, no framing, and nosniff', async () => {
  for (const path of ['/api/health', '/rpc']) {
    const r = await worker.fetch(new Request('https://safa.example' + path), env(), ctx);
    assert.match(r.headers.get('Strict-Transport-Security') || '', /max-age=31536000/);
    assert.match(r.headers.get('Content-Security-Policy') || '', /frame-ancestors 'none'/);
    assert.equal(r.headers.get('X-Frame-Options'), 'DENY');
    assert.equal(r.headers.get('X-Content-Type-Options'), 'nosniff');
  }
});

test('flush and drain carry PROXY_KEY when it is set, and nothing when not', () => {
  const dec = (b) => new TextDecoder().decode(b);
  const body = new TextEncoder().encode('{"fn":"x","args":[]}');
  setProxyKey({});
  assert.equal(dec(withDrain(body)), '{"fn":"x","args":[],"drain":true}');
  setProxyKey({ PROXY_KEY: 'k1' });
  assert.equal(dec(withDrain(body)), '{"fn":"x","args":[],"drain":true,"px":"k1"}');
  assert.equal(JSON.parse(dec(withFlush(body, ['Patients']))).px, 'k1');
  setProxyKey({});
});
