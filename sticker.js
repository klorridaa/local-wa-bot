import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { downloadMediaMessage, normalizeMessageContent } from '@whiskeysockets/baileys';

export const STICKER_PACK = 'AI Bot';
export const STICKER_AUTHOR = "AI Dev's";

function unwrapMessage(message) {
  if (normalizeMessageContent && typeof normalizeMessageContent === 'function') {
    const normalized = normalizeMessageContent(message);
    if (normalized) return normalized;
  }
  let m = message;
  for (let i = 0; i < 5 && m; i++) {
    const inner =
      m.ephemeralMessage?.message ||
      m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message ||
      m.viewOnceMessageV2Extension?.message ||
      m.documentWithCaptionMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m || {};
}

export function getMediaContext(msg) {
  const own = unwrapMessage(msg.message);

  const direct = {};
  for (const type of ['imageMessage', 'videoMessage', 'ptvMessage', 'stickerMessage', 'audioMessage', 'documentMessage']) {
    if (own[type]) direct[type] = own[type];
  }
  if (direct.documentMessage?.mimetype?.startsWith('video/') && !direct.videoMessage) {
    direct.ptvMessage = direct.documentMessage;
  } else if (direct.documentMessage?.mimetype?.startsWith('image/') && !direct.imageMessage) {
    direct.imageMessage = direct.documentMessage;
  }

  const contextTypes = ['extendedTextMessage', 'imageMessage', 'videoMessage', 'ptvMessage', 'documentMessage', 'stickerMessage', 'audioMessage'];
  let contextInfo = null;
  for (const type of contextTypes) {
    if (own[type]?.contextInfo?.quotedMessage) {
      contextInfo = own[type].contextInfo;
      break;
    }
  }
  const quoted = contextInfo?.quotedMessage;
  const quotedTypes = {};
  if (quoted) {
    for (const type of ['imageMessage', 'videoMessage', 'ptvMessage', 'stickerMessage', 'audioMessage', 'documentMessage']) {
      if (quoted[type]) quotedTypes[type] = quoted[type];
    }
    if (quotedTypes.documentMessage?.mimetype?.startsWith('video/') && !quotedTypes.videoMessage) {
      quotedTypes.ptvMessage = quotedTypes.documentMessage;
    } else if (quotedTypes.documentMessage?.mimetype?.startsWith('image/') && !quotedTypes.imageMessage) {
      quotedTypes.imageMessage = quotedTypes.documentMessage;
    }
  }

  const directPtv = direct.ptvMessage ? { ...direct.ptvMessage, mimetype: direct.ptvMessage.mimetype || 'video/mp4' } : null;
  const quotedPtv = quotedTypes.ptvMessage ? { ...quotedTypes.ptvMessage, mimetype: quotedTypes.ptvMessage.mimetype || 'video/mp4' } : null;

  const video = direct.videoMessage
    ? { stanzaId: msg.key?.id || 'direct-media', type: 'videoMessage', media: direct.videoMessage }
    : directPtv
      ? { stanzaId: msg.key?.id || 'direct-media', type: 'ptvMessage', media: directPtv }
    : quotedTypes.videoMessage
      ? { stanzaId: contextInfo?.stanzaId || contextInfo?.stanzaID || 'quoted-media', participant: contextInfo?.participant, type: 'videoMessage', media: quotedTypes.videoMessage }
    : quotedPtv
      ? { stanzaId: contextInfo?.stanzaId || contextInfo?.stanzaID || 'quoted-media', participant: contextInfo?.participant, type: 'ptvMessage', media: quotedPtv }
      : null;

  const image = direct.imageMessage
    ? { stanzaId: msg.key?.id || 'direct-media', type: 'imageMessage', media: direct.imageMessage }
    : quotedTypes.imageMessage
      ? { stanzaId: contextInfo?.stanzaId || contextInfo?.stanzaID || 'quoted-media', participant: contextInfo?.participant, type: 'imageMessage', media: quotedTypes.imageMessage }
      : null;

  const audio = direct.audioMessage
    ? { stanzaId: msg.key?.id || 'direct-media', type: 'audioMessage', media: direct.audioMessage }
    : quotedTypes.audioMessage
      ? { stanzaId: contextInfo?.stanzaId || contextInfo?.stanzaID || 'quoted-media', participant: contextInfo?.participant, type: 'audioMessage', media: quotedTypes.audioMessage }
      : null;

  if (video && audio) return { video, audio, mode: 'videoAudio' };
  if (video) return { ...video, mode: 'video' };
  if (audio && image) return { image, audio, mode: 'imageAudio' };
  if (audio) return { ...audio, mode: 'audio' };
  if (image) return { ...image, mode: 'image' };

  for (const type of ['stickerMessage']) {
    if (direct[type]) return { stanzaId: msg.key?.id || 'direct-media', type, media: direct[type], mode: 'sticker' };
    if (quotedTypes[type]) return { stanzaId: contextInfo?.stanzaId || 'quoted-media', participant: contextInfo?.participant, type, media: quotedTypes[type], mode: 'sticker' };
  }
  return null;
}

function runFfmpeg(args, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('ffmpeg timeout'));
    }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim().slice(-500) || `ffmpeg exited ${code}`));
    });
  });
}

