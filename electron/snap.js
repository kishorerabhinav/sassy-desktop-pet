// Offscreen page -> PNG, the cross-platform twin of snap.swift.
//   npx electron electron/snap.js <page.html[?query]> <out.png> [width=840] [height=780] [delaySeconds=1.5]
// e.g. a mood grid: npx electron electron/snap.js "web/pet.html?state=working&v=reading" out.png 190 260
'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');
const url = require('url');

const [target, out, w = '840', h = '780', delay = '1.5'] = process.argv.slice(process.argv.findIndex(a => path.resolve(a) === __filename) + 1);
if (!target || !out) { console.error('usage: electron snap.js <page> <out.png> [w] [h] [delay]'); process.exit(2); }
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: +w, height: +h, show: false, transparent: true, frame: false,
    webPreferences: { offscreen: true, backgroundThrottling: false } });
  const [file, query] = target.split('?');
  await win.loadURL(url.pathToFileURL(path.resolve(file)).href + (query ? '?' + query : ''));
  setTimeout(async () => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(out, img.toPNG());
    console.log('wrote', out, img.getSize());
    app.quit();
  }, +delay * 1000);
});
