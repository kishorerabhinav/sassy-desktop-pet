// Stands in for WKWebView's `window.webkit.messageHandlers.bridge`, so web/pet.html and web/chat.html run unchanged
// in both the native macOS build and this Electron build. On the pet page it also does what DragView does in Swift:
// click, drag, right-click menu and hover.
'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const page = /pet\.html/.test(location.pathname) ? 'pet' : 'chat';
const send = o => ipcRenderer.send('bridge', page, o);

contextBridge.exposeInMainWorld('webkit', { messageHandlers: { bridge: { postMessage: o => send(o) } } });
contextBridge.exposeInMainWorld('sassyHost', { platform: process.platform });

window.addEventListener('DOMContentLoaded', () => {
  document.documentElement.classList.add('host-electron', 'os-' + process.platform);
});

if (page === 'pet') {
  // The page handles clicks itself on the dream hub cards and the unread count (DragView.passRects in Swift).
  const own = t => t && t.closest && t.closest('#count, #hubhead, #hublist');
  let down = false;
  window.addEventListener('mousedown', e => {
    if (e.button !== 0 || own(e.target)) return;
    down = true;
    send({ cmd: '_down' });
  }, true);
  window.addEventListener('mouseup', e => {
    if (e.button !== 0 || !down) return;
    down = false;
    send({ cmd: '_up' });
  }, true);
  window.addEventListener('contextmenu', e => { e.preventDefault(); send({ cmd: '_menu' }); });
  document.addEventListener('mouseenter', () => send({ cmd: '_hover', on: true }));
  document.addEventListener('mouseleave', () => { if (!down) send({ cmd: '_hover', on: false }); });
  window.addEventListener('blur', () => { if (down) { down = false; send({ cmd: '_up' }); } });
  // drop files, folders or links on her: they go to Claude
  window.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  window.addEventListener('drop', e => {
    e.preventDefault();
    const paths = [...(e.dataTransfer.files || [])].map(f => { try { return webUtils.getPathForFile(f); } catch (er) { return ''; } }).filter(Boolean);
    const urls = paths.length ? [] : (e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain') || '')
      .split(/\r?\n/).map(s => s.trim()).filter(s => /^https?:\/\//i.test(s));
    send({ cmd: '_drop', paths, urls });
  });
}
