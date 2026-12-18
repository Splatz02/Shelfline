import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, Menu, session, shell } from 'electron';

const appId = 'com.splatz02.shelfline';
const downloads = 'https://github.com/Splatz02/Shelfline/releases';
const icon = fileURLToPath(new URL('../desktop/icon.png', import.meta.url));
const smoke = process.argv.includes('--desktop-smoke');
const mac = process.platform === 'darwin';
let backend;
let quitting = false;
let stopped = false;
let window;
app.setName('Shelfline');
app.setAppUserModelId(appId);
if (process.env.SHELFLINE_DESKTOP_HOME) {
  mkdirSync(process.env.SHELFLINE_DESKTOP_HOME, { recursive: true });
  app.setPath('userData', process.env.SHELFLINE_DESKTOP_HOME);
}

async function start() {
  const workspace = join(app.getPath('userData'), 'workspace');
  mkdirSync(workspace, { recursive: true });
  const token = randomBytes(32).toString('hex');
  Object.assign(process.env, {
    SHELFLINE_PORT: '0',
    SHELFLINE_DESKTOP_TOKEN: token,
    SHELFLINE_DATA_DIR: workspace,
    SHELFLINE_EBAY_CONFIG: join(workspace, 'ebay.local.json'),
    SHELFLINE_CARRIER_CONFIG: join(workspace, 'carriers.local.json'),
    SHELFLINE_DEPOP_CONFIG: join(workspace, 'depop.local.json'),
  });
  backend = await import('../server.mjs');
  const origin = await backend.ready;
  const localSession = session.fromPartition('shelfline-window');
  localSession.webRequest.onBeforeSendHeaders({ urls: [origin + '/*'] }, (details, callback) => {
    callback({ requestHeaders: { ...details.requestHeaders, 'X-Shelfline-Desktop': token } });
  });
  const allowClipboard = (permission, requestingUrl) =>
    permission === 'clipboard-sanitized-write' && requestingUrl && new URL(requestingUrl).origin === origin;
  localSession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    callback(Boolean(allowClipboard(permission, details.requestingUrl)));
  });
  localSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
    Boolean(allowClipboard(permission, requestingOrigin)));

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ role: 'appMenu' }] : []),
    { label: 'File', submenu: [
      { label: 'Open data folder', click: () => void shell.openPath(workspace) },
      ...(mac ? [] : [{ type: 'separator' }, { role: 'quit' }]),
    ] },
    { role: 'editMenu' },
    { label: 'Help', submenu: [{ label: 'Downloads and updates', click: () => void shell.openExternal(downloads) }] },
  ]));

  window = new BrowserWindow({
    title: 'Shelfline', icon, width: 1280, height: 850, minWidth: 360, minHeight: 550, show: false,
    backgroundColor: '#f7f8f5',
    webPreferences: { session: localSession, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const contents = window.webContents;
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('will-redirect', (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    try {
      const link = new URL(url);
      if (link.protocol === 'https:' && !link.username && !link.password) void shell.openExternal(link.href);
    } catch {
      // Ignore invalid popup URLs.
    }
    return { action: 'deny' };
  });
  if (!smoke) window.once('ready-to-show', () => window.show());
  await window.loadURL(origin);
  if (smoke) {
    const ready = await contents.executeJavaScript(`
      (async () => {
        const waitFor = async (selector) => {
          for (let attempt = 0; attempt < 100; attempt++) {
            const element = document.querySelector(selector);
            if (element) return element;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          throw new Error('Desktop check could not find ' + selector);
        };
        (await waitFor('[data-action="new"]')).click();
        (await waitFor('#editor [name="title"]')).value = 'Desktop test item';
        document.querySelector('#editor').requestSubmit();
        (await waitFor('[data-action="publish"]')).click();
        const review = await waitFor('dialog[open] h2');
        return review.textContent === 'Publish to marketplaces';
      })()`);
    const outside = await fetch(origin + '/api/dashboard');
    if (!ready || outside.status !== 403) throw new Error('The desktop workspace did not render or was accessible outside the app.');
    app.quit();
  }
}

app.on('window-all-closed', () => app.quit());
app.on('second-instance', () => {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.focus();
});
app.on('before-quit', (event) => {
  if (!backend || stopped) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  backend.stop().catch(console.error).finally(() => {
    stopped = true;
    app.quit();
  });
});

if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(start).catch((error) => {
  console.error(error);
  if (!smoke) dialog.showErrorBox('Shelfline could not open', error.message);
  app.exit(1);
});
