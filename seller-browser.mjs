import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { InputError } from './model.mjs';

export function findSellerBrowser(preferred) {
  const windows = process.platform === 'win32';
  const mac = process.platform === 'darwin';
  if (!windows && !mac) return null;
  const roots = windows ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean)
    : ['/Applications', join(process.env.HOME ?? '/Users/Shared', 'Applications')];
  const browsers = [
    { id: 'chrome', name: 'Chrome', relativePath: windows ? ['Google', 'Chrome', 'Application', 'chrome.exe']
      : ['Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'] },
    { id: 'edge', name: 'Edge', relativePath: windows ? ['Microsoft', 'Edge', 'Application', 'msedge.exe']
      : ['Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'] },
  ];
  if (preferred === 'edge') browsers.reverse();
  for (const browser of browsers) {
    const path = roots.map((root) => join(root, ...browser.relativePath)).find(existsSync);
    if (path) return { id: browser.id, name: browser.name, path };
  }
  return null;
}

export function openSellerBrowser(browser, storage, url) {
  if (!browser) throw new InputError('Install Chrome or Microsoft Edge to use the Shelfline seller browser.', 503);
  const profile = join(storage, 'seller-' + browser.id);
  const child = spawn(browser.path, [
    '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', url,
  ], { stdio: 'ignore', detached: true, windowsHide: false });
  return new Promise((resolve, reject) => {
    child.once('error', () => reject(new InputError(`Could not open the Shelfline ${browser.name} profile.`, 502)));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}
