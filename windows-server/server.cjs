/**
 * KangBas Local YouTube Live Streaming Server (Windows 10)
 * Versi 4 — Stabilitas Koneksi RTMP/RTMPS, Diagnostik I/O, Pemulihan Listrik Padam & Adaptive Bitrate
 *
 * Perbaikan utama v4:
 * - Menghapus opsi -rw_timeout di output RTMP yang memicu kegagalan/abort antar-build FFmpeg
 * - Pre-flight DNS IPv4 + uji TCP RTMP sebelum spawn FFmpeg & failover otomatis ke backup/RTMPS (port 443)
 * - Pengawasan stall FFmpeg berbasis -progress pipe:1 (tidak pernah menyalakan status LIVE palsu sebelum frame terkirim)
 * - Klasifikasi error stderr lengkap (tidak menimpa penyebab asli dengan baris "Error opening output files: I/O error")
 * - Verifikasi ukuran & integritas file cache pasca listrik padam (.meta.json + ffprobe + cek ruang disk)
 * - Reconnect cerdas dengan stepped backoff (5s -> 10s -> 20s, maks 3x) & reset setelah stabil >= 60 detik
 */

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const dns = require('dns');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const app = express();
const PORT = Number(process.env.PORT || 3001);
const API_SECRET = (process.env.API_SECRET || '').trim();
const REQUIRE_API_KEY = String(process.env.REQUIRE_API_KEY || 'true') === 'true';
const DEFAULT_RTMP_URL = process.env.YOUTUBE_RTMP_URL || 'rtmp://a.rtmp.youtube.com/live2';
const DEFAULT_ENCODER = process.env.DEFAULT_ENCODER || 'libx264';
const DEFAULT_RESOLUTION = process.env.DEFAULT_RESOLUTION || '1280x720';
const DEFAULT_FPS = Number(process.env.DEFAULT_FPS || 30);
const DEFAULT_VIDEO_BITRATE = Number(process.env.DEFAULT_VIDEO_BITRATE_KBPS || 2500);
const DEFAULT_AUDIO_BITRATE = Number(process.env.DEFAULT_AUDIO_BITRATE_KBPS || 128);
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 2048);
const ENV_MAX_UPLOAD_KBPS = Number(process.env.MAX_UPLOAD_KBPS || 0);
const MAX_CACHED_DRIVE_FILES = Number(process.env.MAX_CACHED_DRIVE_FILES || 5);
const MIN_FREE_DISK_MB = Number(process.env.MIN_FREE_DISK_MB || 300);

const VIDEOS_DIR = path.resolve(process.env.VIDEOS_DIR || path.join(__dirname, 'videos'));
const LOGS_DIR = path.resolve(process.env.LOGS_DIR || path.join(__dirname, 'logs'));
const ALLOWED_VIDEO_EXT = new Set(['.mp4', '.mkv', '.mov', '.flv', '.ts', '.webm']);

for (const dir of [VIDEOS_DIR, LOGS_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

// Bersihkan file sementara (.part) & cache 0-byte sisa mati lampu sebelum server melayani request
function cleanupStalePartFiles() {
  try {
    for (const name of fs.readdirSync(VIDEOS_DIR)) {
      const fullPath = path.join(VIDEOS_DIR, name);
      if (name.endsWith('.part')) {
        try {
          fs.unlinkSync(fullPath);
        } catch {
          // Abaikan bila masih terkunci
        }
      } else if (name.startsWith('gdrive_') && ALLOWED_VIDEO_EXT.has(path.extname(name).toLowerCase())) {
        try {
          const stat = fs.statSync(fullPath);
          if (stat.size < 65536) {
            fs.unlinkSync(fullPath);
            try { fs.unlinkSync(fullPath + '.meta.json'); } catch {}
          }
        } catch {
          // Abaikan
        }
      }
    }
  } catch {
    // Abaikan
  }
}
cleanupStalePartFiles();

const allowedOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (allowedOrigins.length === 0 || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Origin tidak diizinkan oleh CORS: ' + origin));
    },
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key'],
  })
);

app.use(express.json({ limit: '2mb' }));

const storage = multer.diskStorage({
  destination(_req, _file, cb) {
    cb(null, VIDEOS_DIR);
  },
  filename(_req, file, cb) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const safeExt = ALLOWED_VIDEO_EXT.has(ext) ? ext : '.mp4';
    const baseName =
      path
        .basename(file.originalname || 'video', ext)
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64) || 'video';
    cb(null, baseName + '_' + Date.now() + safeExt);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  fileFilter(_req, file, cb) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_VIDEO_EXT.has(ext)) {
      return cb(new Error('Format file tidak didukung. Gunakan: ' + Array.from(ALLOWED_VIDEO_EXT).join(', ')));
    }
    cb(null, true);
  },
});

/** Map stream aktif/riwayat terbaru: id -> entry */
const activeStreams = new Map();
let cachedUploadCheck = { kbps: null, testedAt: 0 };

function maskSecret(text, secrets) {
  let out = String(text || '');
  const list = Array.isArray(secrets) ? secrets : [secrets];
  for (const s of list) {
    if (s) {
      out = out.split(String(s)).join('***SECRET***');
    }
  }
  out = out.replace(/rtmps?:\/\/[^\s]+/gi, 'rtmp://a.rtmp.youtube.com/live2/***STREAM_KEY***');
  return out;
}

function writePersistentLog(line) {
  try {
    const dateStr = new Date().toISOString().slice(0, 10);
    const logFile = path.join(LOGS_DIR, `stream-${dateStr}.log`);
    fs.appendFile(logFile, line + os.EOL, () => {});
  } catch {
    // Abaikan error tulis log disk
  }
}

function appendStreamLog(entry, line, secretsToMask) {
  const clean = maskSecret(String(line || '').trim(), secretsToMask);
  if (!clean) return;
  const formatted = '[' + new Date().toLocaleTimeString('id-ID') + '] ' + clean;
  entry.logs.push(formatted);
  if (entry.logs.length > 160) {
    entry.logs.shift();
  }
  writePersistentLog(`[${entry.id}] ${formatted}`);
}

function resolveSafeVideoPath(filename) {
  const cleanName = path.basename(String(filename || ''));
  const resolved = path.resolve(VIDEOS_DIR, cleanName);
  if (!resolved.startsWith(VIDEOS_DIR + path.sep)) {
    return null;
  }
  return resolved;
}

function isValidHttpOrStreamUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl));
    return ['http:', 'https:', 'rtmp:', 'rtmps:', 'rtsp:'].includes(parsed.protocol);
  } catch {
    return false;
  }
}

function isValidRtmpBase(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl));
    return parsed.protocol === 'rtmp:' || parsed.protocol === 'rtmps:';
  } catch {
    return false;
  }
}

function isValidYoutubeStreamKey(rawKey) {
  return /^[a-zA-Z0-9._-]{4,200}$/.test(String(rawKey || '').trim());
}

function safeCompareSecret(provided, expected) {
  const bufA = Buffer.from(String(provided || ''), 'utf8');
  const bufB = Buffer.from(String(expected || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractCandidateKey(req) {
  const headerKey = req.headers['x-api-key'] || req.headers['x-relay-secret'];
  const authHeader = String(req.headers['authorization'] || '');
  const bearerKey = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  return String(headerKey || bearerKey || '').trim();
}

function requireAuth(req, res, next) {
  if (!REQUIRE_API_KEY || !API_SECRET) {
    return next();
  }
  const candidate = extractCandidateKey(req);
  if (!candidate || !safeCompareSecret(candidate, API_SECRET)) {
    return res.status(401).json({
      ok: false,
      error: 'Akses ditolak. Header x-api-key tidak valid atau belum dikirim.',
    });
  }
  return next();
}

function getDiskSpaceStats(targetDir = VIDEOS_DIR) {
  try {
    if (typeof fs.statfsSync === 'function') {
      const stat = fs.statfsSync(targetDir);
      const freeBytes = Number(stat.bavail) * Number(stat.bsize);
      const totalBytes = Number(stat.blocks) * Number(stat.bsize);
      return {
        freeMb: Math.round(freeBytes / (1024 * 1024)),
        totalMb: Math.round(totalBytes / (1024 * 1024)),
      };
    }
  } catch {
    // Abaikan bila OS/Node versi lama tidak mendukung statfsSync
  }
  return { freeMb: null, totalMb: null };
}

function checkFfmpegVersion() {
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-version'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      if (err) {
        return resolve({ available: false, version: null });
      }
      const firstLine = String(stdout || '').split(/\r?\n/)[0] || 'FFmpeg tersedia';
      return resolve({ available: true, version: firstLine.trim() });
    });
  });
}

function sampleCpuPercent(durationMs = 220) {
  return new Promise((resolve) => {
    const start = os.cpus();
    setTimeout(() => {
      const end = os.cpus();
      let idleDiff = 0;
      let totalDiff = 0;
      for (let i = 0; i < Math.min(start.length, end.length); i++) {
        const s = start[i].times;
        const e = end[i].times;
        const sTotal = s.user + s.nice + s.sys + s.idle + s.irq;
        const eTotal = e.user + e.nice + e.sys + e.idle + e.irq;
        idleDiff += Math.max(0, e.idle - s.idle);
        totalDiff += Math.max(0, eTotal - sTotal);
      }
      if (totalDiff <= 0) return resolve(0);
      return resolve(Math.round(((totalDiff - idleDiff) / totalDiff) * 100));
    }, durationMs);
  });
}

