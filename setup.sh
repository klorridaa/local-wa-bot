#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

echo "== local-wa-bot setup =="
echo "Folder: $ROOT"

is_termux() {
  [ -n "${TERMUX_VERSION:-}" ] || [[ "${PREFIX:-}" == *"com.termux"* ]] || command -v termux-info >/dev/null 2>&1
}

have() { command -v "$1" >/dev/null 2>&1; }

SUDO=""
if ! is_termux; then
  if [ "$(id -u)" -ne 0 ] && have sudo; then SUDO="sudo"; fi
fi

install_pkgs_linux() {
  if have apt-get; then
    $SUDO apt-get update -y
    $SUDO apt-get install -y nodejs npm ffmpeg python3 python3-pip ca-certificates curl git
  elif have dnf; then
    $SUDO dnf install -y nodejs npm ffmpeg python3 python3-pip git ca-certificates curl
  elif have yum; then
    $SUDO yum install -y nodejs npm ffmpeg python3 python3-pip git ca-certificates curl
  elif have pacman; then
    $SUDO pacman -Sy --noconfirm nodejs npm ffmpeg python python-pip git curl
  elif have apk; then
    $SUDO apk add --no-cache nodejs npm ffmpeg python3 py3-pip git curl ca-certificates
  else
    echo "[!] Tidak mengenali package manager Linux. Pasang manual: nodejs npm ffmpeg python3 python3-pip git"
  fi
}

if is_termux; then
  echo "[*] Terdeteksi Termux"
  pkg update -y || true
  pkg install -y nodejs ffmpeg python git ca-certificates || true
else
  echo "[*] Terdeteksi Linux/Unix"
  install_pkgs_linux
fi

echo "[*] Versi tool:"
node -v || true
npm -v || true
ffmpeg -version 2>/dev/null | head -1 || true
python3 --version 2>/dev/null || python --version 2>/dev/null || true

echo "[*] Install/update yt-dlp"
PY=python3
have python3 || PY=python
if have "$PY"; then
  "$PY" -m pip install -U yt-dlp || echo "[!] Gagal install yt-dlp via pip. Coba pasang manual."
else
  echo "[!] Python tidak ditemukan, lewati yt-dlp."
fi

echo "[*] Install dependensi project"
if [ -f package-lock.json ]; then
  npm install
else
  npm install
fi

if [ ! -f .env ]; then
  cp .env.example .env
  echo "[*] .env dibuat dari .env.example. Silakan isi nilai yang diperlukan."
else
  echo "[*] .env sudah ada, tidak ditimpa."
fi

mkdir -p data/history

echo ""
echo "✅ Setup selesai."
echo "Langkah berikutnya:"
echo "1. Edit .env (isi GEMINI_API_KEY, WA_OWNER, dll)"
echo "2. Jalankan: npm run dev    (foreground, untuk scan QR/pairing pertama)"
echo "   atau:     npm run start  (pm2, jalan di background)"
echo "3. Cek: npm run doctor"
