// Tirol Jet as a desktop app (Electron): the game folder is served to its own Chromium window under tj://game/ (a fixed origin,
// so the save profile in localStorage survives updates), no local web server needed.
//   Dev:      cd app && npm install && npm start            (serves the repo folder above)
//   Package:  npm run dist:linux                            (AppImage + .deb in app/dist, game files under resources/game)
// GPU (Linux): browsers ignore powerPreference there and render on the integrated GPU. Before any window exists this process
// starts itself again with the offload variables set and waits for that child:
//   NVIDIA proprietary driver (/proc/driver/nvidia)  ->  __NV_PRIME_RENDER_OFFLOAD=1 __GLX_VENDOR_LIBRARY_NAME=nvidia
//   otherwise, two or more graphics cards (Mesa)     ->  DRI_PRIME=1
// Both are no-ops on a one-GPU machine. TIROLJET_GPU=default switches this off (use the desktop's default card).
// Keys: F11 = full screen, Ctrl+R = reload, Ctrl+Shift+I = dev tools. TIROLJET_SELFTEST=1: boot, print the GPU, quit.
const { app, BrowserWindow, protocol, shell } = require('electron');
const path = require('node:path'), fs = require('node:fs'), { spawn } = require('node:child_process');

function gpuEnv() {
  if (process.platform !== 'linux' || process.env.TIROLJET_GPU === 'default' || process.env.TIROLJET_CHILD) return null;
  if (fs.existsSync('/proc/driver/nvidia/version')) {
    if (process.env.__NV_PRIME_RENDER_OFFLOAD) return null;
    return { __NV_PRIME_RENDER_OFFLOAD: '1', __GLX_VENDOR_LIBRARY_NAME: 'nvidia', __VK_LAYER_NV_optimus: 'NVIDIA_only' };
  }
  if (process.env.DRI_PRIME) return null;
  let cards = 0;
  try { cards = fs.readdirSync('/sys/class/drm').filter(n => /^card\d+$/.test(n)).length; } catch {}
  return cards >= 2 ? { DRI_PRIME: '1' } : null;
}

const extra = gpuEnv();
if (extra) {
  // (an AppImage stays mounted while this parent waits, so process.execPath is valid for the child)
  const child = spawn(process.execPath, process.argv.slice(1), { env: { ...process.env, ...extra, TIROLJET_CHILD: '1' }, stdio: 'inherit' });
  child.on('exit', code => app.exit(code ?? 0));
  child.on('error', () => { process.env.TIROLJET_CHILD = '1'; run(); });   // could not start again: carry on with the default card
} else run();

function run() {
  const ROOT = app.isPackaged ? path.join(process.resourcesPath, 'game') : path.resolve(__dirname, '..');
  const SELFTEST = !!process.env.TIROLJET_SELFTEST;
  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.woff2': 'font/woff2' };

  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  app.commandLine.appendSwitch('enable-gpu-rasterization');
  app.commandLine.appendSwitch('force_high_performance_gpu');
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  protocol.registerSchemesAsPrivileged([{ scheme: 'tj', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }]);

  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  let win = null;
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

  app.whenReady().then(() => {
    protocol.handle('tj', async req => {
      let p; try { p = decodeURIComponent(new URL(req.url).pathname); } catch { return new Response('bad request', { status: 400 }); }
      if (p.endsWith('/')) p += 'index.html';
      const file = path.join(ROOT, path.normalize(p));
      if (file !== ROOT && !file.startsWith(ROOT + path.sep)) return new Response('forbidden', { status: 403 });
      try {
        const buf = await fs.promises.readFile(file);
        return new Response(buf, { headers: { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' } });
      } catch { return new Response('not found', { status: 404 }); }   // (optional game modules 404 by design)
    });

    win = new BrowserWindow({ width: 1600, height: 900, minWidth: 960, minHeight: 600, show: !SELFTEST, backgroundColor: '#0c1527', title: 'Tirol Jet',
      autoHideMenuBar: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win.setMenuBarVisibility(false);
    win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
    win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('tj://')) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); } });
    win.webContents.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown') return;
      if (input.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
      else if (input.control && !input.shift && input.code === 'KeyR') { win.webContents.reload(); e.preventDefault(); }
      else if (input.control && input.shift && input.code === 'KeyI') { win.webContents.toggleDevTools(); e.preventDefault(); }
    });
    win.loadURL('tj://game/index.html');
    if (!SELFTEST) win.maximize();
    else selftest(win);
  });
  app.on('window-all-closed', () => app.quit());
}

// boot check: wait for the menu, print which graphics card the game got, quit (exit code 1 if the game did not boot)
async function selftest(win) {
  const t0 = Date.now();
  let res = null;
  while (Date.now() - t0 < 90000) {
    await new Promise(r => setTimeout(r, 500));
    res = await win.webContents.executeJavaScript(`(() => window.__tj && !document.getElementById('loading') ? { gpu: window.__tj.quality?.gpu || '', level: window.__tj.quality?.level || '', origin: location.origin } : null)()`).catch(() => null);
    if (res) break;
  }
  console.log(res ? `selftest ok: GPU "${res.gpu}", quality ${res.level}, origin ${res.origin}, ${((Date.now() - t0) / 1000).toFixed(1)} s` : 'selftest FAILED: the game did not boot in 90 s');
  app.exit(res ? 0 : 1);
}