function listWindowsFfmpegPids() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve([]);
    execFile('tasklist', ['/FI', 'IMAGENAME eq ffmpeg.exe', '/FO', 'CSV', '/NH'], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) return resolve([]);
      const pids = [];
      for (const line of String(stdout).split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || /^INFO:/i.test(trimmed)) continue;
        const cols = trimmed.split(',').map((c) => c.replace(/^"|"$/g, '').trim());
        const pid = Number(cols[1]);
        if (Number.isInteger(pid) && pid > 0) {
          pids.push(pid);
        }
      }
      resolve(pids);
    });
  });
}

async function getSystemStats() {
  const cpuPercent = await sampleCpuPercent(180);
  const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeRamMb = Math.round(os.freemem() / (1024 * 1024));
  const usedRamMb = Math.max(0, totalRamMb - freeRamMb);
  const ffmpegPids = await listWindowsFfmpegPids();
  const uploadKbps = cachedUploadCheck.kbps;
  const disk = getDiskSpaceStats(VIDEOS_DIR);

  return {
    cpuCores: os.cpus().length,
    cpuPercent,
    ramTotalMb: totalRamMb,
    ramUsedMb: usedRamMb,
    ramFreeMb: freeRamMb,
    ramUsedPercent: totalRamMb > 0 ? Math.round((usedRamMb / totalRamMb) * 100) : 0,
    diskFreeMb: disk.freeMb,
    diskTotalMb: disk.totalMb,
    ffmpegProcessCount: ffmpegPids.length,
    ffmpegPids,
    uploadKbps,
    uploadMbps: uploadKbps ? Number((uploadKbps / 1000).toFixed(2)) : null,
  };
}

function buildRtmpCandidateBases(primaryBase) {
  const cleanPrimary = String(primaryBase || DEFAULT_RTMP_URL).trim().replace(/\/+$/, '');
  const list = [cleanPrimary];
  if (cleanPrimary.includes('a.rtmp.youtube.com')) {
    list.push('rtmp://b.rtmp.youtube.com/live2?backup=1');
    list.push('rtmps://a.rtmps.youtube.com:443/live2');
  } else if (cleanPrimary.startsWith('rtmp://')) {
    list.push('rtmps://a.rtmps.youtube.com:443/live2');
  }
  return Array.from(new Set(list));
}

function buildRtmpTargetUrl(baseUrl, streamKey) {
  const cleanKey = encodeURIComponent(String(streamKey).trim());
  const raw = String(baseUrl || DEFAULT_RTMP_URL).trim();
  const qIndex = raw.indexOf('?');
  if (qIndex === -1) {
    return raw.replace(/\/+$/, '') + '/' + cleanKey;
  }
  const basePath = raw.slice(0, qIndex).replace(/\/+$/, '');
  const queryPart = raw.slice(qIndex);
  return basePath + '/' + cleanKey + queryPart;
}

function testTcpEndpoint(rtmpBaseUrl, timeoutMs = 4500) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(rtmpBaseUrl);
    } catch {
      return resolve({ ok: false, baseUrl: rtmpBaseUrl, reason: 'URL RTMP tidak valid' });
    }
    const host = parsed.hostname;
    const defaultPort = parsed.protocol === 'rtmps:' ? 443 : 1935;
    const port = parsed.port ? Number(parsed.port) : defaultPort;

    // Paksa resolusi IPv4 terlebih dahulu agar tidak nyangkut di rute IPv6 Windows yang putus pasca mati lampu
    dns.lookup(host, { family: 4 }, (dnsErr, ipv4Address) => {
      const targetHost = !dnsErr && ipv4Address ? ipv4Address : host;
      const started = Date.now();
      const socket = net.createConnection({ host: targetHost, port });
      let settled = false;

      const finish = (ok, reason) => {
        if (settled) return;
        settled = true;
        try { socket.destroy(); } catch {}
        resolve({
          ok,
          baseUrl: rtmpBaseUrl,
          host,
          resolvedIp: ipv4Address || null,
          port,
          latencyMs: Date.now() - started,
          reason: reason || null,
        });
      };

      socket.setTimeout(timeoutMs);
      socket.on('connect', () => finish(true, null));
      socket.on('timeout', () => finish(false, `Timeout menghubungi ${host}:${port} (>${timeoutMs}ms)`));
      socket.on('error', (err) => finish(false, `${err.code || 'NET_ERR'}: ${err.message}`));
    });
  });
}

async function selectReachableRtmpBase(candidates) {
  const results = [];
  for (const base of candidates) {
    const check = await testTcpEndpoint(base, 4500);
    results.push(check);
    if (check.ok) {
      return { selectedBase: base, check, results };
    }
  }
  return { selectedBase: null, check: results[0] || null, results };
}

function measureUploadSpeedKbps(forceRefresh = false) {
  if (ENV_MAX_UPLOAD_KBPS > 0) {
    cachedUploadCheck = { kbps: ENV_MAX_UPLOAD_KBPS, testedAt: Date.now() };
    return Promise.resolve(ENV_MAX_UPLOAD_KBPS);
  }
  const ageMs = Date.now() - cachedUploadCheck.testedAt;
  if (!forceRefresh && cachedUploadCheck.kbps && ageMs < 5 * 60 * 1000) {
    return Promise.resolve(cachedUploadCheck.kbps);
  }

  const hasActiveLive = Array.from(activeStreams.values()).some(
    (s) => s.status === 'live' || s.status === 'connecting'
  );
  if (hasActiveLive && cachedUploadCheck.kbps && !forceRefresh) {
    return Promise.resolve(cachedUploadCheck.kbps);
  }

  return new Promise((resolve) => {
    const payload = Buffer.alloc(1024 * 1024, 0x61);
    const startMs = Date.now();
    const req = https.request(
      'https://speed.cloudflare.com/__up',
      {
        method: 'POST',
        timeout: 8000,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': payload.length,
          'User-Agent': 'KangBasServer/4.0',
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          const elapsedSec = Math.max(0.1, (Date.now() - startMs) / 1000);
          const kbps = Math.round((payload.length * 8) / 1000 / elapsedSec);
          cachedUploadCheck = { kbps, testedAt: Date.now() };
          resolve(kbps);
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(cachedUploadCheck.kbps || null);
    });
    req.on('error', () => {
      resolve(cachedUploadCheck.kbps || null);
    });
    req.write(payload);
    req.end();
  });
}

function parseFrameRate(raw) {
  if (typeof raw !== 'string' || !raw.includes('/')) return null;
  const [numStr, denStr] = raw.split('/');
  const num = Number(numStr);
  const den = Number(denStr);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return null;
  const fps = num / den;
  return fps > 0 && fps <= 240 ? Number(fps.toFixed(2)) : null;
}

function probeMediaFile(inputTarget) {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', inputTarget],
      { timeout: 12000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        try {
          const parsed = JSON.parse(String(stdout));
          const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
          const videoStream = streams.find((s) => s.codec_type === 'video');
          const audioStream = streams.find((s) => s.codec_type === 'audio');
          if (!videoStream) return resolve(null);

          const rawBitrate = Number(videoStream.bit_rate || parsed.format?.bit_rate || 0);
          const bitrateKbps =
            Number.isFinite(rawBitrate) && rawBitrate > 0 ? Math.round(rawBitrate / 1000) : null;
          const sampleRateNum = Number(audioStream?.sample_rate || 0);

          resolve({
            videoCodec: videoStream.codec_name ? String(videoStream.codec_name).toLowerCase() : null,
            pixFmt: videoStream.pix_fmt ? String(videoStream.pix_fmt).toLowerCase() : null,
            width: typeof videoStream.width === 'number' ? videoStream.width : null,
            height: typeof videoStream.height === 'number' ? videoStream.height : null,
            fps: parseFrameRate(videoStream.avg_frame_rate) ?? parseFrameRate(videoStream.r_frame_rate),
            bitrateKbps,
            durationSec: parsed.format?.duration ? Number(parsed.format.duration) : null,
            audioCodec: audioStream?.codec_name ? String(audioStream.codec_name).toLowerCase() : null,
            audioSampleRate: Number.isFinite(sampleRateNum) && sampleRateNum > 0 ? sampleRateNum : null,
            audioChannels: typeof audioStream?.channels === 'number' ? audioStream.channels : null,
          });
        } catch {
          resolve(null);
        }
      }
    );
  });
}

function readCacheMeta(filePath) {
  try {
    const metaPath = filePath + '.meta.json';
    if (!fs.existsSync(metaPath)) return null;
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

function writeCacheMeta(filePath, sizeBytes) {
  try {
    const metaPath = filePath + '.meta.json';
    fs.writeFileSync(
      metaPath,
      JSON.stringify({ sizeBytes, downloadedAt: new Date().toISOString() }),
      'utf8'
    );
  } catch {
    // Abaikan gagal tulis metadata ringan
  }
}

function removeCachedVideoWithMeta(filePath) {
  try { fs.unlinkSync(filePath); } catch {}
  try { fs.unlinkSync(filePath + '.meta.json'); } catch {}
}

function extractDriveFileIdFromUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl));
    const idParam = parsed.searchParams.get('id');
    if (idParam && /^[a-zA-Z0-9_-]{10,120}$/.test(idParam)) return idParam;
    const pathMatch = parsed.pathname.match(/\/(?:d|files)\/([a-zA-Z0-9_-]{10,120})/);
    if (pathMatch) return pathMatch[1];
  } catch {
    return null;
  }
  return null;
}

