// Renders packaging/icon.svg to packaging/icon.png (1024 × 1024) with Electron's Chromium, so the
// PNG electron-builder turns into the .icns and .ico always matches the SVG, and to
// packaging/icons/<n>x<n>.png, the sizes Linux icon themes look for (the deb installs each into
// /usr/share/icons/hicolor).
//
//   electron scripts/render-icon.mjs
//
// Run it again after changing the SVG, and commit both files.
import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow } from 'electron';

const dir = path.resolve(import.meta.dirname, '..', 'packaging');
const svg = fs.readFileSync(path.join(dir, 'icon.svg'), 'utf8');

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1024, height: 1024, show: false, frame: false, transparent: true, backgroundColor: '#00000000', useContentSize: true, webPreferences: { offscreen: true, javascript: false } });
  win.webContents.setZoomFactor(1);
  const html = `<!doctype html><html style="background:transparent;overflow:hidden"><body style="margin:0;background:transparent;overflow:hidden">${svg.replace('<svg ', '<svg style="display:block" ')}</body></html>`;
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const image = await win.webContents.capturePage({ x: 0, y: 0, width: 1024, height: 1024 });
  const size = image.getSize();
  if (size.width !== 1024 || size.height !== 1024) throw new Error(`captured ${size.width} × ${size.height}, not 1024 × 1024`);
  fs.writeFileSync(path.join(dir, 'icon.png'), image.toPNG());
  fs.mkdirSync(path.join(dir, 'icons'), { recursive: true });
  for (const n of [16, 24, 32, 48, 64, 128, 256, 512]) {
    fs.writeFileSync(path.join(dir, 'icons', `${n}x${n}.png`), image.resize({ width: n, height: n, quality: 'best' }).toPNG());
  }
  console.log(`render-icon: wrote ${path.join(dir, 'icon.png')} and packaging/icons`);
  app.quit();
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
