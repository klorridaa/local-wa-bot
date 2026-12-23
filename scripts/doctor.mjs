import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function ok(msg){ console.log(`✅ ${msg}`); }
function warn(msg){ console.log(`⚠️  ${msg}`); }
function bad(msg){ console.log(`❌ ${msg}`); }

function cmdVersion(cmd, args=['--version']) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell: process.platform === 'win32' });
  if (r.error || r.status !== 0) return null;
  return String(r.stdout || r.stderr || '').trim().split(/\r?\n/)[0];
}

console.log('== local-wa-bot doctor ==');
console.log(`OS: ${process.platform} ${process.arch}`);
console.log(`Node: ${process.version}`);

const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor >= 20) ok(`Node.js >= 20 (${process.version})`); else bad(`Node.js terlalu lama (${process.version}), butuh >= 20`);

const ffmpeg = cmdVersion('ffmpeg', ['-version']);
if (ffmpeg) ok(`ffmpeg: ${ffmpeg}`); else bad('ffmpeg tidak ditemukan');

const ytdlp = cmdVersion('yt-dlp', ['--version']);
if (ytdlp) ok(`yt-dlp: ${ytdlp}`); else bad('yt-dlp tidak ditemukan (fitur .music butuh ini)');

const py = cmdVersion(process.platform === 'win32' ? 'python' : 'python3', ['--version']);
if (py) ok(`python: ${py}`); else warn('python3 tidak ditemukan (dibutuhkan untuk install/update yt-dlp)');

const nm = fs.existsSync(path.join(root, 'node_modules'));
if (nm) ok('node_modules ada'); else bad('node_modules belum ada. Jalankan setup / npm install');

const envPath = path.join(root, '.env');
if (fs.existsSync(envPath)) {
  ok('.env ada');
  const env = fs.readFileSync(envPath, 'utf8');
  const keys = ['GEMINI_API_KEY','GEMINI_MODEL','WA_OWNER'];
  for (const k of keys) {
    const m = env.match(new RegExp(`^${k}=(.*)$`, 'm'));
    const val = (m?.[1] || '').trim();
    if (!val) warn(`${k} belum diisi di .env`);
    else ok(`${k} terisi`);
  }
} else {
  bad('.env belum ada. Salin dari .env.example lalu isi');
}

const authDir = path.join(root, 'auth_info_baileys');
if (fs.existsSync(authDir)) {
  const files = fs.readdirSync(authDir).filter(f => !f.startsWith('.'));
  if (files.length > 0) ok(`Sesi WhatsApp ada (${files.length} file)`); else warn('Folder auth_info_baileys ada tapi kosong (perlu scan QR/pairing)');
} else {
  warn('Belum ada sesi WhatsApp (auth_info_baileys). Nanti scan QR / pairing saat start.');
}

const lock = fs.existsSync(path.join(root, 'package-lock.json'));
if (lock) ok('package-lock.json ada'); else warn('package-lock.json tidak ada (versi dependensi belum terkunci)');

console.log('\nSaran:');
console.log('- Jalankan: npm run dev (uji foreground) atau npm run start (pm2).');
console.log('- Cek status: npm run status');
console.log('- Lihat log: npm run logs');