function extractDriveConfirmUrl(html, originalUrl) {
  const actionMatch = html.match(/<form[^>]+id="download-form"[^>]+action="([^"]+)"/i);
  const actionBase = actionMatch ? actionMatch[1].replace(/&amp;/g, '&') : originalUrl.split('?')[0];
  const params = new URLSearchParams();
  const inputRegex = /<input[^>]+type="hidden"[^>]+name="([^"]+)"[^>]+value="([^"]*)"/gi;
  let match;
  while ((match = inputRegex.exec(html)) !== null) {
    params.set(match[1], match[2]);
  }
  if (!params.get('confirm')) params.set('confirm', 't');
  const sep = actionBase.includes('?') ? '&' : '?';
  return actionBase + sep + params.toString();
}

function cleanupOldDriveCache(exceptPath) {
  try {
    const inUsePaths = new Set(
      Array.from(activeStreams.values())
        .filter((s) => ['preparing', 'connecting', 'live'].includes(s.status))
        .map((s) => s.localFilePath)
        .filter(Boolean)
    );
    if (exceptPath) inUsePaths.add(exceptPath);

    const cachedFiles = fs
      .readdirSync(VIDEOS_DIR)
      .filter((name) => name.startsWith('gdrive_') && ALLOWED_VIDEO_EXT.has(path.extname(name).toLowerCase()))
      .map((name) => {
        const fullPath = path.join(VIDEOS_DIR, name);
        const stat = fs.statSync(fullPath);
        return { fullPath, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    const now = Date.now();
    cachedFiles.forEach((item, index) => {
      if (inUsePaths.has(item.fullPath)) return;
      const isTooOld = now - item.mtimeMs > 24 * 60 * 60 * 1000;
      const exceedsQuota = index >= MAX_CACHED_DRIVE_FILES;
      if (isTooOld || exceedsQuota) {
        removeCachedVideoWithMeta(item.fullPath);
      }
    });
  } catch {
    // Abaikan error cleanup
  }
}

function downloadHttpToFile(urlString, destPath, entry, redirectDepth = 0, secretsToMask = []) {
  return new Promise((resolve, reject) => {
    if (entry.manualStop || entry.status === 'stopped') {
      return reject(new Error('Dihentikan oleh pengguna saat mengunduh.'));
    }
    if (redirectDepth > 8) {
      return reject(new Error('Terlalu banyak pengalihan URL Google Drive.'));
    }

    const parsed = new URL(urlString);
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(
      urlString,
      {
        timeout: 45000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) KangBasServer/4.0',
        },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, urlString).toString();
          return downloadHttpToFile(nextUrl, destPath, entry, redirectDepth + 1, secretsToMask)
            .then(resolve)
            .catch(reject);
        }

        if (res.statusCode !== 200) {
          res.resume();
          return reject(
            new Error(
              `Gagal mengunduh video dari Google Drive (HTTP ${res.statusCode}). Pastikan link diatur ke "Siapa saja yang memiliki link - Viewer".`
            )
          );
        }

        const contentType = String(res.headers['content-type'] || '').toLowerCase();
        if (contentType.includes('text/html')) {
          let html = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            if (html.length < 250000) html += chunk;
          });
          res.on('end', () => {
            if (/id="download-form"|confirm=/i.test(html)) {
              const confirmUrl = extractDriveConfirmUrl(html, urlString);
              downloadHttpToFile(confirmUrl, destPath, entry, redirectDepth + 1, secretsToMask)
                .then(resolve)
                .catch(reject);
            } else {
              reject(
                new Error(
                  'Google Drive mengembalikan halaman HTML (bukan video). Pastikan file tidak dibatasi atau melebihi kuota unduhan Google Drive.'
                )
              );
            }
          });
          return;
        }

        const totalBytes = Number(res.headers['content-length'] || 0);
        const disk = getDiskSpaceStats(VIDEOS_DIR);
        if (disk.freeMb !== null) {
          const neededMb = totalBytes > 0 ? Math.ceil(totalBytes / (1024 * 1024)) + 150 : MIN_FREE_DISK_MB;
          if (disk.freeMb < neededMb) {
            res.resume();
            return reject(
              new Error(
                `Ruang disk di folder videos/ tidak cukup (tersisa ${disk.freeMb} MB, butuh minimal ${neededMb} MB). Kosongkan ruang hardisk atau hapus video cache lama.`
              )
            );
          }
        }

        const tempPath = destPath + '.part';
        try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}
        const fileStream = fs.createWriteStream(tempPath);
        entry.downloadStream = res;

        let downloadedBytes = 0;
        let lastLoggedPct = -10;
        let lastLogTime = 0;
        let streamAborted = false;

        res.on('aborted', () => {
          streamAborted = true;
        });

        res.on('data', (chunk) => {
          if (entry.manualStop || entry.status === 'stopped') {
            streamAborted = true;
            req.destroy();
            fileStream.destroy();
            return;
          }
          downloadedBytes += chunk.length;
          const mb = (downloadedBytes / (1024 * 1024)).toFixed(1);
          const now = Date.now();
          if (totalBytes > 0) {
            const pct = Math.min(100, Math.round((downloadedBytes / totalBytes) * 100));
            entry.downloadProgress = pct;
            if (pct - lastLoggedPct >= 10 || now - lastLogTime > 4000) {
              lastLoggedPct = pct;
              lastLogTime = now;
              const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
              appendStreamLog(
                entry,
                `Mengunduh video Google Drive ke server (${pct}% · ${mb}/${totalMb} MB)...`,
                secretsToMask
              );
            }
          } else if (now - lastLogTime > 4000) {
            lastLogTime = now;
            appendStreamLog(entry, `Mengunduh video Google Drive ke server (${mb} MB)...`, secretsToMask);
          }
        });

        res.pipe(fileStream);

        fileStream.on('close', () => {
          entry.downloadStream = null;
          if (entry.manualStop || entry.status === 'stopped' || streamAborted) {
            try { fs.unlinkSync(tempPath); } catch {}
            return reject(new Error('Unduhan Google Drive terhenti sebelum selesai.'));
          }
          if (totalBytes > 0 && downloadedBytes < totalBytes) {
            try { fs.unlinkSync(tempPath); } catch {}
            return reject(
              new Error(
                `File unduhan tidak lengkap (${downloadedBytes}/${totalBytes} byte). Koneksi ke Google Drive terputus di tengah jalan.`
              )
            );
          }
          if (downloadedBytes < 65536) {
            try { fs.unlinkSync(tempPath); } catch {}
            return reject(new Error('Ukuran file hasil unduhan terlalu kecil (< 64 KB) atau bukan video valid.'));
          }
          try {
            if (fs.existsSync(destPath)) {
              fs.unlinkSync(destPath);
            }
            fs.renameSync(tempPath, destPath);
            writeCacheMeta(destPath, downloadedBytes);
            entry.downloadProgress = 100;
            resolve(destPath);
          } catch (err) {
            try { fs.unlinkSync(tempPath); } catch {}
            reject(err);
          }
        });

        fileStream.on('error', (err) => {
          entry.downloadStream = null;
          try { fs.unlinkSync(tempPath); } catch {}
          reject(err);
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Timeout saat mengunduh file dari Google Drive.'));
    });

    req.on('error', (err) => {
      entry.downloadStream = null;
      reject(err);
    });
  });
}

function buildAdaptiveLadder(probe, systemStats, requestedMode) {
  const cpuCores = systemStats.cpuCores || 2;
  const uploadKbps = systemStats.uploadKbps;
  const safeUploadBudgetKbps =
    uploadKbps && uploadKbps > 0 ? Math.round(uploadKbps * 0.62) : 3500;

  const sourceW = probe?.width || 1280;
  const sourceH = probe?.height || 720;
  const sourceFps = probe?.fps || 30;
  const sourceBitrate = probe?.bitrateKbps || null;

  const isSourceH264Compatible = Boolean(
    probe &&
      probe.videoCodec === 'h264' &&
      probe.pixFmt === 'yuv420p' &&
      sourceW > 0 &&
      sourceH > 0 &&
      sourceFps <= 60.5
  );
  const isAudioAacCompatible = Boolean(
    probe &&
      probe.audioCodec === 'aac' &&
      (probe.audioSampleRate === 44100 || probe.audioSampleRate === 48000) &&
      probe.audioChannels === 2
  );

  const cpuPreset = cpuCores <= 2 ? 'superfast' : 'veryfast';
  const cpuThreads = Math.max(1, Math.min(4, cpuCores));
  const x264Profile = cpuCores <= 2 ? 'main' : 'high';

  const ladder = [
    {
      tierIndex: 0,
      name: '360p Darurat',
      targetMaxW: 640,
      targetMaxH: 360,
      targetFps: 24,
      targetBitrateKbps: 650,
      targetAudioKbps: 96,
      canCopyVideo: false,
      canCopyAudio: false,
      cpuPreset,
      cpuThreads,
      x264Profile,
    },
    {
      tierIndex: 1,
      name: '480p Ringan Stabil',
      targetMaxW: 854,
      targetMaxH: 480,
      targetFps: 25,
      targetBitrateKbps: 1000,
      targetAudioKbps: 128,
      canCopyVideo: false,
      canCopyAudio: false,
      cpuPreset,
      cpuThreads,
      x264Profile,
    },
    {
      tierIndex: 2,
      name: '720p Adaptif Stabil',
      targetMaxW: 1280,
      targetMaxH: 720,
      targetFps: 25,
      targetBitrateKbps: 1600,
      targetAudioKbps: 128,
      canCopyVideo: false,
      canCopyAudio: false,
      cpuPreset,
      cpuThreads,
      x264Profile,
    },
    {
      tierIndex: 3,
      name: '720p HD',
      targetMaxW: 1280,
      targetMaxH: 720,
      targetFps: 30,
      targetBitrateKbps: 2200,
      targetAudioKbps: 128,
      canCopyVideo: false,
      canCopyAudio: false,
      cpuPreset,
      cpuThreads,
      x264Profile,
    },
  ];

  const maxCopyBitrate = Math.min(4500, safeUploadBudgetKbps - 128);
  const canUseDirectCopy = Boolean(
    isSourceH264Compatible &&
      sourceBitrate &&
      sourceBitrate <= maxCopyBitrate &&
      sourceW <= 1920 &&
      sourceH <= 1080
  );

  if (canUseDirectCopy) {
    ladder.push({
      tierIndex: 4,
      name: `Asli Direct Copy (${sourceW}x${sourceH})`,
      targetMaxW: sourceW,
      targetMaxH: sourceH,
      targetFps: Math.min(60, Math.round(sourceFps) || 30),
      targetBitrateKbps: sourceBitrate,
      targetAudioKbps: 128,
      canCopyVideo: true,
      canCopyAudio: isAudioAacCompatible,
      cpuPreset,
      cpuThreads,
      x264Profile,
    });
  } else if (cpuCores >= 4 && safeUploadBudgetKbps >= 4800 && sourceW >= 1920) {
    ladder.push({
      tierIndex: 4,
      name: '1080p Full HD',
      targetMaxW: 1920,
      targetMaxH: 1080,
      targetFps: 30,
      targetBitrateKbps: 4200,
      targetAudioKbps: 128,
      canCopyVideo: false,
      canCopyAudio: false,
      cpuPreset,
      cpuThreads,
      x264Profile,
    });
  }

  const enriched = ladder.map((t) => {
    const effW = t.canCopyVideo ? sourceW : Math.min(t.targetMaxW, sourceW);
    const effH = t.canCopyVideo ? sourceH : Math.min(t.targetMaxH, sourceH);
    return {
      ...t,
      targetMaxrateKbps: t.targetBitrateKbps,
      targetBufsizeKbps: t.targetBitrateKbps * 2,
      effectiveResolution: `${effW}x${effH}`,
      totalBudgetKbps: t.targetBitrateKbps + t.targetAudioKbps,
    };
  });

  let maxAllowedIdx = enriched.findIndex((t) => t.totalBudgetKbps > safeUploadBudgetKbps);
  maxAllowedIdx = maxAllowedIdx === -1 ? enriched.length - 1 : Math.max(0, maxAllowedIdx - 1);

  let initialIdx = maxAllowedIdx;
  if (requestedMode === '480p') {
    initialIdx = Math.min(1, maxAllowedIdx);
  } else if (requestedMode === '720p') {
    const copyTier = enriched.findIndex((t) => t.canCopyVideo && t.targetMaxH <= 720);
    initialIdx = copyTier !== -1 && copyTier <= maxAllowedIdx ? copyTier : Math.min(3, maxAllowedIdx);
  } else if (requestedMode === '1080p') {
    initialIdx = maxAllowedIdx;
  } else {
    const topTier = enriched[maxAllowedIdx];
    if (topTier && topTier.canCopyVideo) {
      initialIdx = maxAllowedIdx;
    } else if (cpuCores <= 2) {
      initialIdx = Math.min(2, maxAllowedIdx);
    } else {
      initialIdx = maxAllowedIdx;
    }
  }

  return {
    ladder: enriched,
    initialIdx,
    maxAllowedIdx,
    safeUploadBudgetKbps,
  };
}

