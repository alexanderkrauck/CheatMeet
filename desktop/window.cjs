const path = require('node:path');
const { BrowserWindow, dialog, shell } = require('electron');
const { appPage, displayCaptureGrant } = require('./capture-policy.cjs');
const { browserSignIn, exchangeDesktopCode } = require('./browser-sign-in.cjs');

function createDesktopWindow(origin) {
  const win = new BrowserWindow({
    title: 'CheatMeet',
    width: 1240,
    height: 840,
    minWidth: 560,
    minHeight: 480,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      partition: 'persist:cheatmeet-desktop',
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webviewTag: false,
      navigateOnDragDrop: false,
      backgroundThrottling: false,
    },
  });
  const view = win.webContents;
  const session = view.session;
  // Only this top-level app can request recording. Identity-provider popups
  // must not run in the desktop renderer; sign-in belongs in the browser.
  const guardNavigation = (event, url) => {
    if (!appPage(origin, url)) event.preventDefault();
  };
  view.on('will-navigate', guardNavigation);
  view.on('will-redirect', guardNavigation);
  view.on('will-attach-webview', event => event.preventDefault());
  view.setWindowOpenHandler(() => ({ action: 'deny' }));

  const fromApp = (event, route) => event.sender === view && event.senderFrame === view.mainFrame &&
    appPage(origin, event.senderFrame?.url, route);
  const cancelled = { error: 'Die Anmeldung wurde abgebrochen.' };
  let signingIn;
  const cancelSignIn = () => {
    const attempt = signingIn;
    signingIn = undefined;
    attempt?.abort();
  };
  view.on('did-start-navigation', details => {
    if (details.isMainFrame) cancelSignIn();
  });
  view.on('render-process-gone', cancelSignIn);
  view.once('destroyed', cancelSignIn);
  view.ipc.handle('cheatmeet:desktop-sign-in', async event => {
    if (!fromApp(event, '/') || !win.isFocused() || signingIn)
      return { error: 'Starte die Anmeldung im CheatMeet-Fenster.' };
    const attempt = new AbortController();
    signingIn = attempt;
    try {
      const session = await browserSignIn(origin, url => shell.openExternal(url),
        (id, code, verifier, signal) => exchangeDesktopCode(origin, id, code, verifier, signal), attempt.signal);
      if (signingIn === attempt && !view.isDestroyed() && fromApp(event, '/')) return { session };
      return cancelled;
    } catch (error) {
      if (signingIn !== attempt) return cancelled;
      return { error: error.message || 'Die Desktop-Anmeldung konnte nicht gestartet werden.' };
    } finally {
      if (signingIn === attempt) signingIn = undefined;
    }
  });
  view.ipc.handle('cheatmeet:desktop-cancel-sign-in', event => {
    if (fromApp(event, '/')) cancelSignIn();
  });
  view.ipc.handle('cheatmeet:desktop-open-settings', async event => {
    if (!fromApp(event) || !win.isFocused()) return false;
    try { await shell.openExternal(`${origin}/settings`); return true; }
    catch { return false; }
  });

  const permissionAllowed = (contents, permission, details, mediaAudio) => {
    const url = details.requestingUrl || contents?.getURL();
    if (contents !== view || !details.isMainFrame || !appPage(origin, url)) return false;
    if (permission === 'persistent-storage' || permission === 'clipboard-sanitized-write') return true;
    if (!appPage(origin, url, '/record')) return false;
    return permission === 'display-capture' || (permission === 'media' && mediaAudio);
  };
  session.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    appPage(origin, requestingOrigin) && permissionAllowed(contents, permission, details, details.mediaType === 'audio'));
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(permissionAllowed(contents, permission, details,
      details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio'));
  });
  session.setDisplayMediaRequestHandler((request, reply) => {
    reply(win.isFocused() && (process.platform === 'darwin' || process.platform === 'win32')
      ? displayCaptureGrant(origin, view.mainFrame, request)
      : null);
  });
  view.on('will-prevent-unload', () => {
    // Not calling preventDefault here honours the renderer's existing guard.
    void dialog.showMessageBox(win, {
      type: 'info',
      title: 'CheatMeet',
      message: 'Schließe zuerst die laufende Aufnahme oder das Speichern ab.',
      buttons: ['OK'],
    });
  });
  return win;
}

module.exports = { createDesktopWindow };
