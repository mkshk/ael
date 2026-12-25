// A separate app for computer use to act on in tests/e2e/computer.spec.ts: an invoice form. Every DOM
// event it sees goes to TARGET_DIR/events.log (one JSON object a line), so the test reads what the
// helper's real X11 input did. It stays on top (the test's clicks in AEL go through DevTools, not X11),
// exposes its accessibility tree as an app with a screen reader would, and focuses itself when the test
// writes TARGET_DIR/focus.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const dir = process.env.TARGET_DIR;
const events = path.join(dir, 'events.log');
fs.writeFileSync(events, '');

app.whenReady().then(async () => {
  app.setAccessibilitySupportEnabled(true);
  const win = new BrowserWindow({ x: 40, y: 90, width: 900, height: 600, title: 'Invoice editor', alwaysOnTop: true, webPreferences: { sandbox: true } });
  win.webContents.on('console-message', (event) => {
    const text = String(event.message);
    if (text.startsWith('EV ')) fs.appendFileSync(events, `${text.slice(3)}\n`);
  });
  await win.loadFile(path.join(__dirname, 'ui.html'));
  await win.webContents.executeJavaScript(`
    for (const type of ['click', 'input', 'keydown'])
      document.addEventListener(type, (e) => console.log('EV ' + JSON.stringify({ type, id: e.target.id || e.target.tagName,
        trusted: e.isTrusted, key: e.key, value: e.target.value })), true);
    document.getElementById('f-email').focus();
  `);
  win.focus();
  setInterval(() => {
    const request = path.join(dir, 'focus');
    if (!fs.existsSync(request)) return;
    fs.rmSync(request, { force: true });
    win.show();
    win.focus();
    win.webContents.focus();
  }, 100);
  fs.writeFileSync(path.join(dir, 'ready'), String(process.pid));
});
