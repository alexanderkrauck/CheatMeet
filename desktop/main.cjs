const { app } = require('electron');
const { createDesktopWindow } = require('./window.cjs');

const origin = 'https://cheatmeet.ai.studio';
let window;
function show() {
  if (!window || window.isDestroyed()) {
    window = createDesktopWindow(origin);
    void window.loadURL(origin).catch(() => {});
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', show);
  app.on('activate', show);
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  void app.whenReady().then(show);
}