async function convertImage(inputPath) {
  const output = path.join(os.tmpdir(), `sticker-${process.pid}-${Date.now()}.webp`);
  await runFfmpeg([
    '-y', '-i', inputPath,
    '-vframes', '1',
    '-vf', 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512',
    '-compression_level', '6', '-quality', '70',
    output,
  ], 30000);
  return output;
}

async function convertAnimated(inputPath) {
  const tries = [
    { fps: 12, quality: 70, duration: 15 },
    { fps: 10, quality: 58, duration: 15 },
    { fps: 8, quality: 45, duration: 15 },
    { fps: 6, quality: 35, duration: 15 },
  ];

  for (const opts of tries) {
    const output = path.join(os.tmpdir(), `sticker-anim-${process.pid}-${Date.now()}-${opts.fps}.webp`);
    await runFfmpeg([
      '-y', '-t', String(opts.duration), '-i', inputPath,
      '-vf', `fps=${opts.fps},scale=512:512:force_original_aspect_ratio=increase:flags=lanczos,crop=512:512`,
      '-c:v', 'libwebp_anim', '-loop', '0', '-preset', 'default', '-quality', String(opts.quality), '-an',
      '-fs', '950k', output,
    ], 60000);

    const size = fs.statSync(output).size;
    if (size < 1024 * 1024) return output;
    try { fs.unlinkSync(output); } catch {}
  }

  throw new Error('hasil WebP animasi melebihi 1 MB setelah penurunan quality/fps');
}

async function probeHasAudio(inputPath) {
  return new Promise((resolve) => {
    const child = spawn('ffprobe', [
      '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', inputPath,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(false); }, 15000);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', () => { clearTimeout(timer); resolve(false); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim().length > 0);
      else {
        console.error('[ffprobe audio]', (stderr || '').trim().slice(-200));
        resolve(false);
      }
    });
  });
}

async function probeDuration(inputPath) {
  return new Promise((resolve) => {
    const child = spawn('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', inputPath,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(0); }, 15000);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.on('error', () => { clearTimeout(timer); resolve(0); });
    child.on('close', () => {
      clearTimeout(timer);
      const n = Number.parseFloat(String(stdout).trim());
      resolve(Number.isFinite(n) && n > 0 ? n : 0);
    });
  });
}

async function convertSound(inputPath) {
  const output = path.join(os.tmpdir(), `sticker-sound-${process.pid}-${Date.now()}.ogg`);
  await runFfmpeg([
    '-y', '-t', '15', '-i', inputPath,
    '-vn', '-c:a', 'libopus', '-b:a', '48k', '-ac', '1', '-ar', '48000',
    '-avoid_negative_ts', 'make_zero', output,
  ], 30000);
  return output;
}

let transparentStickerCache = null;

