const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash, randomBytes } = require('node:crypto');
const { browserSignIn } = require('./browser-sign-in.cjs');

const origin = 'https://cheatmeet.ai.studio';
const code = () => randomBytes(32).toString('base64url');

function start(onExchange, signal) {
  let opened;
  let challenge;
  const attempt = code();
  const browser = new Promise(resolve => { opened = resolve; });
  const result = browserSignIn(origin, async address => opened(new URL(address)), onExchange, signal,
    async received => { challenge = received; return attempt; });
  return { browser, result, attempt, registeredChallenge: () => challenge };
}

function callback(approval, fields) {
  const url = new URL(`http://127.0.0.1:${approval.searchParams.get('port')}/desktop-auth`);
  url.search = new URLSearchParams({ state: approval.searchParams.get('state'), ...fields });
  return fetch(url);
}

test('an unrelated callback cannot complete browser sign-in', async () => {
  const approvalCode = code();
  let verifier;
  const { browser, result, attempt, registeredChallenge } = start(async (attemptId, received, proof) => {
    assert.equal(attemptId, attempt);
    assert.equal(received, approvalCode);
    verifier = proof;
    return 'synthetic-token';
  });
  const approval = await browser;
  assert.equal(approval.origin, origin);
  assert.equal(approval.pathname, '/desktop/approve');
  assert.equal((await callback(approval, { state: code(), code: approvalCode })).status, 400);
  assert.equal(verifier, undefined);
  assert.equal((await callback(approval, { code: approvalCode })).status, 200);
  assert.equal(await result, 'synthetic-token');
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(approval.searchParams.get('attempt'), attempt);
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), registeredChallenge());
  assert(new URLSearchParams(approval.hash.slice(1)).get('key') ===
    createHash('sha256').update(`cheatmeet:desktop-session:v1:${verifier}`).digest('base64url'), 'separate envelope key in fragment');
  assert.equal(approval.searchParams.has('challenge'), false);
  assert.equal(approval.searchParams.has('verifier'), false);
  await assert.rejects(callback(approval, { code: approvalCode }));
});

test('cancelling the installed sign-in closes the listener without exchanging a code', async () => {
  const controller = new AbortController();
  const { browser, result } = start(async () => assert.fail('exchanged after cancellation'), controller.signal);
  const rejected = assert.rejects(result, /abgebrochen/i);
  const approval = await browser;
  controller.abort();
  await rejected;
  await assert.rejects(callback(approval, { code: code() }));
});
