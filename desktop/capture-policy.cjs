function appPage(origin, href, path) {
  try {
    const url = new URL(href);
    return (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.origin === origin && !url.username && !url.password && (!path || url.pathname === path);
  } catch {
    return false;
  }
}

function displayCaptureGrant(origin, mainFrame, request) {
  if (!mainFrame || request.frame !== mainFrame || !appPage(origin, request.securityOrigin) ||
      !request.userGesture || !request.audioRequested || !request.videoRequested ||
      !appPage(origin, mainFrame.url, '/record')) return null;
  // Chromium requires companion video for getDisplayMedia. Select only our
  // own UI frame (not the user's screen), and discard it in capture.ts.
  return { video: mainFrame, audio: 'loopback' };
}

module.exports = { appPage, displayCaptureGrant };
