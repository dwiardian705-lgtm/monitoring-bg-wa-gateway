require("dotenv").config();
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const pino = require("pino");
const QRCode = require("qrcode");
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} = require("@whiskeysockets/baileys");
const { useMySQLAuthState } = require("./mysqlAuthState");

const IS_CLOUD_PAAS = Boolean(process.env.RENDER || process.env.KOYEB_APP_NAME || process.env.RAILWAY_ENVIRONMENT);
const HOST = (process.env.HOST || (IS_CLOUD_PAAS ? "0.0.0.0" : "127.0.0.1")).trim();
const PORT = parseInt(process.env.PORT || "3001", 10);
const WA_API_KEY = (process.env.WA_API_KEY || "").trim();
const AUTH_DIR = path.resolve(__dirname, process.env.AUTH_DIR || "auth_session");
const MYSQL_URL = (process.env.MYSQL_URL || "").trim();
const WA_SESSION_ID = (process.env.WA_SESSION_ID || "monitoring_bg").trim();

if (!WA_API_KEY || WA_API_KEY === "CHANGE_ME_WA_API_KEY" || WA_API_KEY.length < 16) {
  console.error("[SECURITY] WA_API_KEY wajib diisi minimal 16 karakter acak di .env sebelum menjalankan gateway.");
  process.exit(1);
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.json({ limit: "64kb" }));

// Basic security headers
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  next();
});

// Lightweight in-memory rate limiter (no external dependency)
const rateBuckets = new Map();
function createRateLimiter(maxRequests, windowMs) {
  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const key = `${req.path}:${ip}`;
    const now = Date.now();
    const entry = rateBuckets.get(key);
    if (!entry || now > entry.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (entry.count >= maxRequests) {
      return res.status(429).json({ success: false, message: "Terlalu banyak permintaan. Coba lagi sebentar." });
    }
    entry.count += 1;
    return next();
  };
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets.entries()) {
    if (now > v.resetAt) rateBuckets.delete(k);
  }
}, 60_000).unref();

function safeCompareSecret(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided), "utf8");
  const b = Buffer.from(String(expected), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function requireApiKey(req, res, next) {
  const provided = (req.headers["x-api-key"] || req.query.key || req.query.api_key || "").toString().trim();
  if (!safeCompareSecret(provided, WA_API_KEY)) {
    return res.status(403).json({ success: false, message: "Akses ditolak: X-API-Key tidak valid." });
  }
  return next();
}

let sock = null;
let connectionStatus = "connecting"; // connecting | qr | connected | disconnected
let latestQrDataUrl = "";
let connectedUser = null;
const startedAt = Date.now();

function normalizeIndonesianPhone(raw) {
  if (!raw) return "";
  let digits = String(raw).replace(/\D/g, "");
  if (!digits || digits.length < 8 || digits.length > 15) return "";
  if (digits.startsWith("0")) {
    digits = "62" + digits.slice(1);
  } else if (digits.startsWith("8")) {
    digits = "62" + digits;
  }
  return digits.length <= 15 ? digits : "";
}

let activeAuthStore = null;

async function startWhatsApp() {
  let state;
  let saveCreds;

  if (MYSQL_URL) {
    console.log(`[WA] Using persistent MySQL auth store (session=${WA_SESSION_ID})`);
    activeAuthStore = await useMySQLAuthState(MYSQL_URL, WA_SESSION_ID);
    state = activeAuthStore.state;
    saveCreds = activeAuthStore.saveCreds;
  } else {
    console.log(`[WA] Using local file auth store (${AUTH_DIR})`);
    fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
    const fileAuth = await useMultiFileAuthState(AUTH_DIR);
    state = fileAuth.state;
    saveCreds = fileAuth.saveCreds;
    activeAuthStore = null;
  }

  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["Monitoring BG", "Chrome", "1.0.0"],
    syncFullHistory: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      connectionStatus = "qr";
      connectedUser = null;
      try {
        latestQrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
      } catch (err) {
        console.error("Failed generating QR image:", err.message);
      }
      console.log(`[WA] QR siap. Buka /qr?key=<WA_API_KEY> untuk scan.`);
    }

    if (connection === "open") {
      connectionStatus = "connected";
      latestQrDataUrl = "";
      connectedUser = sock.user ? { id: sock.user.id, name: sock.user.name || "" } : null;
      console.log("[WA] Connected successfully:", connectedUser?.id || "ok");
    }

    if (connection === "close") {
      connectedUser = null;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      connectionStatus = "disconnected";
      console.log(`[WA] Connection closed (code=${statusCode}). Reconnect=${shouldReconnect}`);

      if (shouldReconnect) {
        setTimeout(() => {
          startWhatsApp().catch((err) => console.error("[WA] Reconnect error:", err.message));
        }, 3000);
      } else {
        console.log("[WA] Logged out. Clearing auth session and generating fresh QR...");
        try {
          if (activeAuthStore && activeAuthStore.clearAll) {
            await activeAuthStore.clearAll();
          } else {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          }
        } catch (e) {}
        setTimeout(() => {
          startWhatsApp().catch((err) => console.error("[WA] Restart error:", err.message));
        }, 2000);
      }
    }
  });
}

