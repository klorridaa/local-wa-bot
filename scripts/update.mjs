import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function run(cmd, args, opts={}) {
  console.log(`\n$ ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32', ...opts });
  if (r.status !== 0) throw new Error(`${cmd} gagal (exit ${r.status})`);
}

function tryRun(cmd, args) {
  console.log(`\n$ ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
  return r.status === 0;
}

const isGit = fs.existsSync(path.join(root, '.git'));
if (isGit) {
  tryRun('git', ['pull', '--ff-only']);
} else {
  console.log('[i] Bukan repo git, lewati git pull.');
}

run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install']);

// update yt-dlp (best effort)
const py = process.platform === 'win32' ? 'python' : 'python3';
if (!tryRun(py, ['-m', 'pip', 'install', '-U', 'yt-dlp'])) {
  console.log('[!] Gagal update yt-dlp otomatis. Update manual jika perlu.');
}

tryRun(process.execPath, [path.join(root, 'scripts', 'botctl.mjs'), 'restart']);
console.log('\n✅ Update selesai.');
