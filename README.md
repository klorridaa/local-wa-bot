# local-wa-bot

Bot WhatsApp lokal berbasis [Baileys](https://github.com/WhiskeySockets/Baileys) (WhatsApp Web API) + Gemini untuk fitur AI. Dirancang agar bisa dipindah ke device baru dengan langkah singkat.

> **Privasi:** repo ini sebaiknya PRIVATE. Jangan commit `.env`, folder sesi WhatsApp (`auth_info_baileys/`), data chat, atau log.

## Fitur / Command

Prefix default: `.` (bisa diubah di `.env`)

- `.menu` — daftar menu
- `.ping` — cek respon bot
- `.me` — info pengirim
- `.time` — waktu WIB
- `.uptime` — lama bot aktif
- `.info` — info bot
- `.echo <teks>` — ulangi teks
- `.tanya <pertanyaan>` — tanya AI (Gemini). Bisa reply pesan/gambar, baca link, dan pakai data real-time terbatas (cuaca/kurs/berita) bila tersedia.
- `.rekap [n|hari ini|2 jam]` — ringkasan chat (khusus owner). Kontrol: `.rekap on|off|hapus` (owner).
- `.ucapkan @orang [pesan]` — kirim ucapan ke orang yang di-tag/reply.
- `.stik` — foto jadi stiker (reply/kirim gambar dengan caption `.stik`)
- `.stika` — video/GIF jadi stiker animasi
- `.stiksou` — stiker suara (video/gambar + reply audio, atau audio saja)
- `.music <judul/link>` — cari/unduh audio YouTube lalu kirim ke WhatsApp. `.music` saja = acak dari `music-config.json`.

Catatan `.music`: maksimal 10 menit, maksimal 5 MB (bisa diubah), tolak playlist/livestream/link non-YouTube, antrean maksimal 2 unduhan.

## Persyaratan

- Node.js 20+
- ffmpeg
- Python 3 + pip (untuk yt-dlp)
- yt-dlp
- Koneksi internet

## Instalasi

### Termux (Android)
```bash
pkg update
pkg install -y git
git clone <URL_REPO_PRIVATE> local-wa-bot
cd local-wa-bot
bash setup.sh
```

### Linux / VPS (Debian/Ubuntu)
```bash
sudo apt-get update && sudo apt-get install -y git
git clone <URL_REPO_PRIVATE> local-wa-bot
cd local-wa-bot
bash setup.sh
```

### Windows (PowerShell)
```powershell
git clone <URL_REPO_PRIVATE> local-wa-bot
cd local-wa-bot
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

`setup.sh` / `setup.ps1` aman dijalankan berulang. Script akan memasang dependensi, meng-install yt-dlp, membuat `.env` dari `.env.example` **tanpa menimpa** `.env` yang sudah ada.

## Konfigurasi (.env)

Salin `.env.example` menjadi `.env` (setup sudah melakukan ini bila belum ada), lalu isi:

```env
GEMINI_API_KEY=...        # wajib untuk .tanya
GEMINI_MODEL=gemini-2.5-flash
WA_OWNER=628xxxxxxxxxx    # nomor owner (format angka)
WA_PHONE=628xxxxxxxxxx    # opsional, untuk pairing code
WA_PREFIX=.
WA_API_PORT=3210
WA_API_TOKEN=             # isi untuk mengamankan API lokal
MUSIC_MAX_MB=5
MUSIC_MAX_DURATION_SECONDS=600
TANYA_MAX_CHARS=4000
```

Jangan commit `.env`.

## Menjalankan

Perintah sama di semua OS (via npm scripts / pm2):

```bash
npm run dev      # jalan di foreground (disarankan saat pertama kali untuk scan QR/pairing)
npm run start    # jalan di background (pm2), auto-restart saat crash
npm run stop     # hentikan
npm run restart  # restart
npm run status   # status
npm run logs     # lihat log
npm run doctor   # cek dependensi/config
npm run update   # git pull + npm install + update yt-dlp + restart
```

### Login WhatsApp pertama kali
- Jalankan `npm run dev`.
- Jika `WA_PHONE` diisi: masukkan pairing code yang muncul di WhatsApp.
- Jika `WA_PHONE` kosong: scan QR yang muncul di terminal.
- Sesi tersimpan di folder `auth_info_baileys/` (jangan dihapus/commit).

## Pindah device

1. Di device baru: clone repo, jalankan setup, isi `.env`.
2. Jalankan `npm run dev` lalu scan QR / pairing ulang.
3. **Jangan** menyalin `auth_info_baileys/` ke device lain yang sedang aktif dengan sesi sama (bisa bentrok/logout). Satu sesi WhatsApp untuk satu instance aktif.

## Struktur penting

- `index.js` — bot utama (Baileys, command, API lokal)
- `ai.js` — Gemini / `.tanya`
- `music.js` — fitur `.music` (yt-dlp + ffmpeg)
- `sticker.js` — fitur stiker
- `tanya-tools.js` — tool real-time untuk `.tanya`
- `music-config.json` — daftar lagu acak `.music`
- `ecosystem.config.cjs` — config pm2 (1 instance)
- `scripts/` — botctl/doctor/update

## Masalah umum

- **Bot tidak merespon:** cek `npm run status` dan `npm run logs`. Pastikan hanya satu instance aktif.
- **QR/pairing muncul terus:** sesi invalid/logout; hapus `auth_info_baileys/` lalu login ulang (hanya jika memang ingin sesi baru).
- **`.music` gagal:** jalankan `npm run doctor`. Pastikan `yt-dlp` dan `ffmpeg` terpasang. Coba `python3 -m pip install -U yt-dlp`.
- **`.tanya` gagal:** cek `GEMINI_API_KEY` di `.env` dan kuota/model.
- **Error ffmpeg/libx265 di Termux:** jalankan `pkg upgrade`.
- **Port API bentrok:** ubah `WA_API_PORT` di `.env`.

## Keamanan

- Jangan tampilkan/commit isi `.env`.
- API lokal bind ke `127.0.0.1`. Isi `WA_API_TOKEN` jika port bisa diakses proses lain.
- Command sensitif (`.rekap`) dibatasi untuk owner (`WA_OWNER` / fromMe).
