import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CONFIG_PATH = path.join(__dirname, 'music-config.json');
const TEMP_DIR = path.join(os.tmpdir(), 'wa-bot-music');
const HISTORY_PATH = path.join(__dirname, 'data', 'music-history.json');
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const FFMPEG_LOCATION = process.env.FFMPEG_LOCATION || '';
const MAX_CONCURRENT = 2;
const TIMEOUT_MS = 120000;
const MUSIC_MAX_MB = Number(process.env.MUSIC_MAX_MB || 5); // batas ukuran kirim (MB)
const MUSIC_MAX_DURATION_SECONDS = Math.max(60, Number(process.env.MUSIC_MAX_DURATION_SECONDS) || 600);

const YT_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtu.be', 'www.youtu.be',
]);

let activeDownloads = 0;
const queue = [];
const recentRandomIds = [];

function loadConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (!cfg.maxFileSizeMB || Number(cfg.maxFileSizeMB) > MUSIC_MAX_MB) cfg.maxFileSizeMB = MUSIC_MAX_MB;
    if (!cfg.maxDurationSeconds || Number(cfg.maxDurationSeconds) > MUSIC_MAX_DURATION_SECONDS) cfg.maxDurationSeconds = MUSIC_MAX_DURATION_SECONDS;
    return cfg;
  } catch (err) {
    console.error('[Music] gagal baca config:', err?.message || err);
    return { randomKeywords: ['lofi hip hop'], maxDurationSeconds: MUSIC_MAX_DURATION_SECONDS, maxFileSizeMB: MUSIC_MAX_MB, searchLimit: 5, historySize: 20 };
  }
}

function saveHistory() {
  try {
    fs.mkdirSync(path.dirname(HISTORY_PATH), { recursive: true });
    fs.writeFileSync(HISTORY_PATH, JSON.stringify(recentRandomIds.slice(-30), null, 2));
  } catch {}
}

function loadHistory() {
  try {
    if (!fs.existsSync(HISTORY_PATH)) return;
    const arr = JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf8'));
    if (Array.isArray(arr)) {
      for (const id of arr.slice(-30)) if (typeof id === 'string') recentRandomIds.push(id);
    }
  } catch {}
}
loadHistory();

function ensureTempDir() {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  return TEMP_DIR;
}

function cleanupFile(file) {
  if (!file) return;
  try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (err) {
    console.error('[Music] gagal hapus temp:', file, err?.message || err);
  }
}

function parseYouTubeInput(input) {
  const raw = String(input || '').trim();
  if (!/^https?:\/\//i.test(raw)) return { type: 'search', query: raw };

  let url;
  try { url = new URL(raw); } catch { return { type: 'invalid', reason: 'Link tidak valid.' }; }

  const host = url.hostname.toLowerCase();
  if (!YT_HOSTS.has(host)) return { type: 'invalid', reason: 'Link harus dari YouTube/YouTube Music.' };

  const list = url.searchParams.get('list');
  let videoId = url.searchParams.get('v');

  if (host === 'youtu.be' || host === 'www.youtu.be') {
    videoId = url.pathname.replace(/^\//, '').split('/')[0] || videoId;
  }
  if (url.pathname.startsWith('/shorts/')) {
    videoId = url.pathname.split('/')[2] || videoId;
  }
  if (url.pathname.startsWith('/embed/')) {
    videoId = url.pathname.split('/')[2] || videoId;
  }

  if (list && !videoId) {
    return { type: 'invalid', reason: 'Link playlist tidak didukung. Kirim link video YouTube-nya saja ya.' };
  }
  if (!videoId) {
    return { type: 'invalid', reason: 'Link YouTube tidak punya ID video yang jelas.' };
  }
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
    return { type: 'invalid', reason: 'ID video YouTube tidak valid.' };
  }

  const cleanUrl = `https://www.youtube.com/watch?v=${videoId}`;
  return { type: 'url', url: cleanUrl, videoId };
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function baseYtDlpArgs() {
  const args = ['--js-runtimes', 'node', '--no-warnings', '--no-progress', '--no-color', '--no-playlist'];
  if (FFMPEG_LOCATION) args.push('--ffmpeg-location', FFMPEG_LOCATION);
  return args;
}

async function runYtDlpJson(args, timeoutMs = 45000) {
  const { stdout } = await execFileAsync(YTDLP, args, {
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
    env: process.env,
    killSignal: 'SIGKILL',
  });
  const line = String(stdout || '').trim().split('\n').filter(Boolean).pop();
  if (!line) throw new Error('yt-dlp tidak mengembalikan data');
  return JSON.parse(line);
}

function runProcess(cmd, args, { timeoutMs = TIMEOUT_MS, label = 'proc' } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn, val) => { if (settled) return; settled = true; clearTimeout(timer); fn(val); };
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      const err = new Error(`${label} timeout`);
      err.code = 'TIMEOUT';
      err.stderr = stderr;
      finish(reject, err);
    }, timeoutMs);
    proc.stdout.on('data', (d) => { stdout += d.toString(); if (stdout.length > 40000) stdout = stdout.slice(-40000); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 40000) stderr = stderr.slice(-40000); });
    proc.on('error', (err) => { err.stderr = stderr; finish(reject, err); });
    proc.on('close', (code) => {
      if (code === 0) return finish(resolve, { stdout, stderr });
      const err = new Error(stderr.trim().split('\n').pop() || `${label} exited ${code}`);
      err.code = code;
      err.stderr = stderr;
      finish(reject, err);
    });
  });
}

