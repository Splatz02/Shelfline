import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const executable = process.argv[2];
if (!executable) throw new Error('Provide the path to the packaged Shelfline executable.');
const directory = await mkdtemp(join(tmpdir(), 'shelfline-desktop-test-'));
try {
  const env = { ...process.env, SHELFLINE_DESKTOP_HOME: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  await new Promise((done, reject) => {
    const child = spawn(resolve(executable), ['--desktop-smoke', '--enable-logging=stderr'], { env, stdio: 'inherit', windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Shelfline did not exit within 30 seconds.'));
    }, 30000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) done();
      else reject(new Error('Shelfline desktop check exited with ' + (signal ?? code)));
    });
  });
  console.log('Shelfline rendered its inventory and rejected requests from outside the desktop window.');
} finally {
  await rm(directory, { recursive: true, force: true, maxRetries: 5 });
}