function buildFfmpegArgs(options) {
  const { sourceType, inputTarget, rtmpTarget, loop, encoder, profile, hasAudio = true } = options;

  // Gunakan -loglevel info agar pesan koneksi RTMP sebelum "Error opening output files: I/O error" terekam jelas
  const args = ['-hide_banner', '-loglevel', 'info', '-progress', 'pipe:1', '-nostats', '-fflags', '+genpts'];
  const needsSilentAudio = sourceType !== 'test' && hasAudio === false;

  if (sourceType === 'file') {
    args.push('-re');
    if (loop) {
      args.push('-stream_loop', '-1');
    }
    args.push('-i', inputTarget);
  } else if (sourceType === 'url') {
    args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', '-re');
    if (loop) {
      args.push('-stream_loop', '-1');
    }
    args.push('-i', inputTarget);
  } else {
    const size = profile.effectiveResolution || '1280x720';
    args.push('-f', 'lavfi', '-i', `testsrc=size=${size}:rate=${profile.targetFps}`);
    args.push('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100');
  }

  // Jika file video sumber tidak punya track audio, suntikkan audio hening 44.1kHz stereo agar YouTube tidak mendeteksi audio 0 kbps
  if (needsSilentAudio) {
    args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
    args.push('-map', '0:v:0', '-map', '1:a:0');
    if (!loop) {
      args.push('-shortest');
    }
  }

  if (profile.canCopyVideo) {
    args.push('-c:v', 'copy');
  } else {
    const gop = profile.targetFps * 2;
    const scaleFilter =
      `scale='min(${profile.targetMaxW},iw)':'min(${profile.targetMaxH},ih)':force_original_aspect_ratio=decrease,` +
      `scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1`;

    args.push('-vf', scaleFilter, '-r', String(profile.targetFps), '-c:v', encoder || DEFAULT_ENCODER);

    if (encoder === 'libx264' || !encoder) {
      args.push(
        '-preset', profile.cpuPreset || 'superfast',
        '-tune', 'zerolatency',
        '-profile:v', profile.x264Profile || 'main',
        '-threads', String(profile.cpuThreads || 2),
        '-x264-params', 'nal-hrd=cbr'
      );
    } else if (encoder === 'h264_nvenc') {
      args.push('-preset', 'p4', '-tune', 'll');
    }

    args.push(
      '-b:v', `${profile.targetBitrateKbps}k`,
      '-minrate', `${profile.targetBitrateKbps}k`,
      '-maxrate', `${profile.targetMaxrateKbps}k`,
      '-bufsize', `${profile.targetBufsizeKbps}k`,
      '-pix_fmt', 'yuv420p',
      '-g', String(gop),
      '-keyint_min', String(profile.targetFps),
      '-sc_threshold', '0'
    );
  }

  if (profile.canCopyAudio && !needsSilentAudio) {
    args.push('-c:a', 'copy');
  } else if (needsSilentAudio) {
    args.push(
      '-c:a', 'aac',
      '-b:a', `${Math.max(128, profile.targetAudioKbps || 128)}k`,
      '-ar', '44100',
      '-ac', '2'
    );
  } else {
    args.push(
      '-af', 'aresample=async=1:first_pts=0',
      '-c:a', 'aac',
      '-b:a', `${profile.targetAudioKbps}k`,
      '-ar', '44100',
      '-ac', '2'
    );
  }

  // Jangan pasang -rw_timeout sebagai output option sebelum -f flv rtmp:// karena memicu Option not found / I/O abort di beberapa build FFmpeg;
  // pengawasan stall ditangani watchdog -progress Node.js
  args.push('-flvflags', 'no_duration_filesize', '-f', 'flv', rtmpTarget);
  return args;
}

function classifyFfmpegFailure(errorLines, exitCode) {
  const joined = (errorLines || []).join(' | ');
  if (/option rw_timeout not found|unrecognized option/i.test(joined)) {
    return {
      fatal: true,
      networkError: false,
      corruptInput: false,
      message: 'Versi FFmpeg menolak salah satu parameter argumen. Perbarui server relay ke versi terbaru.',
    };
  }
  if (/no space left on device|disk full/i.test(joined)) {
    return {
      fatal: true,
      networkError: false,
      corruptInput: false,
      message: 'Penyimpanan disk komputer penuh. Kosongkan ruang disk terlebih dahulu.',
    };
  }
  if (/permission denied|access is denied|sharing violation/i.test(joined)) {
    return {
      fatal: true,
      networkError: false,
      corruptInput: false,
      message: 'Akses file ditolak atau file video sedang terkunci oleh proses lain di Windows.',
    };
  }
  if (/invalid data found|moov atom not found|corrupt|could not find codec parameters/i.test(joined)) {
    return {
      fatal: true,
      networkError: false,
      corruptInput: true,
      message: 'File video di server rusak/tidak lengkap (kemungkinan akibat listrik padam). Hapus cache & ulangi MULAI LIVE.',
    };
  }
  if (/failed to publish|netstream\.publish\.badname|unauthorized|rejected|authentication failed/i.test(joined)) {
    return {
      fatal: true,
      networkError: false,
      corruptInput: false,
      message: 'Server YouTube menolak Stream Key Anda (kunci tidak valid, belum aktif, atau sedang dipakai siaran lain).',
    };
  }
  if (/connection refused|timed out|network is unreachable|cannot open connection|name resolution|getaddrinfo|tls|ssl/i.test(joined)) {
    return {
      fatal: false,
      networkError: true,
      corruptInput: false,
      message: `Koneksi RTMP ke YouTube gagal/terputus (${(errorLines || []).slice(-2).join(' · ') || 'timeout'}).`,
    };
  }
  if (/error opening output files: i\/o error|input\/output error|broken pipe|end of file/i.test(joined)) {
    const context = (errorLines || []).slice(-3).join(' · ');
    return {
      fatal: false,
      networkError: true,
      corruptInput: false,
      message: `YouTube RTMP gagal menerima aliran (I/O error). Periksa Stream Key di YouTube Studio & koneksi port 1935/443. Detail: ${context}`,
    };
  }
  return {
    fatal: false,
    networkError: true,
    corruptInput: false,
    message: (errorLines || []).slice(-2).join(' · ') || `Proses FFmpeg berhenti (kode: ${exitCode}).`,
  };
}

function stopMonitorTimers(entry) {
  if (entry.reconnectTimer) {
    clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = null;
  }
  if (entry.adaptiveTimer) {
    clearInterval(entry.adaptiveTimer);
    entry.adaptiveTimer = null;
  }
  if (entry.watchdogTimer) {
    clearInterval(entry.watchdogTimer);
    entry.watchdogTimer = null;
  }
}