async function runYtDlpDownload(args, timeoutMs = TIMEOUT_MS) {
  return runProcess(YTDLP, args, { timeoutMs, label: 'yt-dlp' });
}

function isLive(info) {
  return Boolean(info?.is_live || info?.live_status === 'is_live' || info?.live_status === 'is_upcoming');
}

function scoreOfficialAudio(info, query) {
  const title = String(info?.title || '').toLowerCase();
  const channel = String(info?.channel || info?.uploader || '').toLowerCase();
  const q = String(query || '').toLowerCase();
  let score = 0;
  if (title.includes('official audio')) score += 100;
  if (title.includes('audio')) score += 30;
  if (title.includes('lyric')) score += 10;
  if (channel.endsWith(' - topic')) score += 90;
  if (title.includes('official music video')) score -= 10;
  if (title.includes('live')) score -= 40;
  if (title.includes('cover')) score -= 20;
  for (const word of q.split(/\s+/).filter((w) => w.length > 2)) {
    if (title.includes(word)) score += 3;
  }
  const dur = Number(info?.duration || 0);
  if (dur > 600) score -= 1000;
  return score;
}

async function searchYouTube(query, config, forRandom = false) {
  const t0 = Date.now();
  const limit = Math.max(1, Math.min(5, Number(config.searchLimit) || 5));
  const n = forRandom ? Math.max(limit, 5) : limit;
  const args = [
    ...baseYtDlpArgs(),
    '--dump-single-json',
    '--flat-playlist',
    '--skip-download',
    '--',
    `ytsearch${n}:${query}`,
  ];
  const data = await runYtDlpJson(args, 45000);
  const entries = Array.isArray(data?.entries) ? data.entries.filter(Boolean) : [];
  console.log(`[Music] search done q="${query}" results=${entries.length} ms=${Date.now() - t0}`);
  if (!entries.length) return [];

  const historyLimit = Math.max(1, Number(config.historySize) || 20);
  const filtered = entries.filter((e) => {
    if (isLive(e)) return false;
    const dur = Number(e.duration || 0);
    if (dur && dur > (Number(config.maxDurationSeconds) || 600)) return false;
    if (forRandom && e.id && recentRandomIds.slice(-historyLimit).includes(String(e.id))) return false;
    return Boolean(e.id || e.url);
  });
  const pool = filtered.length ? filtered : entries.filter((e) => !isLive(e));
  return pool;
}

function pickSearchResult(entries, query, forRandom = false) {
  if (!entries.length) return null;
  if (forRandom) {
    const top = entries.slice(0, 8);
    return top[Math.floor(Math.random() * top.length)];
  }
  const ranked = [...entries].sort((a, b) => scoreOfficialAudio(b, query) - scoreOfficialAudio(a, query));
  return ranked[0];
}

async function compressAudio(inputPath, maxMB) {
  const t0 = Date.now();
  const dir = path.dirname(inputPath);
  const base = path.basename(inputPath, path.extname(inputPath));
  const out = path.join(dir, `${base}-small.m4a`);
  const attempts = [
    ['-vn', '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-movflags', '+faststart', '-y', out],
    ['-vn', '-c:a', 'aac', '-b:a', '64k', '-ac', '1', '-ar', '44100', '-movflags', '+faststart', '-y', out],
    ['-vn', '-c:a', 'aac', '-b:a', '48k', '-ac', '1', '-ar', '32000', '-movflags', '+faststart', '-y', out],
  ];
  for (const args of attempts) {
    try {
      await runProcess('ffmpeg', ['-i', inputPath, ...args], { timeoutMs: 90000, label: 'ffmpeg' });
      if (fs.existsSync(out)) {
        const sizeMB = fs.statSync(out).size / (1024 * 1024);
        console.log(`[Music] compress attempt done size=${sizeMB.toFixed(2)}MB ms=${Date.now() - t0}`);
        if (sizeMB <= maxMB) return out;
      }
    } catch (err) {
      console.error('[Music] compress gagal:', err?.message || err);
    }
  }
  return fs.existsSync(out) ? out : null;
}