// 0. Minimal public health ping (exposes zero sensitive data)
app.get("/health", (req, res) => {
  res.json({ ok: true });
});

// 1. Protected status endpoint
app.get("/status", requireApiKey, (req, res) => {
  res.json({
    success: true,
    connected: connectionStatus === "connected",
    status: connectionStatus,
    storage: MYSQL_URL ? "mysql" : "local_file",
    user: connectedUser,
    hasQr: Boolean(latestQrDataUrl),
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
  });
});

// 2. Protected QR scan page (open /qr?key=YOUR_WA_API_KEY)
app.get("/qr", createRateLimiter(20, 60_000), requireApiKey, (req, res) => {
  if (connectionStatus === "connected") {
    return res.send(`<!DOCTYPE html>
<html lang="id"><head><meta charset="utf-8"><title>WhatsApp Gateway - Terhubung</title>
<style>body{font-family:Segoe UI,sans-serif;background:#f4f7fb;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#fff;padding:36px;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.1);text-align:center;max-width:400px}</style>
</head><body><div class="card">
<h2 style="color:#2f855a;margin-bottom:8px">✅ WhatsApp Terhubung</h2>
<p style="color:#475569;font-size:14px">Akun: <b>${connectedUser?.id || "-"}</b></p>
<p style="color:#64748b;font-size:13px">Gateway siap mengirim notifikasi Bilyet Giro.</p>
</div></body></html>`);
  }

  const qrBlock = latestQrDataUrl
    ? `<img src="${latestQrDataUrl}" alt="QR WhatsApp" style="width:280px;height:280px;border:1px solid #e2e8f0;border-radius:12px;">`
    : `<p style="color:#64748b;padding:40px 0;">Menyiapkan QR Code WhatsApp...</p>`;

  res.send(`<!DOCTYPE html>
<html lang="id"><head><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>Scan QR WhatsApp Gateway</title>
<style>body{font-family:Segoe UI,sans-serif;background:#f4f7fb;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#fff;padding:32px;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.1);text-align:center;max-width:400px}</style>
</head><body><div class="card">
<h2 style="color:#1a3a6b;margin-top:0">📱 Scan QR WhatsApp</h2>
<p style="color:#475569;font-size:13px">Buka WhatsApp di HP → <b>Perangkat Tertaut (Linked Devices)</b> → <b>Tautkan Perangkat</b>.</p>
${qrBlock}
<p style="color:#94a3b8;font-size:11.5px;margin-top:12px">Halaman ini otomatis refresh setiap 5 detik.</p>
</div></body></html>`);
});

// 3. Protected send WhatsApp message endpoint
app.post("/send", createRateLimiter(30, 60_000), requireApiKey, async (req, res) => {
  try {
    if (!sock || connectionStatus !== "connected") {
      return res.status(503).json({
        success: false,
        message: "WhatsApp belum terhubung. Scan QR terlebih dahulu di /qr.",
      });
    }

    const { phone, message } = req.body || {};
    const normalized = normalizeIndonesianPhone(phone);
    if (!normalized) {
      return res.status(400).json({ success: false, message: "Nomor HP tujuan tidak valid." });
    }
    const text = String(message || "").trim();
    if (!text) {
      return res.status(400).json({ success: false, message: "Isi pesan tidak boleh kosong." });
    }
    if (text.length > 4000) {
      return res.status(400).json({ success: false, message: "Pesan terlalu panjang (maksimal 4000 karakter)." });
    }

    const jid = `${normalized}@s.whatsapp.net`;
    const sent = await sock.sendMessage(jid, { text });

    return res.json({
      success: true,
      jid,
      messageId: sent?.key?.id || null,
      message: `Pesan WhatsApp terkirim ke ${normalized}`,
    });
  } catch (err) {
    console.error("[WA] Send error:", err.message || err);
    return res.status(500).json({
      success: false,
      message: "Gagal mengirim WhatsApp: " + (err?.message || String(err)),
    });
  }
});

// 4. Protected logout / reset session endpoint
app.post("/logout", createRateLimiter(5, 60_000), requireApiKey, async (req, res) => {
  try {
    if (sock) {
      await sock.logout();
    }
    return res.json({ success: true, message: "Session WhatsApp berhasil logout." });
  } catch (err) {
    return res.status(500).json({ success: false, message: err?.message || String(err) });
  }
});

app.listen(PORT, HOST, () => {
  console.log(`[WA Gateway] Listening securely on http://${HOST}:${PORT}`);
  startWhatsApp().catch((err) => console.error("[WA] Startup error:", err.message));
});
