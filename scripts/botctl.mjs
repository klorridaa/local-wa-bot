import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const cmd = process.argv[2] || 'status';
const pm2Bin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'pm2.cmd' : 'pm2');
const pm2 = fs.existsSync(pm2Bin) ? pm2Bin : 'pm2';

function run(args, inherit = true) {
  const r = spawnSync(pm2, args, { cwd: root, stdio: inherit ? 'inherit' : 'pipe', shell: process.platform === 'win32' });
  return r;
}

function ensurePm2() {
  const r = spawnSync(pm2, ['-v'], { cwd: root, stdio: 'ignore', shell: process.platform === 'win32' });
  if (r.status !== 0) {
    console.error('[!] pm2 belum terpasang. Jalankan setup dulu: bash setup.sh (Linux/Termux) atau .\\setup.ps1 (Windows)');
    process.exit(1);
  }
}

ensurePm2();

switch (cmd) {
  case 'start':
    process.exit(run(['start', 'ecosystem.config.cjs', '--only', 'local-wa-bot', '--update-env']).status ?? 1);
  case 'stop': {
    const r = run(['stop', 'local-wa-bot']);
    process.exit(0); // stop boleh gagal kalau belum jalan
  }
  case 'restart':
    process.exit(run(['restart', 'ecosystem.config.cjs', '--only', 'local-wa-bot', '--update-env']).status ?? 1);
  case 'status':
    process.exit(run(['status', 'local-wa-bot']).status ?? 0);
  case 'logs':
    process.exit(run(['logs', 'local-wa-bot']).status ?? 0);
  default:
    console.error('Pakai: node scripts/botctl.mjs <start|stop|restart|status|logs>');
    process.exit(1);
}