async function downloadAudio(targetUrl, config) {
  ensureTempDir();
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const outTemplate = path.join(TEMP_DIR, `${id}.%(ext)s`);

  const maxDuration = Math.max(1, Number(config.maxDurationSeconds) || 600);
  const maxSizeMB = Math.max(1, Number(config.maxFileSizeMB) || MUSIC_MAX_MB);

  // Prefer m4a AAC <=128k (usually small, direct). Fallback to lower abr, then any bestaudio.
  const format = [
    'bestaudio[ext=m4a][abr<=128]/bestaudio[acodec^=mp4a][abr<=128]',
    'bestaudio[ext=m4a][abr<=96]/bestaudio[abr<=96]',
    'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]',
    'bestaudio[abr<=128]/bestaudio',
  ].join('/');

  const args = [
    ...baseYtDlpArgs(),
    '--concurrent-fragments', '4',
    '--extract-audio',
    '--audio-format', 'm4a',
    '--audio-quality', '128K',
    '--format', format,
    '--format-sort', 'abr,asr,filesize',
    '--match-filter', `duration <= ${maxDuration} & !is_live`,
    '--print', 'after_move:FILEPATH:%(filepath)s',
    '--print', 'META:%(id)s\t%(title)s\t%(channel)s\t%(uploader)s\t%(duration)s\t%(webpage_url)s\t%(abr)s\t%(acodec)s',
    '--no-simulate',
    '-o', outTemplate,
    '--',
    targetUrl,
  ];

  const t0 = Date.now();
  let stdout = '';
  try {
    const result = await runYtDlpDownload(args, TIMEOUT_MS);
    stdout = result.stdout || '';
  } catch (err) {
    for (const f of fs.existsSync(TEMP_DIR) ? fs.readdirSync(TEMP_DIR) : []) {
      if (f.startsWith(id + '.')) cleanupFile(path.join(TEMP_DIR, f));
    }
    throw err;
  }
  console.log(`[Music] download done ms=${Date.now() - t0}`);

  const lines = String(stdout).trim().split('\n').map((l) => l.trim()).filter(Boolean);
  let filepath = '';
  let info = {};
  for (const line of lines) {
    if (line.startsWith('FILEPATH:')) {
      filepath = line.slice('FILEPATH:'.length).trim();
    } else if (line.startsWith('META:')) {
      const parts = line.slice('META:'.length).split('\t');
      info = {
        id: parts[0] || '',
        title: parts[1] || '',
        channel: parts[2] || '',
        uploader: parts[3] || '',
        duration: Number(parts[4]) || 0,
        webpage_url: parts[5] || '',
        abr: parts[6] || '',
        acodec: parts[7] || '',
      };
    } else if (!filepath && /\.(m4a|mp3|opus|webm|ogg)$/i.test(line) && line.startsWith('/')) {
      filepath = line;
    }
  }

  if (!filepath) {
    const found = (fs.existsSync(TEMP_DIR) ? fs.readdirSync(TEMP_DIR) : []).find((f) => f.startsWith(id + '.'));
    if (found) filepath = path.join(TEMP_DIR, found);
  }

  if (!filepath || !fs.existsSync(filepath)) {
    throw new Error('File audio tidak ditemukan setelah unduhan.');
  }

  let stat = fs.statSync(filepath);
  let sizeMB = stat.size / (1024 * 1024);
  console.log(`[Music] file size before check=${sizeMB.toFixed(2)}MB path=${path.basename(filepath)}`);

  if (sizeMB > maxSizeMB) {
    console.log(`[Music] file too big (${sizeMB.toFixed(2)}MB), compressing to <=${maxSizeMB}MB`);
    const compressed = await compressAudio(filepath, maxSizeMB);
    if (compressed && fs.existsSync(compressed)) {
      const newSize = fs.statSync(compressed).size / (1024 * 1024);
      if (newSize <= maxSizeMB) {
        cleanupFile(filepath);
        filepath = compressed;
        stat = fs.statSync(filepath);
        sizeMB = newSize;
        console.log(`[Music] compressed size=${sizeMB.toFixed(2)}MB`);
      } else {
        cleanupFile(filepath);
        cleanupFile(compressed);
        const err = new Error('TOO_LARGE_FINAL');
        err.sizeMB = newSize;
        throw err;
      }
    } else {
      cleanupFile(filepath);
      const err = new Error('TOO_LARGE_FINAL');
      err.sizeMB = sizeMB;
      throw err;
    }
  }

  return { filepath, info, sizeMB };
}

