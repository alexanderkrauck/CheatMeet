const assert = require('node:assert/strict');
const { test } = require('node:test');
const { appPage, displayCaptureGrant } = require('./capture-policy.cjs');

const origin = 'https://cheatmeet.ai.studio';
const mainFrame = { url: `${origin}/record?draft=owned` };
const request = {
  frame: mainFrame, securityOrigin: origin, userGesture: true,
  videoRequested: true, audioRequested: true,
};

test('grants system audio and only the app frame after a deliberate start', () => {
  assert.deepEqual(displayCaptureGrant(origin, mainFrame, request), { video: mainFrame, audio: 'loopback' });
});

test('accepts the origin URL serialized by Electron with a trailing slash', () => {
  assert.deepEqual(displayCaptureGrant(origin, mainFrame, { ...request, securityOrigin: `${origin}/` }),
    { video: mainFrame, audio: 'loopback' });
});

test('does not grant display capture without the exact app recording frame and a click', () => {
  for (const patch of [
    { userGesture: false }, { audioRequested: false }, { videoRequested: false },
    { frame: { ...mainFrame } }, { frame: null }, { securityOrigin: 'https://outside.invalid' },
  ]) assert.equal(displayCaptureGrant(origin, mainFrame, { ...request, ...patch }), null);
  const settings = { url: `${origin}/settings` };
  assert.equal(displayCaptureGrant(origin, settings, { ...request, frame: settings }), null);
});

test('does not treat blob URLs as directly hosted app pages', () => {
  assert.equal(appPage(origin, `blob:${origin}/temporary-document`), false);
});