function stopFfmpegChildOnly(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) {
      return resolve();
    }

    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      resolve();
    };

    child.once('close', done);

    try {
      if (child.stdin && child.stdin.writable) {
        child.stdin.write('q\n');
        child.stdin.end();
      }
    } catch {}

    try {
      child.kill('SIGTERM');
    } catch {}

    const pid = child.pid;
    const forceTimer = setTimeout(() => {
      try {
        if (child.exitCode === null) {
          if (process.platform === 'win32' && pid) {
            execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => done());
          } else {
            child.kill('SIGKILL');
            done();
          }
        } else {
          done();
        }
      } catch {
        done();
      }
    }, 1800);
    if (forceTimer.unref) forceTimer.unref();
  });
}

async function stopStreamProcess(entry, reason = 'Dihentikan oleh pengguna.') {
  entry.manualStop = true;
  entry.youtubeConnection = 'Terputus';
  stopMonitorTimers(entry);

  if (entry.downloadStream) {
    try {
      entry.downloadStream.destroy();
    } catch {}
    entry.downloadStream = null;
  }

  entry.status = 'stopped';
  entry.endedAt = new Date().toISOString();

  await stopFfmpegChildOnly(entry.process);
  appendStreamLog(entry, reason, entry.secretsToMask);
}

async function cleanupOrphanFfmpegOnWindows() {
  if (process.platform !== 'win32') return;
  const trackedPids = new Set(
    Array.from(activeStreams.values())
      .filter((s) => s.status === 'live' || s.status === 'connecting')
      .map((s) => s.process?.pid)
      .filter(Boolean)
  );
  const allPids = await listWindowsFfmpegPids();
  for (const pid of allPids) {
    if (!trackedPids.has(pid)) {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    }
  }
}

function parseProgressOutput(entry, chunkText) {
  entry.progressBuffer = (entry.progressBuffer || '') + chunkText;
  const lines = entry.progressBuffer.split(/\r?\n/);
  entry.progressBuffer = lines.pop() || '';

  for (const rawLine of lines) {
    const idx = rawLine.indexOf('=');
    if (idx === -1) continue;
    const key = rawLine.slice(0, idx).trim();
    const val = rawLine.slice(idx + 1).trim();

    if (key === 'frame') {
      const n = Number(val);
      if (Number.isFinite(n)) {
        const prevFrame = entry.metrics.frame || 0;
        entry.metrics.frame = n;
        if (n > prevFrame) {
          entry.metrics.lastFrameAdvanceAt = Date.now();
        }
        if (n > 0 && !entry.manualStop && entry.status === 'connecting') {
          entry.status = 'live';
          entry.liveStartedAtMs = Date.now();
          entry.youtubeConnection = 'Terhubung';
          appendStreamLog(
            entry,
            `Koneksi RTMP YouTube terhubung dan frame mulai terkirim (${entry.activeRtmpBase}).`,
            entry.secretsToMask
          );
        }
      }
    } else if (key === 'fps') {
      const n = Number(val);
      if (Number.isFinite(n)) entry.metrics.fps = n;
    } else if (key === 'bitrate') {
      const match = val.match(/([\d.]+)\s*kbits\/s/i);
      if (match) entry.metrics.bitrateKbps = Number(match[1]);
    } else if (key === 'speed') {
      const match = val.match(/([\d.]+)x/i);
      if (match) {
        const sp = Number(match[1]);
        entry.metrics.speed = sp;
        entry.metrics.speedOk = sp >= 0.92;
        entry.metrics.lastUpdatedAt = Date.now();
      }
    } else if (key === 'out_time') {
      entry.metrics.outTime = val;
    } else if (key === 'drop_frames') {
      const n = Number(val);
      if (Number.isFinite(n)) entry.metrics.dropFrames = n;
    }
  }
}

function startWatchdog(entry, child) {
  if (entry.watchdogTimer) clearInterval(entry.watchdogTimer);

  entry.watchdogTimer = setInterval(async () => {
    if (entry.manualStop || entry.switchingProcess || entry.process !== child || child.exitCode !== null) {
      return;
    }

    const now = Date.now();

    // 1. Jika status 'live' >= 60 detik tanpa putus, reset counter reconnect agar siaran berjam-jam tahan gangguan sesaat
    if (entry.status === 'live' && entry.liveStartedAtMs && now - entry.liveStartedAtMs >= 60000 && entry.reconnectAttempts > 0) {
      entry.reconnectAttempts = 0;
    }

    // 2. Jika masih 'connecting' (frame === 0) > 25 detik, berarti koneksi RTMP macet/ditolak YouTube
    if (entry.status === 'connecting' && entry.spawnedAtMs && now - entry.spawnedAtMs > 25000 && (entry.metrics.frame || 0) === 0) {
      appendStreamLog(
        entry,
        'Timeout koneksi RTMP (>25 detik tanpa frame terkirim ke YouTube). Menghentikan proses macet & mencoba failover...',
        entry.secretsToMask
      );
      entry.errorLines.push('Connection timed out during RTMP handshake (>25s)');
      await stopFfmpegChildOnly(child);
      return;
    }

    // 3. Jika sedang 'live' namun frame tidak bertambah > 35 detik (soket RTMP hang diam-diam)
    if (
      entry.status === 'live' &&
      entry.metrics.lastFrameAdvanceAt &&
      now - entry.metrics.lastFrameAdvanceAt > 35000
    ) {
      appendStreamLog(
        entry,
        'Aliran frame FFmpeg macet >35 detik (kemungkinan soket RTMP putus diam-diam). Menyambung ulang...',
        entry.secretsToMask
      );
      entry.errorLines.push('RTMP stream stalled >35s without frame progress');
      await stopFfmpegChildOnly(child);
    }
  }, 5000);
}

function startAdaptiveMonitor(entry) {
  if (entry.adaptiveTimer) clearInterval(entry.adaptiveTimer);
  if (entry.requestedMode !== 'auto') return;

  entry.adaptiveTimer = setInterval(async () => {
    if (entry.manualStop || entry.isSwitchingTier || !['live'].includes(entry.status)) return;
    if (!entry.adaptiveLadder || entry.adaptiveLadder.length <= 1) return;

    const now = Date.now();
    const sys = await getSystemStats();
    entry.lastSystemStats = sys;

    const currentProfile = entry.adaptiveLadder[entry.currentTierIdx];
    const speed = entry.metrics.speed;
    const bitrateKbps = entry.metrics.bitrateKbps;
    const expectedMinBitrate = Math.round(currentProfile.targetBitrateKbps * 0.65);

    const isSlowEncoding = typeof speed === 'number' && speed < 0.92 && entry.metrics.frame > 40;
    const isBitrateDropping =
      typeof bitrateKbps === 'number' &&
      bitrateKbps > 0 &&
      bitrateKbps < expectedMinBitrate &&
      entry.metrics.frame > 60;
    const isCpuOverloaded = sys.cpuPercent >= 92 && isSlowEncoding;

    if (isSlowEncoding || isBitrateDropping || isCpuOverloaded) {
      entry.slowStreak += 1;
      entry.healthyStreak = 0;
    } else if (typeof speed === 'number' && speed >= 0.98 && sys.cpuPercent < 78 && sys.ramFreeMb >= 350) {
      entry.healthyStreak += 1;
      entry.slowStreak = 0;
    } else {
      entry.slowStreak = Math.max(0, entry.slowStreak - 1);
    }

    const sinceLastChangeMs = now - (entry.lastTierChangeAt || 0);

    if (entry.slowStreak >= 3 && sinceLastChangeMs >= 45000 && entry.currentTierIdx > 0) {
      const nextIdx = entry.currentTierIdx - 1;
      const nextProfile = entry.adaptiveLadder[nextIdx];
      entry.slowStreak = 0;
      entry.healthyStreak = 0;
      entry.isSwitchingTier = true;
      appendStreamLog(
        entry,
        `Adaptive: kecepatan/upload melemah (speed=${speed}x, bitrate=${bitrateKbps}k, CPU=${sys.cpuPercent}%). Menurunkan ke ${nextProfile.name} (${nextProfile.targetBitrateKbps}k).`,
        entry.secretsToMask
      );
      await switchStreamProfile(entry, nextIdx);
      entry.isSwitchingTier = false;
      return;
    }

    if (
      entry.healthyStreak >= 18 &&
      sinceLastChangeMs >= 180000 &&
      entry.currentTierIdx < entry.maxAllowedIdx
    ) {
      const nextIdx = entry.currentTierIdx + 1;
      const nextProfile = entry.adaptiveLadder[nextIdx];
      entry.healthyStreak = 0;
      entry.slowStreak = 0;
      entry.isSwitchingTier = true;
      appendStreamLog(
        entry,
        `Adaptive: koneksi & CPU stabil >3 menit (CPU=${sys.cpuPercent}%, speed=${speed}x). Menaikkan bertahap ke ${nextProfile.name} (${nextProfile.targetBitrateKbps}k).`,
        entry.secretsToMask
      );
      await switchStreamProfile(entry, nextIdx);
      entry.isSwitchingTier = false;
    }
  }, 10000);
}

async function switchStreamProfile(entry, nextTierIdx) {
  if (entry.manualStop || entry.status === 'stopped') return;
  entry.currentTierIdx = nextTierIdx;
  entry.lastTierChangeAt = Date.now();
  entry.switchingProcess = true;
  await stopFfmpegChildOnly(entry.process);
  entry.switchingProcess = false;
  if (!entry.manualStop && entry.status !== 'stopped') {
    await spawnFfmpegForEntry(
      entry,
      entry.resolvedSourceType,
      entry.resolvedInputTarget,
      entry.adaptiveLadder[nextTierIdx]
    );
  }
}