async function createTransparentSticker() {
  if (transparentStickerCache) return transparentStickerCache;
  const output = path.join(os.tmpdir(), `transparent-sound-sticker-${process.pid}.webp`);
  await runFfmpeg([
    '-y', '-f', 'lavfi', '-i', 'color=c=black@0:s=512x512:d=0.2:r=1',
    '-vframes', '1', '-c:v', 'libwebp_anim', '-loop', '1', '-preset', 'default', '-quality', '70',
    '-pix_fmt', 'rgba', '-fs', '950k', output,
  ], 30000);
  transparentStickerCache = fs.readFileSync(output);
  try { fs.unlinkSync(output); } catch {}
  return transparentStickerCache;
}

async function createAnimatedTransparentSticker(durationSeconds = 15) {
  const d = Math.max(0.2, Math.min(15, Number(durationSeconds) || 15));
  const output = path.join(os.tmpdir(), `transparent-sound-anim-${process.pid}-${Date.now()}.webp`);
  await runFfmpeg([
    '-y', '-f', 'lavfi', '-i', `color=c=black@0:s=512x512:d=${d}:r=8`,
    '-c:v', 'libwebp_anim', '-loop', '0', '-preset', 'default', '-quality', '70', '-pix_fmt', 'rgba', '-fs', '950k',
    output,
  ], 30000);
  return output;
}

async function convertAnimatedForSound(inputPath, durationSeconds = 15, loopInput = false) {
  const d = Math.max(0.2, Math.min(15, Number(durationSeconds) || 15));
  const attempts = [
    { fps: 10, quality: 70 },
    { fps: 8, quality: 65 },
    { fps: 6, quality: 55 },
    { fps: 6, quality: 40 },
  ];

  for (const attempt of attempts) {
    const output = path.join(os.tmpdir(), `sound-sticker-anim-${process.pid}-${Date.now()}-${attempt.fps}.webp`);
    const args = ['-y'];
    if (loopInput) args.push('-stream_loop', '-1');
    args.push(
      '-t', String(d),
      '-i', inputPath,
      '-vf', `fps=${attempt.fps},scale=512:512:force_original_aspect_ratio=increase,crop=512:512:(iw-512)/2:(ih-512)/2,setsar=1`,
      '-c:v', 'libwebp_anim', '-loop', '0', '-preset', 'default', '-an',
      '-quality', String(attempt.quality), '-pix_fmt', 'yuva420p', '-fs', '950k', output,
    );
    await runFfmpeg(args, 45000);
    const size = fs.statSync(output).size;
    if (size < 1024 * 1024) return output;
    try { fs.unlinkSync(output); } catch {}
  }

  throw new Error('hasil WebP animasi melebihi 1 MB setelah penurunan quality/fps');
}