function formatMusicCaption(info, url) {
  const title = String(info?.title || info?.fulltitle || 'Tanpa judul').trim();
  const channel = String(info?.channel || info?.uploader || info?.artist || '-').trim();
  const duration = formatDuration(info?.duration);
  const link = String(info?.webpage_url || info?.original_url || url || '-').trim();
  return `🎵 *${title}*\n👤 ${channel}\n⏱ ${duration}\n🔗 ${link}`;
}

function userErrorMessage(err, config) {
  const msg = String(err?.message || err || '').toLowerCase();
  const stderr = String(err?.stderr || '').toLowerCase();
  const maxMB = Number(config?.maxFileSizeMB) || MUSIC_MAX_MB;
  if (err?.code === 'TIMEOUT' || msg.includes('timeout')) return 'Waktu unduhan habis (lebih dari 2 menit). Coba lagu lain ya.';
  if (msg.includes('too_large_final')) return `Ukuran audio tetap di atas ${maxMB} MB setelah dikompres. Coba lagu yang lebih pendek.`;
  if (msg.includes('too_large') || msg.includes('max-filesize') || stderr.includes('max-filesize') || stderr.includes('file is larger than max-filesize')) return `Ukuran audio melebihi ${maxMB} MB. Coba lagu yang lebih pendek.`;
  if (msg.includes('duration') || stderr.includes('does not pass filter') || stderr.includes('match_filter')) return `Durasi lagu lebih dari ${Math.floor((Number(config?.maxDurationSeconds) || 600) / 60)} menit, jadi tidak bisa dikirim.`;
  if (stderr.includes('is live') || msg.includes('is live') || stderr.includes('livestream')) return 'Livestream tidak didukung. Kirim judul/link video biasa ya.';
  if (msg.includes('tidak ditemukan setelah unduhan')) return 'Lagu gagal diproses. Coba judul/link lain ya.';
  if (stderr.includes('video unavailable') || stderr.includes('not available') || msg.includes('not available')) return 'Lagu tidak tersedia atau dibatasi. Coba judul/link lain ya.';
  if (stderr.includes('sign in') || stderr.includes('age')) return 'Lagu ini butuh akses khusus (batas umur/login), jadi tidak bisa diambil.';
  if (stderr.includes('no video results') || stderr.includes('unable to extract') || msg.includes('tidak mengembalikan data')) return 'Lagu tidak ditemukan. Coba judul yang lebih spesifik ya.';
  if (err?.code === 'ENOENT' || msg.includes('enoent')) return 'yt-dlp/ffmpeg belum siap di server bot. Coba lagi nanti ya.';
  return 'Gagal mengambil lagu. Coba lagi sebentar ya.';
}

