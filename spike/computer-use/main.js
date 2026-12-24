// Spike: computer use from the Electron main process with a Python helper (hands.py).
// Writes results.json and screen.png next to this file. Run: electron main.js [python]
const { app, BrowserWindow, desktopCapturer, globalShortcut, screen } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const out = { platform: process.platform, arch: process.arch, electron: process.versions.electron, steps: {} };
const python = process.argv.find((a, i) => i > 1 && /python/i.test(a)) || (process.platform === 'win32' ? 'python' : 'python3');
const events = [];
let shortcutFired = 0;

function note(name, value) {
  out.steps[name] = value;
  console.log(`[spike] ${name}: ${JSON.stringify(value).slice(0, 400)}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function helper() {
  const child = spawn(python, ['-I', path.join(__dirname, 'hands.py')], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const lines = readline.createInterface({ input: child.stdout });
  const waiting = [];
  lines.on('line', (line) => waiting.shift()?.(JSON.parse(line)));
  const ask = (req) =>
    new Promise((resolve) => {
      waiting.push(resolve);
      child.stdin.write(JSON.stringify(req) + '\n');
    });
  return { child, ask };
}

const finish = (code) => {
  fs.writeFileSync(path.join(__dirname, 'results.json'), JSON.stringify(out, null, 1));
  app.exit(code);
};
setTimeout(() => { note('fatal', 'watchdog: the spike did not finish in 150 s'); finish(2); }, 150_000);
app.whenReady().then(async () => {
  try {
    app.setAccessibilitySupportEnabled(true);
    const display = screen.getPrimaryDisplay();
    note('display', { bounds: display.bounds, scaleFactor: display.scaleFactor, size: display.size });

    // the window the helper acts on: it records what reaches the page
    const target = new BrowserWindow({ x: 60, y: 60, width: 1100, height: 700, show: true, title: 'Spike target', webPreferences: { sandbox: true } });
    target.webContents.on('console-message', (...args) => {
      const message = typeof args[0] === 'object' && args[0].message !== undefined ? args[0].message : args[2];
      if (typeof message === 'string' && message.startsWith('EV ')) events.push(JSON.parse(message.slice(3)));
    });
    const inputs = [];
    target.webContents.on('input-event', (_e, input) => {
      if (['mouseDown', 'keyDown', 'char'].includes(input.type)) inputs.push(input.type);
    });
    await target.loadFile(path.join(__dirname, 'ui.html'));
    await target.webContents.executeJavaScript(`
      for (const t of ['click', 'keydown', 'input', 'wheel']) document.addEventListener(t, (e) => console.log('EV ' + JSON.stringify({ t, id: e.target.id || e.target.tagName, trusted: e.isTrusted, key: e.key, value: e.target.value, x: e.screenX, y: e.screenY })), true);
      document.body.style.height = '3000px'; 0`);
    target.focus();
    await sleep(800);

    // the overlay: four edge strips and a banner, so it needs no transparency (Xvfb has no compositor)
    // and covers none of the content; click-through, never focused, kept out of screenshots where the OS can
    const B = 6;
    const { x: dx, y: dy, width: dw, height: dh } = display.bounds;
    const strips = [
      { x: dx, y: dy, width: dw, height: B }, { x: dx, y: dy + dh - B, width: dw, height: B },
      { x: dx, y: dy, width: B, height: dh }, { x: dx + dw - B, y: dy, width: B, height: dh },
      { x: dx + Math.round(dw / 2) - 160, y: dy + B, width: 320, height: 28, banner: true },
    ];
    const overlays = [];
    for (const r of strips) {
      const w = new BrowserWindow({ x: r.x, y: r.y, width: r.width, height: r.height, frame: false, focusable: false, skipTaskbar: true,
        hasShadow: false, alwaysOnTop: true, resizable: false, movable: false, show: false, backgroundColor: '#ff0000', webPreferences: { sandbox: true } });
      w.setAlwaysOnTop(true, 'screen-saver');
      w.setIgnoreMouseEvents(!r.banner);
      w.setContentProtection(true);
      w.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
      if (r.banner) await w.loadURL('data:text/html,' + encodeURIComponent('<body style="margin:0;background:red;color:white;font:13px sans-serif;display:flex;align-items:center;justify-content:center;height:100vh">AEL is controlling your computer · Stop</body>'));
      w.showInactive();
      overlays.push(w);
    }
    await sleep(500);
    note('overlay', { visible: overlays.every((w) => w.isVisible()), focused: overlays.some((w) => w.isFocused()), targetFocused: target.isFocused() });

    const combo = 'Control+Alt+Shift+K';
    note('shortcut_registered', globalShortcut.register(combo, () => (shortcutFired += 1)));

    // screenshot
    const t0 = Date.now();
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: display.size.width * display.scaleFactor, height: display.size.height * display.scaleFactor } });
      const shot = sources[0]?.thumbnail;
      if (!shot || shot.isEmpty()) note('screenshot', { ok: false, sources: sources.length });
      else {
        fs.writeFileSync(path.join(__dirname, 'screen.png'), shot.toPNG());
        const size = shot.getSize();
        const bitmap = shot.toBitmap(); // BGRA
        const px = (x, y) => { const i = (y * size.width + x) * 4; return [bitmap[i + 2], bitmap[i + 1], bitmap[i]]; };
        const s = display.scaleFactor;
        note('screenshot', { ok: true, ms: Date.now() - t0, size, borderPixel: px(Math.round(3 * s), Math.round(display.size.height * s / 2)), bannerPixel: px(Math.round(display.size.width * s / 2), Math.round(12 * s)), targetPixel: px(Math.round(400 * s), Math.round(400 * s)) });
      }
    } catch (error) {
      note('screenshot', { ok: false, error: String(error) });
    }

    const t1 = Date.now();
    await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1280, height: 800 } });
    note('second_screenshot_ms', Date.now() - t1);

    const hands = helper();
    note('size', await hands.ask({ op: 'size' }));
    const content = target.getContentBounds();
    const rects = await target.webContents.executeJavaScript(`Object.fromEntries(['f-email','b-save','f-paid'].map(id => { const r = document.getElementById(id).getBoundingClientRect(); return [id, [r.left, r.top, r.width, r.height]]; }))`);
    // the helper works in physical pixels on Windows and Linux, in points on macOS
    const k = process.platform === 'darwin' ? 1 : display.scaleFactor;
    const centre = (id) => [Math.round((content.x + rects[id][0] + rects[id][2] / 2) * k), Math.round((content.y + rects[id][1] + rects[id][3] / 2) * k)];
    note('expected_save_box', { x: (content.x + rects['b-save'][0]) * k, y: (content.y + rects['b-save'][1]) * k, w: rects['b-save'][2] * k, h: rects['b-save'][3] * k });

    const [sx, sy] = centre('b-save');
    note('window_at_save', { ...(await hands.ask({ op: 'window_at', x: sx, y: sy })), ourPid: process.pid });
    note('focused', { ...(await hands.ask({ op: 'focused' })), ourPid: process.pid });

    let tree = await hands.ask({ op: 'tree', pid: process.pid });
    if (!(tree.elements || []).some((e) => /save invoice/i.test(e.name || ''))) {
      await sleep(1500); // Chromium builds the page's tree after the first request
      tree = await hands.ask({ op: 'tree', pid: process.pid });
      tree.retried = true;
    }
    const named = (tree.elements || []).filter((e) => e.name);
    note('tree', { ok: tree.ok, error: tree.error, ms: tree.ms, retried: !!tree.retried, count: (tree.elements || []).length, save: (tree.elements || []).find((e) => /save invoice/i.test(e.name || '')), sample: named.slice(0, 8) });

    const [ex, ey] = centre('f-email');
    note('click_email', await hands.ask({ op: 'click', x: ex, y: ey }));
    await sleep(300);
    const text = 'zoë@example.com ✓ 日本';
    note('type', await hands.ask({ op: 'type', text }));
    await sleep(500);
    const value = await target.webContents.executeJavaScript(`document.getElementById('f-email').value`);
    note('typed_value', { value, matches: value === text });

    note('click_save', await hands.ask({ op: 'click', x: sx, y: sy }));
    await sleep(300);
    const [px2, py2] = centre('f-paid');
    note('click_paid', await hands.ask({ op: 'click', x: px2, y: py2 }));
    await sleep(300);
    note('paid_checked', await target.webContents.executeJavaScript(`document.getElementById('f-paid').checked`));

    note('scroll', await hands.ask({ op: 'scroll', x: ex, y: ey + 200, dy: 3 }));
    await sleep(1200);
    note('scrolled_to', await target.webContents.executeJavaScript('window.scrollY'));

    note('hotkey', await hands.ask({ op: 'key', keys: ['ctrl', 'alt', 'shift', 'k'] }));
    await sleep(500);
    note('shortcut_fired', shortcutFired);
    note('page_events', events.map((e) => `${e.t}:${e.id}:${e.trusted}`).slice(0, 60));
    note('input_events_seen_by_main', [...new Set(inputs)]);
    hands.child.stdin.end();
  } catch (error) {
    note('fatal', String(error && error.stack ? error.stack : error));
  } finally {
    finish(0);
  }
});