export async function makeSticker(sock, msg, kind, recentAudio = null) {
  const mediaContext = getMediaContext(msg);

  if (kind === 'photo') {
    if (!mediaContext || !mediaContext.mode?.startsWith('image')) {
      return { ok: false, error: 'Kirim atau reply foto dengan .stik' };
    }
  } else if (kind === 'animated') {
    if (!mediaContext || (mediaContext.mode !== 'video' && mediaContext.mode !== 'videoAudio')) {
      // allow videoAudio? no, .stika expects video; but videoAudio means video present - still video
      if (!mediaContext || !String(mediaContext.mode || '').startsWith('video')) {
        return { ok: false, error: 'Kirim atau reply video (termasuk catatan video) dengan .stika' };
      }
    }
  } else if (kind === 'soundSticker') {
    if (!mediaContext && !recentAudio) {
      return { ok: false, error: 'Tidak ada suaranya. Reply sebuah audio, atau pakai video yang ada suaranya' };
    }
  }

  let stickerPath = null;
  let soundPath = null;
  let inputPath = null;
  let audioInputPath = null;

  const downloadItem = async (item) => {
    if (!item) throw new Error('media tidak tersedia');
    let downloadMsg;
    if (item.participant) {
      const downloadType = item.type === 'ptvMessage' ? 'videoMessage' : item.type;
      downloadMsg = {
        key: { remoteJid: msg.key.remoteJid, fromMe: false, id: item.stanzaId, participant: item.participant },
        message: { [downloadType]: item.media },
      };
    } else {
      const downloadType = item.type === 'ptvMessage' ? 'videoMessage' : item.type;
      downloadMsg = { key: msg.key, message: { [downloadType]: item.media } };
    }
    return await downloadMediaMessage(downloadMsg, 'buffer', {});
  };

  try {
    if (kind === 'soundSticker') {
      console.log('[.stiksou][diag] mediaContext.mode=', mediaContext?.mode || null, 'keys=', mediaContext ? Object.keys(mediaContext) : null);
      // Tentukan sumber visual dan suara terpisah
      const visualVideo = (mediaContext?.mode === 'video' || mediaContext?.mode === 'videoAudio') ? mediaContext.video || mediaContext : null;
      const visualImage = (mediaContext?.mode === 'image' || mediaContext?.mode === 'imageAudio') ? mediaContext.image || mediaContext : null;
      // Audio prioritas: audio reply/terlampir (menang atas suara video) -> suara bawaan video -> recentAudio (hanya mode gambar) -> tidak ada
      let audioItem = (mediaContext?.mode === 'videoAudio' || mediaContext?.mode === 'imageAudio' || mediaContext?.mode === 'audio') ? (mediaContext.audio || mediaContext) : null;
      const audioFromReplyOrDirect = Boolean(audioItem);
      console.log('[.stiksou][diag] visualVideo=', Boolean(visualVideo), 'visualImage=', Boolean(visualImage), 'audioFromReplyOrDirect=', audioFromReplyOrDirect, 'recentAudio=', Boolean(recentAudio));

      // Untuk visual video saja tanpa audio terpisah, cek suara bawaan video
      let videoHasOwnAudio = false;
      let videoBuffer = null;
      if (visualVideo) {
        videoBuffer = await downloadItem(visualVideo);
        inputPath = path.join(os.tmpdir(), `wa-media-video-${process.pid}-${Date.now()}.bin`);
        fs.writeFileSync(inputPath, videoBuffer);
        videoHasOwnAudio = await probeHasAudio(inputPath);
        console.log('[.stiksou] visual=video', `hasOwnAudio=${videoHasOwnAudio}`, `quotedAudio=${audioFromReplyOrDirect}`);
      } else if (visualImage) {
        console.log('[.stiksou] visual=image', `quotedAudio=${audioFromReplyOrDirect}`, `recentAudio=${Boolean(recentAudio)}`);
      } else {
        console.log('[.stiksou] visual=none', `quotedAudio=${audioFromReplyOrDirect}`);
      }

      // Aturan suara: 1 reply/direct audio menang, 2 sudah termasuk, 3 suara bawaan video, 4 recentAudio hanya gambar, 5 tidak ada
      if (!audioItem && visualVideo && videoHasOwnAudio) {
        audioItem = { fromVideo: true };
      }
      if (!audioItem && visualImage && recentAudio) {
        audioItem = recentAudio;
        console.log('[.stiksou] audio=recentAudio(same-chat-2min)');
      }
      if (!audioItem && !visualVideo && !visualImage && recentAudio) {
        // fallback aman: audio recent tanpa visual -> transparan + audio
        audioItem = recentAudio;
        console.log('[.stiksou] audio=recentAudio(fallback-no-visual)');
      }

      if (!audioItem) {
        if (visualVideo) {
          return { ok: false, error: 'Tidak ada suaranya. Reply sebuah audio, atau pakai video yang ada suaranya. Kalau mau stiker video tanpa suara, pakai .stika saja' };
        }
        return { ok: false, error: 'Tidak ada suaranya. Reply sebuah audio, atau pakai video yang ada suaranya' };
      }

      // Siapkan audio
      let oggPath = null;
      let audioDurationSec = 15;
      if (audioItem.fromVideo) {
        // suara dari video
        audioDurationSec = await probeDuration(inputPath);
        audioDurationSec = Math.max(0.2, Math.min(15, audioDurationSec || 15));
        oggPath = await convertSound(inputPath);
        console.log('[.stiksou] audio=from-video', `duration=${audioDurationSec}s`);
      } else {
        const audioBuffer = await downloadItem(audioItem);
        if (audioBuffer.length > 10 * 1024 * 1024) {
          return { ok: false, error: 'Audionya terlalu besar (maks 10 MB)' };
        }
        audioInputPath = path.join(os.tmpdir(), `wa-audio-${process.pid}-${Date.now()}.bin`);
        fs.writeFileSync(audioInputPath, audioBuffer);
        audioDurationSec = await probeDuration(audioInputPath);
        audioDurationSec = Math.max(0.2, Math.min(15, audioDurationSec || 15));
        oggPath = await convertSound(audioInputPath);
        console.log('[.stiksou] audio=separate', `quotedOrDirect=${audioFromReplyOrDirect}`, `duration=${audioDurationSec}s`, `inputBytes=${audioBuffer.length}`);
      }
      soundPath = oggPath;
      const ogg = fs.readFileSync(oggPath);
      if (!ogg?.length) throw new Error('audio suara kosong');
      if (ogg.length > 1000000) throw new Error(`audio suara terlalu besar: ${ogg.length} byte`);

      // Siapkan visual
      if (visualVideo) {
        const videoDuration = await probeDuration(inputPath);
        const needLoop = videoDuration > 0 && videoDuration < audioDurationSec;
        stickerPath = await convertAnimatedForSound(inputPath, audioDurationSec, needLoop);
        console.log('[.stiksou] visual=video-anim', `videoDuration=${videoDuration}s`, `target=${audioDurationSec}s`, `loop=${needLoop}`);
      } else if (visualImage) {
        const imageBuffer = await downloadItem(visualImage);
        const imgPath = path.join(os.tmpdir(), `wa-image-${process.pid}-${Date.now()}.bin`);
        fs.writeFileSync(imgPath, imageBuffer);
        try {
          stickerPath = await convertImage(imgPath);
        } finally {
          try { fs.unlinkSync(imgPath); } catch {}
        }
        console.log('[.stiksou] visual=image-static');
      } else {
        stickerPath = await createAnimatedTransparentSticker(audioDurationSec);
        console.log('[.stiksou] visual=transparent', `duration=${audioDurationSec}s`);
      }

      const sticker = fs.readFileSync(stickerPath);
      if (!sticker?.length) throw new Error('hasil konversi stiker kosong');
      if (sticker.length >= 1024 * 1024) throw new Error(`hasil stiker terlalu besar: ${sticker.length} byte`);
      console.log('[.stiksou] result', `stickerBytes=${sticker.length}`, `soundBytes=${ogg.length}`);
      return { ok: true, type: 'soundSticker', sticker, sound: ogg, pack: STICKER_PACK, author: STICKER_AUTHOR };
    }

    if (kind === 'photo') {
      const imageItem = mediaContext?.mode === 'imageAudio' ? mediaContext.image : mediaContext;
      const buffer = await downloadItem(imageItem);
      inputPath = path.join(os.tmpdir(), `wa-image-${process.pid}-${Date.now()}.bin`);
      fs.writeFileSync(inputPath, buffer);
      stickerPath = await convertImage(inputPath);
    } else {
      const videoItem = mediaContext?.mode === 'videoAudio' ? mediaContext.video : mediaContext;
      const buffer = await downloadItem(videoItem);
      inputPath = path.join(os.tmpdir(), `wa-media-${process.pid}-${Date.now()}.bin`);
      fs.writeFileSync(inputPath, buffer);
      stickerPath = await convertAnimated(inputPath);
    }

    const sticker = fs.readFileSync(stickerPath);
    if (!sticker?.length) throw new Error('hasil konversi kosong');
    if (kind === 'photo' && sticker.length >= 500 * 1024) throw new Error(`hasil foto terlalu besar: ${sticker.length} byte`);
    return { ok: true, type: 'sticker', sticker, pack: STICKER_PACK, author: STICKER_AUTHOR };
  } catch (err) {
    console.error('[Sticker] error:', err?.stack || err?.message || err);
    if (kind === 'soundSticker') return { ok: false, error: 'Gagal membuat stiker suara, coba lagi ya' };
    return { ok: false, error: 'Gagal membuat stiker, coba lagi ya' };
  } finally {
    for (const p of [inputPath, audioInputPath, stickerPath, soundPath]) {
      if (p) { try { fs.unlinkSync(p); } catch {} }
    }
  }
}