async function spawnFfmpegForEntry(entry, resolvedSourceType, resolvedInputTarget, profile) {
  if (entry.manualStop || entry.status === 'stopped') return;

  if (entry.process && entry.process.exitCode === null) {
    await stopFfmpegChildOnly(entry.process);
  }
  await cleanupOrphanFfmpegOnWindows();

  entry.resolvedSourceType = resolvedSourceType;
  entry.resolvedInputTarget = resolvedInputTarget;

  const activeBase = entry.rtmpCandidates[entry.rtmpCandidateIdx] || DEFAULT_RTMP_URL;
  entry.activeRtmpBase = activeBase;
  const rtmpTarget = buildRtmpTargetUrl(activeBase, entry.cleanStreamKey);

  const hasAudio = entry.sourceInfo ? Boolean(entry.sourceInfo.audioCodec) : true;
  const args = buildFfmpegArgs({
    sourceType: resolvedSourceType,
    inputTarget: resolvedInputTarget,
    rtmpTarget,
    loop: entry.loop,
    encoder: entry.encoder,
    profile,
    hasAudio,
  });

  entry.resolution = profile.effectiveResolution;
  entry.fps = profile.targetFps;
  entry.videoBitrateKbps = profile.targetBitrateKbps;
  entry.audioBitrateKbps = !hasAudio ? Math.max(128, profile.targetAudioKbps) : profile.targetAudioKbps;
  entry.activeTierName = profile.name;
  entry.metrics.bufsizeKbps = profile.targetBufsizeKbps;
  entry.metrics.videoMode = profile.canCopyVideo ? 'copy' : 'transcode';
  entry.metrics.audioMode = !hasAudio ? 'silent-aac' : (profile.canCopyAudio ? 'copy' : 'transcode');
  entry.metrics.frame = 0;
  entry.metrics.lastFrameAdvanceAt = Date.now();
  entry.metrics.lastUpdatedAt = Date.now();
  entry.errorLines = [];
  entry.spawnedAtMs = Date.now();
  entry.liveStartedAtMs = null;

  appendStreamLog(
    entry,
    `Memulai FFmpeg [${profile.name}] ke ${activeBase}: ${entry.resolution} · ${entry.fps} FPS · ${entry.videoBitrateKbps}k (buf ${profile.targetBufsizeKbps}k) · video=${entry.metrics.videoMode} audio=${entry.metrics.audioMode}`,
    entry.secretsToMask
  );

  const child = spawn('ffmpeg', args, {
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  entry.process = child;
  entry.status = 'connecting';
  entry.youtubeConnection = 'Menghubungkan ke YouTube...';
  entry.lastTierChangeAt = Date.now();

  child.stdout.on('data', (chunk) => {
    parseProgressOutput(entry, chunk.toString('utf8'));
  });

  child.stderr.on('data', (chunk) => {
    const lines = String(chunk).split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      const safeLine = maskSecret(line, entry.secretsToMask);
      // Simpan semua baris penting ke log; baris info codec standar tidak perlu membanjiri errorLines
      const isErrLine = /error|failed|invalid|refused|timed out|broken pipe|could not|unable|denied|no space|unreachable|not found/i.test(safeLine);
      if (isErrLine) {
        entry.errorLines.push(safeLine);
        if (entry.errorLines.length > 15) {
          entry.errorLines.shift();
        }
      }
      if (isErrLine || /rtmp|handshake|publishing|opening|stream #|output #/i.test(safeLine)) {
        appendStreamLog(entry, safeLine, entry.secretsToMask);
      }
    }
  });

  child.on('error', (err) => {
    stopMonitorTimers(entry);
    entry.status = 'error';
    entry.youtubeConnection = 'Terputus';
    entry.endedAt = new Date().toISOString();
    entry.error = 'Gagal menjalankan FFmpeg: ' + err.message;
    appendStreamLog(entry, entry.error, entry.secretsToMask);
  });

  child.on('close', (code) => {
    if (entry.watchdogTimer) {
      clearInterval(entry.watchdogTimer);
      entry.watchdogTimer = null;
    }
    entry.exitCode = code;

    if (entry.switchingProcess) {
      return;
    }

    if (entry.manualStop || entry.status === 'stopped') {
      stopMonitorTimers(entry);
      entry.status = 'stopped';
      entry.youtubeConnection = 'Terputus';
      entry.endedAt = new Date().toISOString();
      appendStreamLog(entry, `Proses FFmpeg berhenti bersih (kode: ${code}).`, entry.secretsToMask);
      return;
    }

    const diagnosis = classifyFfmpegFailure(entry.errorLines, code);
    entry.error = diagnosis.message;

    // Jika input file korup akibat mati lampu, hapus cache rusak agar percobaan berikutnya mengunduh ulang bersih
    if (diagnosis.corruptInput && entry.localFilePath && path.basename(entry.localFilePath).startsWith('gdrive_')) {
      removeCachedVideoWithMeta(entry.localFilePath);
      appendStreamLog(entry, 'Cache video rusak dihapus otomatis agar unduhan berikutnya bersih.', entry.secretsToMask);
    }

    const maxRetries = 3;
    const canRetry = !diagnosis.fatal && code !== 0 && entry.reconnectAttempts < maxRetries;

    if (canRetry) {
      entry.reconnectAttempts += 1;
      const attempt = entry.reconnectAttempts;
      // Stepped backoff: 5s -> 10s -> 20s
      const delayMs = 5000 * Math.pow(2, attempt - 1);
      const delaySec = Math.round(delayMs / 1000);

      // Rotasi endpoint RTMP/RTMPS jika kegagalan terjadi di awal koneksi (sebelum frame terkirim)
      if ((entry.metrics.frame || 0) === 0 && entry.rtmpCandidates.length > 1) {
        entry.rtmpCandidateIdx = (entry.rtmpCandidateIdx + 1) % entry.rtmpCandidates.length;
      } else if (entry.requestedMode === 'auto' && entry.currentTierIdx > 0 && (entry.metrics.frame || 0) > 0) {
        entry.currentTierIdx -= 1;
      }

      const nextEndpoint = entry.rtmpCandidates[entry.rtmpCandidateIdx];
      const nextProfile = entry.adaptiveLadder[entry.currentTierIdx];
      entry.status = 'connecting';
      entry.youtubeConnection = `Menyambung ulang (${attempt}/${maxRetries}) dalam ${delaySec}d...`;

      appendStreamLog(
        entry,
        `${diagnosis.message} Menyambung ulang (${attempt}/${maxRetries}) via ${nextEndpoint} [${nextProfile.name}] dalam ${delaySec} detik...`,
        entry.secretsToMask
      );

      if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = setTimeout(() => {
        entry.reconnectTimer = null;
        if (!entry.manualStop && entry.status !== 'stopped') {
          spawnFfmpegForEntry(
            entry,
            resolvedSourceType,
            resolvedInputTarget,
            entry.adaptiveLadder[entry.currentTierIdx]
          );
        }
      }, delayMs);
      return;
    }

    stopMonitorTimers(entry);
    entry.status = code === 0 ? 'stopped' : 'error';
    entry.youtubeConnection = 'Terputus';
    entry.endedAt = new Date().toISOString();
    appendStreamLog(entry, `Live dihentikan: ${entry.error} (kode: ${code})`, entry.secretsToMask);
  });

  startWatchdog(entry, child);
  startAdaptiveMonitor(entry);
}

function serializeStream(entry, systemStats = null) {
  const sys = systemStats || entry.lastSystemStats || null;
  return {
    id: entry.id,
    title: entry.title,
    status: entry.status,
    youtubeConnection: entry.youtubeConnection || 'Menghubungkan',
    activeRtmpBase: entry.activeRtmpBase || null,
    activeTier: entry.activeTierName || null,
    requestedMode: entry.requestedMode || 'auto',
    sourceType: entry.sourceType,
    sourceLabel: entry.sourceLabel,
    resolution: entry.resolution,
    fps: entry.fps,
    videoBitrateKbps: entry.videoBitrateKbps,
    audioBitrateKbps: entry.audioBitrateKbps,
    encoder: entry.encoder,
    loop: entry.loop,
    downloadProgress: entry.downloadProgress ?? null,
    reconnectAttempts: entry.reconnectAttempts || 0,
    startedAt: entry.startedAt,
    endedAt: entry.endedAt || null,
    exitCode: entry.exitCode ?? null,
    error: entry.error || null,
    metrics: entry.metrics,
    sourceInfo: entry.sourceInfo || null,
    system: sys,
    lastLog: entry.logs[entry.logs.length - 1] || '',
    logs: entry.logs.slice(-30),
  };
}

app.get('/', async (_req, res) => {
  const ffmpeg = await checkFfmpegVersion();
  const sys = await getSystemStats();
  const runningCount = Array.from(activeStreams.values()).filter((s) =>
    ['preparing', 'connecting', 'live'].includes(s.status)
  ).length;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>KangBas Server Lokal</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background:#f6f7f8; color:#111827; margin:0; padding:40px 20px; }
    .card { max-width:680px; margin:0 auto; background:#fff; border:1px solid #e5e7eb; border-radius:12px; padding:28px; }
    h1 { margin:0 0 8px; font-size:22px; }
    p { color:#4b5563; line-height:1.6; margin:0 0 20px; }
    dl { display:grid; grid-template-columns:190px 1fr; gap:10px 16px; border-top:1px solid #f1f3f5; padding-top:16px; font-size:14px; }
    dt { color:#6b7280; }
    dd { margin:0; font-family:ui-monospace, monospace; font-weight:600; word-break:break-all; }
    .ok { color:#15803d; }
    .err { color:#b91c1c; }
  </style>
</head>
<body>
  <div class="card">
    <h1>KangBas Server Lokal Aktif (v4 Stabil RTMP/RTMPS)</h1>
    <p>Komputer Windows 10 ini siap melayani live streaming YouTube adaptif dari <strong>kangbas.my.id</strong>.</p>
    <dl>
      <dt>Port Server</dt><dd>${PORT}</dd>
      <dt>Status FFmpeg</dt><dd class="${ffmpeg.available ? 'ok' : 'err'}">${ffmpeg.available ? 'Siap digunakan' : 'Belum terdeteksi'}</dd>
      <dt>Stream Aktif</dt><dd>${runningCount}</dd>
      <dt>Proses ffmpeg.exe</dt><dd>${sys.ffmpegProcessCount}</dd>
      <dt>CPU / RAM</dt><dd>${sys.cpuPercent}% (${sys.cpuCores} core) · ${sys.ramUsedMb}/${sys.ramTotalMb} MB (${sys.ramUsedPercent}%)</dd>
      <dt>Sisa Disk Video</dt><dd>${sys.diskFreeMb !== null ? sys.diskFreeMb + ' MB' : 'Tidak terbaca'}</dd>
      <dt>Upload Terukur</dt><dd>${sys.uploadMbps ? sys.uploadMbps + ' Mbps' : 'Belum diukur'}</dd>
      <dt>Folder Video</dt><dd>${VIDEOS_DIR}</dd>
      <dt>API Key Aktif</dt><dd>${REQUIRE_API_KEY && API_SECRET ? 'Ya (Dilindungi)' : 'Tidak'}</dd>
    </dl>
  </div>
</body>
</html>`);
});

app.get('/api/health', async (_req, res) => {
  const ffmpeg = await checkFfmpegVersion();
  const sys = await getSystemStats();
  const liveCount = Array.from(activeStreams.values()).filter((s) =>
    ['preparing', 'connecting', 'live'].includes(s.status)
  ).length;
  res.json({
    ok: true,
    version: 4,
    service: 'KangBas Live Stream Server',
    hostname: os.hostname(),
    platform: process.platform,
    uptimeSec: Math.round(process.uptime()),
    memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    ffmpeg,
    activeStreams: liveCount,
    system: sys,
    authRequired: Boolean(REQUIRE_API_KEY && API_SECRET),
    allowedOrigins,
  });
});

app.get('/api/diagnostics', requireAuth, async (req, res) => {
  const forceUpload = req.query.testUpload === 'true';
  const ffmpeg = await checkFfmpegVersion();
  if (forceUpload) {
    await measureUploadSpeedKbps(true);
  }
  const sys = await getSystemStats();
  const rtmpProbe = await selectReachableRtmpBase(buildRtmpCandidateBases(DEFAULT_RTMP_URL));
  res.json({
    ok: true,
    version: 4,
    hostname: os.hostname(),
    platform: process.platform,
    serverTimeIso: new Date().toISOString(),
    ffmpeg,
    system: sys,
    rtmpConnectivity: {
      reachable: Boolean(rtmpProbe.selectedBase),
      recommendedBase: rtmpProbe.selectedBase,
      attempts: rtmpProbe.results,
    },
    videosDir: VIDEOS_DIR,
    logsDir: LOGS_DIR,
  });
});

app.get('/api/videos', requireAuth, (_req, res) => {
  try {
    const entries = fs.readdirSync(VIDEOS_DIR);
    const files = entries
      .filter((name) => ALLOWED_VIDEO_EXT.has(path.extname(name).toLowerCase()))
      .map((name) => {
        const fullPath = path.join(VIDEOS_DIR, name);
        const stat = fs.statSync(fullPath);
        return {
          name,
          sizeBytes: stat.size,
          sizeMb: Number((stat.size / (1024 * 1024)).toFixed(2)),
          updatedAt: stat.mtime.toISOString(),
        };
      })
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));

    res.json({ ok: true, videosDir: VIDEOS_DIR, files });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/videos/upload', requireAuth, upload.single('video'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ ok: false, error: 'Tidak ada file video yang dikirim (field: video).' });
  }
  return res.json({
    ok: true,
    file: {
      name: req.file.filename,
      sizeBytes: req.file.size,
      sizeMb: Number((req.file.size / (1024 * 1024)).toFixed(2)),
    },
  });
});

app.delete('/api/videos/:name', requireAuth, (req, res) => {
  const safePath = resolveSafeVideoPath(req.params.name);
  if (!safePath || !fs.existsSync(safePath)) {
    return res.status(404).json({ ok: false, error: 'File video tidak ditemukan.' });
  }
  const inUse = Array.from(activeStreams.values()).some(
    (s) => s.localFilePath === safePath && ['preparing', 'connecting', 'live'].includes(s.status)
  );
  if (inUse) {
    return res.status(409).json({ ok: false, error: 'File sedang digunakan oleh siaran yang aktif.' });
  }
  try {
    removeCachedVideoWithMeta(safePath);
    return res.json({ ok: true, deleted: path.basename(safePath) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/streams', requireAuth, async (_req, res) => {
  const sys = await getSystemStats();
  const list = Array.from(activeStreams.values()).map((entry) => serializeStream(entry, sys));
  res.json({ ok: true, system: sys, streams: list });
});

app.post('/api/streams/start', requireAuth, async (req, res) => {
  const ffmpeg = await checkFfmpegVersion();
  if (!ffmpeg.available) {
    return res.status(503).json({
      ok: false,
      error: 'FFmpeg belum ditemukan di Windows PATH. Pastikan ffmpeg.exe terpasang.',
    });
  }

  const {
    title = 'Live YouTube KangBas',
    streamKey,
    rtmpUrl = DEFAULT_RTMP_URL,
    sourceType = 'file',
    videoFile,
    sourceUrl,
    fileId: rawFileId,
    autoDownload = true,
    replaceExisting = true,
    loop = true,
    qualityMode = 'auto',
    encoder = DEFAULT_ENCODER,
    resolution = DEFAULT_RESOLUTION,
    fps = DEFAULT_FPS,
    videoBitrateKbps = DEFAULT_VIDEO_BITRATE,
    audioBitrateKbps = DEFAULT_AUDIO_BITRATE,
  } = req.body || {};

  const cleanKey = String(streamKey || '').trim();
  if (!cleanKey) {
    return res.status(400).json({ ok: false, error: 'Stream Key YouTube wajib diisi.' });
  }
  if (!isValidYoutubeStreamKey(cleanKey)) {
    return res.status(400).json({
      ok: false,
      error: 'Format Stream Key YouTube tidak valid (masukkan hanya kode Stream Key, bukan URL penuh dan tanpa spasi).',
    });
  }
  if (!isValidRtmpBase(rtmpUrl)) {
    return res.status(400).json({ ok: false, error: 'URL RTMP tidak valid (harus diawali rtmp:// atau rtmps://).' });
  }

  if (replaceExisting) {
    for (const existing of activeStreams.values()) {
      if (['preparing', 'connecting', 'live'].includes(existing.status)) {
        await stopStreamProcess(existing, 'Menghentikan siaran sebelumnya untuk mencegah proses FFmpeg ganda.');
      }
    }
    await cleanupOrphanFfmpegOnWindows();
  }

  const allowedEncoders = new Set(['libx264', 'h264_nvenc', 'h264_qsv', 'h264_amf']);
  const safeEncoder = allowedEncoders.has(encoder) ? encoder : 'libx264';
  const rtmpCandidates = buildRtmpCandidateBases(rtmpUrl);
  const secretsToMask = [cleanKey, API_SECRET];

  let sourceLabel = '';
  let localFilePath = null;
  const safeRawFileId =
    typeof rawFileId === 'string' && /^[a-zA-Z0-9_-]{10,120}$/.test(rawFileId.trim())
      ? rawFileId.trim()
      : null;
  const detectedDriveId = safeRawFileId || (sourceUrl ? extractDriveFileIdFromUrl(sourceUrl) : null);

  if (sourceType === 'file') {
    const safePath = resolveSafeVideoPath(videoFile);
    if (!safePath || !fs.existsSync(safePath)) {
      return res.status(404).json({
        ok: false,
        error: 'File video tidak ditemukan di folder videos/. Upload dulu atau salin ke ' + VIDEOS_DIR,
      });
    }
    localFilePath = safePath;
    sourceLabel = path.basename(safePath);
  } else if (sourceType === 'url') {
    if (!isValidHttpOrStreamUrl(sourceUrl)) {
      return res.status(400).json({ ok: false, error: 'URL sumber video tidak valid.' });
    }
    sourceLabel = detectedDriveId ? `gdrive_${detectedDriveId}.mp4` : String(sourceUrl).trim();
  } else if (sourceType === 'test') {
    sourceLabel = 'Sinyal Uji (Test Pattern)';
  } else {
    return res.status(400).json({ ok: false, error: 'sourceType harus bernilai: file, url, atau test.' });
  }

  const requestedMode = ['auto', '480p', '720p', '1080p'].includes(qualityMode) ? qualityMode : 'auto';
  const streamId = 'str_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const entry = {
    id: streamId,
    title: String(title).slice(0, 80),
    status: 'preparing',
    youtubeConnection: 'Memeriksa koneksi & video...',
    requestedMode,
    activeTierName: null,
    activeRtmpBase: rtmpCandidates[0],
    rtmpCandidates,
    rtmpCandidateIdx: 0,
    cleanStreamKey: cleanKey,
    sourceType,
    sourceLabel,
    localFilePath,
    secretsToMask,
    resolution: String(resolution),
    fps: Number(fps) === 25 ? 25 : 30,
    videoBitrateKbps: Number(videoBitrateKbps) || DEFAULT_VIDEO_BITRATE,
    audioBitrateKbps: Number(audioBitrateKbps) || DEFAULT_AUDIO_BITRATE,
    encoder: safeEncoder,
    loop: Boolean(loop),
    manualStop: false,
    switchingProcess: false,
    isSwitchingTier: false,
    reconnectAttempts: 0,
    reconnectTimer: null,
    adaptiveTimer: null,
    watchdogTimer: null,
    downloadStream: null,
    downloadProgress: null,
    slowStreak: 0,
    healthyStreak: 0,
    lastTierChangeAt: 0,
    adaptiveLadder: null,
    currentTierIdx: 0,
    maxAllowedIdx: 0,
    lastSystemStats: null,
    spawnedAtMs: null,
    liveStartedAtMs: null,
    startedAt: new Date().toISOString(),
    endedAt: null,
    exitCode: null,
    error: null,
    errorLines: [],
    process: null,
    sourceInfo: null,
    metrics: {
      frame: 0,
      fps: 0,
      bitrateKbps: 0,
      bufsizeKbps: 0,
      speed: 1,
      speedOk: true,
      outTime: '00:00:00',
      dropFrames: 0,
      videoMode: null,
      audioMode: null,
      lastFrameAdvanceAt: Date.now(),
      lastUpdatedAt: Date.now(),
    },
    logs: [],
  };

  activeStreams.set(streamId, entry);
  const finishedKeys = Array.from(activeStreams.entries())
    .filter(([, s]) => s.status === 'stopped' || s.status === 'error')
    .map(([k]) => k);
  while (finishedKeys.length > 10) {
    const oldestKey = finishedKeys.shift();
    if (oldestKey) activeStreams.delete(oldestKey);
  }

  const prepareAndLaunch = async () => {
    try {
      // 1. Uji koneksi RTMP/RTMPS ke YouTube terlebih dahulu sebelum unduh panjang atau spawn FFmpeg
      appendStreamLog(entry, 'Menguji konektivitas RTMP/RTMPS ke server ingest YouTube...', secretsToMask);
      const rtmpProbe = await selectReachableRtmpBase(entry.rtmpCandidates);
      if (!rtmpProbe.selectedBase) {
        const detailSummary = rtmpProbe.results.map((r) => `${r.host}:${r.port} (${r.reason})`).join('; ');
        throw new Error(
          `Tidak dapat menghubungi server YouTube Live (port 1935/443). Periksa koneksi internet PC Windows 10, DNS router setelah mati lampu, atau firewall. Detail: ${detailSummary}`
        );
      }

      const matchedIdx = entry.rtmpCandidates.indexOf(rtmpProbe.selectedBase);
      entry.rtmpCandidateIdx = matchedIdx >= 0 ? matchedIdx : 0;
      entry.activeRtmpBase = rtmpProbe.selectedBase;
      appendStreamLog(
        entry,
        `Server ingest YouTube terjangkau: ${rtmpProbe.selectedBase} (${rtmpProbe.check.resolvedIp || rtmpProbe.check.host}:${rtmpProbe.check.port}, ${rtmpProbe.check.latencyMs}ms)`,
        secretsToMask
      );

      if (entry.manualStop || entry.status === 'stopped') return;

      // 2. Siapkan file video lokal (Google Drive cache dengan validasi integritas pasca mati lampu)
      let resolvedSourceType = sourceType;
      let resolvedInputTarget = '';

      if (sourceType === 'file') {
        resolvedInputTarget = localFilePath;
      } else if (sourceType === 'test') {
        resolvedInputTarget = 'testsrc';
      } else if (autoDownload && detectedDriveId) {
        const cachedPath = path.join(VIDEOS_DIR, `gdrive_${detectedDriveId}.mp4`);
        let cacheReady = false;
        if (fs.existsSync(cachedPath)) {
          const stat = fs.statSync(cachedPath);
          const meta = readCacheMeta(cachedPath);
          const sizeMatchesMeta = !meta || !meta.sizeBytes || stat.size === meta.sizeBytes;
          if (stat.size > 65536 && sizeMatchesMeta) {
            const existingProbe = await probeMediaFile(cachedPath);
            if (existingProbe) {
              cacheReady = true;
              entry.downloadProgress = 100;
              appendStreamLog(entry, `Menggunakan cache video lokal terverifikasi: ${path.basename(cachedPath)}`, secretsToMask);
            }
          }
          if (!cacheReady) {
            appendStreamLog(entry, 'Cache video sebelumnya tidak lengkap/rusak — mengunduh ulang agar bersih...', secretsToMask);
            removeCachedVideoWithMeta(cachedPath);
          }
        }

        if (!cacheReady) {
          appendStreamLog(entry, 'Mengunduh video Google Drive ke server Windows 10 sebelum live...', secretsToMask);
          await downloadHttpToFile(String(sourceUrl).trim(), cachedPath, entry, 0, secretsToMask);
        }

        cleanupOldDriveCache(cachedPath);
        entry.localFilePath = cachedPath;
        resolvedSourceType = 'file';
        resolvedInputTarget = cachedPath;
      } else {
        resolvedInputTarget = String(sourceUrl).trim();
      }

      if (entry.manualStop || entry.status === 'stopped') return;

      // 3. Periksa integritas video via ffprobe
      let probe = null;
      if (resolvedSourceType !== 'test') {
        appendStreamLog(entry, 'Memeriksa integritas & spesifikasi video via ffprobe...', secretsToMask);
        probe = await probeMediaFile(resolvedInputTarget);
        entry.sourceInfo = probe;
        if (resolvedSourceType === 'file' && !probe) {
          if (entry.localFilePath && path.basename(entry.localFilePath).startsWith('gdrive_')) {
            removeCachedVideoWithMeta(entry.localFilePath);
          }
          throw new Error(
            'File video tidak valid atau korup setelah diunduh. Pastikan tautan Google Drive benar-benar berupa file video.'
          );
        }
        if (probe) {
          appendStreamLog(
            entry,
            `Video sumber: ${probe.width}x${probe.height} @ ${probe.fps || '?'} fps, codec=${probe.videoCodec}, bitrate=${probe.bitrateKbps || '?'} kbps, audio=${probe.audioCodec || 'none'}`,
            secretsToMask
          );
        }
      }

      // 4. Ukur kapasitas PC & upload nyata lalu pilih profil adaptif
      await measureUploadSpeedKbps(false);
      const sysStats = await getSystemStats();
      entry.lastSystemStats = sysStats;
      appendStreamLog(
        entry,
        `Kapasitas PC: CPU ${sysStats.cpuPercent}% (${sysStats.cpuCores} core), RAM ${sysStats.ramUsedMb}/${sysStats.ramTotalMb} MB, Disk bebas ${sysStats.diskFreeMb ?? '?'} MB, Upload ~${sysStats.uploadMbps || '?'} Mbps`,
        secretsToMask
      );

      if (entry.manualStop || entry.status === 'stopped') return;

      const { ladder, initialIdx, maxAllowedIdx, safeUploadBudgetKbps } = buildAdaptiveLadder(
        probe,
        sysStats,
        requestedMode
      );

      entry.adaptiveLadder = ladder;
      entry.currentTierIdx = initialIdx;
      entry.maxAllowedIdx = maxAllowedIdx;

      const selectedProfile = ladder[initialIdx];
      appendStreamLog(
        entry,
        `Batas aman upload: ~${safeUploadBudgetKbps} kbps (headroom 38%). Profil awal terpilih: ${selectedProfile.name}`,
        secretsToMask
      );

      await spawnFfmpegForEntry(entry, resolvedSourceType, resolvedInputTarget, selectedProfile);
    } catch (err) {
      if (!entry.manualStop && entry.status !== 'stopped') {
        stopMonitorTimers(entry);
        entry.status = 'error';
        entry.youtubeConnection = 'Terputus';
        entry.endedAt = new Date().toISOString();
        entry.error = maskSecret(err.message || 'Gagal menyiapkan video streaming.', secretsToMask);
        appendStreamLog(entry, 'Error persiapan stream: ' + entry.error, secretsToMask);
      }
    }
  };

  const prepPromise = prepareAndLaunch();

  await Promise.race([
    prepPromise,
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]);

  if (entry.status === 'error') {
    return res.status(502).json({
      ok: false,
      error: entry.error || 'Gagal memulai live streaming.',
      stream: serializeStream(entry),
    });
  }

  return res.status(201).json({ ok: true, stream: serializeStream(entry) });
});

app.post('/api/streams/stop', requireAuth, async (req, res) => {
  const { id, all } = req.body || {};
  const stoppedIds = [];

  for (const [streamId, entry] of activeStreams.entries()) {
    const shouldStop = Boolean(all) || streamId === id;
    if (shouldStop && ['preparing', 'connecting', 'live'].includes(entry.status)) {
      await stopStreamProcess(entry, 'Dihentikan oleh pengguna.');
      stoppedIds.push(streamId);
    }
  }

  await cleanupOrphanFfmpegOnWindows();
  cleanupStalePartFiles();

  return res.json({ ok: true, stoppedIds });
});

app.use((err, _req, res, _next) => {
  return res.status(400).json({ ok: false, error: err.message || 'Permintaan tidak valid.' });
});

async function shutdownAll() {
  for (const entry of activeStreams.values()) {
    if (['preparing', 'connecting', 'live'].includes(entry.status)) {
      await stopStreamProcess(entry, 'Server dimatikan.');
    }
  }
  process.exit(0);
}

process.on('SIGINT', shutdownAll);
process.on('SIGTERM', shutdownAll);

app.listen(PORT, '0.0.0.0', async () => {
  await cleanupOrphanFfmpegOnWindows();
  console.log('');
  console.log('====================================================');
  console.log('  KangBas Live Stream Server v4 (Stabil RTMP/RTMPS)');
  console.log('  URL Lokal   : http://localhost:' + PORT);
  console.log('  Web Utama   : https://kangbas.my.id');
  console.log('  Folder Video: ' + VIDEOS_DIR);
  console.log('  Folder Log  : ' + LOGS_DIR);
  console.log('====================================================');
  console.log('');
});
