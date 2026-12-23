$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

Write-Host "== local-wa-bot setup (Windows) =="

function Has($name) { return [bool](Get-Command $name -ErrorAction SilentlyContinue) }

if (-not (Has "node")) {
  if (Has "winget") {
    Write-Host "[*] Menginstall Node.js LTS via winget..."
    winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
  } else {
    Write-Host "[!] Node.js belum ada. Install manual dari https://nodejs.org (LTS), lalu jalankan setup lagi."
  }
}

if (-not (Has "ffmpeg")) {
  if (Has "winget") {
    Write-Host "[*] Menginstall ffmpeg via winget..."
    winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
  } else {
    Write-Host "[!] ffmpeg belum ada. Install manual lalu pastikan ada di PATH."
  }
}

if (-not (Has "python") -and -not (Has "py")) {
  if (Has "winget") {
    Write-Host "[*] Menginstall Python via winget..."
    winget install --id Python.Python.3.12 -e --accept-source-agreements --accept-package-agreements
  } else {
    Write-Host "[!] Python belum ada. Install manual dari https://python.org lalu jalankan setup lagi."
  }
}

Write-Host "[*] Install dependensi project..."
if (Has "npm") { npm install } else { Write-Host "[!] npm belum ada di PATH. Buka terminal baru setelah install Node, lalu jalankan setup lagi."; exit 1 }

Write-Host "[*] Install/update yt-dlp..."
$py = if (Has "python") { "python" } elseif (Has "py") { "py" } else { $null }
if ($py) {
  & $py -m pip install -U yt-dlp
} else {
  Write-Host "[!] Python belum ada, lewati yt-dlp."
}

if (-not (Test-Path ".env")) {
  Copy-Item ".env.example" ".env"
  Write-Host "[*] .env dibuat dari .env.example. Silakan isi nilai yang diperlukan."
} else {
  Write-Host "[*] .env sudah ada, tidak ditimpa."
}

New-Item -ItemType Directory -Force -Path "data/history" | Out-Null

Write-Host ""
Write-Host "Setup selesai."
Write-Host "Langkah berikutnya:"
Write-Host "1. Edit .env (isi GEMINI_API_KEY, WA_OWNER, dll)"
Write-Host "2. Jalankan: npm run dev    (foreground, untuk scan QR/pairing pertama)"
Write-Host "   atau:     npm run start  (pm2, jalan di background)"
Write-Host "3. Cek: npm run doctor"
