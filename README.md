# WhatsApp Gateway Sendiri (100% Gratis — Node.js + Baileys)

Gateway REST API ringan (~60 MB RAM, tanpa Chrome/Puppeteer) untuk mengirim notifikasi WhatsApp otomatis dari Backend FastAPI cPanel.

## 1. Jalankan di Komputer Kantor / VPS Gratis
```bash
cd whatsapp-gateway
npm install
npm start
```
1. Buka browser ke `http://localhost:3001/qr`
2. Scan QR menggunakan WhatsApp di HP (**Perangkat Tertaut / Linked Devices**).
3. Cek status di `http://localhost:3001/status` → `"connected": true`.

## 2. Hubungkan ke Backend FastAPI di cPanel (Gratis via Cloudflare Tunnel)
Jika dijalankan di komputer lokal (bukan VPS dengan IP publik), jalankan Cloudflare Tunnel gratis (tanpa perlu akun):
```bash
cloudflared tunnel --url http://localhost:3001
```
Salin URL `https://xxxx.trycloudflare.com` yang muncul (atau gunakan Named Tunnel gratis dengan domain sendiri agar URL permanen), lalu masukkan ke `backend/.env` di cPanel:
```env
WA_ENABLED=true
WA_API_URL="https://xxxx.trycloudflare.com"
WA_API_KEY="SAMAKAN_DENGAN_WA_API_KEY_DI_GATEWAY"
```
Lalu **Restart Python App** di cPanel dan klik **💬 Tes Kirim WA** di halaman **⚙️ Kelola Admin**.