export async function handleMusicCommand(sock, msg, rawArgs) {
  const input = String(rawArgs || '').trim();
  const config = loadConfig();
  const jid = msg.key.remoteJid;

  await sock.sendMessage(jid, { text: '⏳ Mencari lagu...' }, { quoted: msg }).catch(() => {});

  const run = async () => {
    const tTotal = Date.now();
    let tempFile = null;
    try {
      let targetUrl = '';
      let selectedInfo = null;

      if (!input) {
        const keywords = Array.isArray(config.randomKeywords) ? config.randomKeywords.filter(Boolean) : [];
        if (!keywords.length) throw new Error('Daftar lagu acak kosong. Isi music-config.json dulu ya.');
        let picked = null;
        for (let attempt = 0; attempt < 4 && !picked; attempt++) {
          const keyword = keywords[Math.floor(Math.random() * keywords.length)];
          console.log(`[Music] random attempt=${attempt + 1} keyword="${keyword}"`);
          const tSearch = Date.now();
          const entries = await searchYouTube(keyword, config, true);
          console.log(`[Music] random search ms=${Date.now() - tSearch}`);
          picked = pickSearchResult(entries, keyword, true);
          if (picked) selectedInfo = picked;
        }
        if (!picked) throw new Error('Lagu acak tidak ditemukan. Coba lagi ya.');
      } else {
        const parsed = parseYouTubeInput(input);
        if (parsed.type === 'invalid') {
          await sock.sendMessage(jid, { text: `❌ ${parsed.reason}` }, { quoted: msg }).catch(() => {});
          return;
        }
        if (parsed.type === 'url') {
          targetUrl = parsed.url;
        } else {
          console.log(`[Music] search query="${parsed.query}"`);
          const tSearch = Date.now();
          const entries = await searchYouTube(parsed.query, config, false);
          console.log(`[Music] search stage ms=${Date.now() - tSearch}`);
          const picked = pickSearchResult(entries, parsed.query, false);
          if (!picked) {
            await sock.sendMessage(jid, { text: '❌ Lagu tidak ditemukan. Coba judul yang lebih spesifik ya.' }, { quoted: msg }).catch(() => {});
            return;
          }
          selectedInfo = picked;
        }
      }

      if (!targetUrl) {
        const id = selectedInfo?.id;
        if (!id) throw new Error('Hasil pencarian tidak punya ID video.');
        targetUrl = `https://www.youtube.com/watch?v=${id}`;
      }

      // Cek durasi dari metadata pencarian (tanpa fetch metadata ekstra)
      const preDur = Number(selectedInfo?.duration || 0);
      if (preDur && preDur > (Number(config.maxDurationSeconds) || 600)) {
        await sock.sendMessage(jid, { text: `❌ Durasi lagu lebih dari ${Math.floor((Number(config.maxDurationSeconds) || 600) / 60)} menit, jadi tidak bisa dikirim.` }, { quoted: msg }).catch(() => {});
        return;
      }

      console.log(`[Music] download target=${targetUrl}`);
      const tDl = Date.now();
      const result = await downloadAudio(targetUrl, config);
      const dlMs = Date.now() - tDl;
      tempFile = result.filepath;
      const info = { ...(selectedInfo || {}), ...(result.info || {}) };

      const stat = fs.statSync(tempFile);
      const maxBytes = (Number(config.maxFileSizeMB) || MUSIC_MAX_MB) * 1024 * 1024;
      if (stat.size > maxBytes) {
        await sock.sendMessage(jid, { text: `❌ Ukuran audio melebihi ${config.maxFileSizeMB || MUSIC_MAX_MB} MB. Coba lagu yang lebih pendek.` }, { quoted: msg }).catch(() => {});
        return;
      }

      const caption = formatMusicCaption(info, targetUrl);
      const mimetype = tempFile.endsWith('.mp3') ? 'audio/mpeg' : 'audio/mp4';
      const tSend = Date.now();
      await sock.sendMessage(jid, {
        audio: { url: tempFile },
        mimetype,
        ptt: false,
      }, { quoted: msg });
      await sock.sendMessage(jid, { text: caption }, { quoted: msg }).catch(() => {});
      const sendMs = Date.now() - tSend;

      const usedId = String(info?.id || selectedInfo?.id || '').trim();
      if (usedId) {
        recentRandomIds.push(usedId);
        const keep = Math.max(20, Number(config.historySize) || 20);
        while (recentRandomIds.length > keep) recentRandomIds.shift();
        saveHistory();
      }

      const sizeMB = (stat.size / 1024 / 1024).toFixed(2);
      console.log(`[Music] sent ok id=${usedId || '-'} file=${path.basename(tempFile)} size=${sizeMB}MB dl_ms=${dlMs} send_ms=${sendMs} total_ms=${Date.now() - tTotal}`);
    } catch (err) {
      console.error('[Music] error:', err?.stack || err?.stderr || err?.message || err);
      console.error(`[Music] failed total_ms=${Date.now() - tTotal}`);
      const config2 = loadConfig();
      await sock.sendMessage(jid, { text: `❌ ${userErrorMessage(err, config2)}` }, { quoted: msg }).catch(() => {});
    } finally {
      cleanupFile(tempFile);
    }
  };

  const queued = activeDownloads >= MAX_CONCURRENT;
  if (queued) {
    await sock.sendMessage(jid, { text: '⏳ Antrean unduhan penuh, lagu kamu akan diproses sebentar lagi...' }, { quoted: msg }).catch(() => {});
  }

  const job = async () => {
    activeDownloads++;
    try { await run(); }
    finally {
      activeDownloads--;
      const next = queue.shift();
      if (next) void next().catch((err) => console.error('[Music] queued job error:', err?.stack || err?.message || err));
    }
  };

  if (queued) queue.push(job);
  else void job().catch((err) => console.error('[Music] job error:', err?.stack || err?.message || err));
}

export default handleMusicCommand;
