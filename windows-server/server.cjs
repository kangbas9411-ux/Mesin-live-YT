/**
 * KangBas Local YouTube Live Streaming Server (Windows 10)
 * Versi upgrade:
 * - Download & cache file Google Drive ke folder videos/ sebelum streaming
 * - Inspeksi source via ffprobe + smart copy (-c:v copy) tanpa re-encode sia-sia
 * - Kualitas adaptif (Asli / 720p / 1080p / 480p) berdasarkan CPU, RAM, & upload
 * - Pemantauan metrik FFmpeg real-time (frame, fps, bitrate aktual, speed, error)
 * - Pencegahan proses ffmpeg.exe ganda & auto-reconnect RTMP
 */

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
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

const VIDEOS_DIR = path.resolve(process.env.VIDEOS_DIR || path.join(__dirname, 'videos'));
const LOGS_DIR = path.resolve(process.env.LOGS_DIR || path.join(__dirname, 'logs'));
const ALLOWED_VIDEO_EXT = new Set(['.mp4', '.mkv', '.mov', '.flv', '.ts', '.webm']);

for (const dir of [VIDEOS_DIR, LOGS_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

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

/** Map stream aktif: id -> entry */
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
  out = out.replace(/rtmp:\/\/[^\s]+/gi, 'rtmp://a.rtmp.youtube.com/live2/***STREAM_KEY***');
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
  if (entry.logs.length > 100) {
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

function sampleCpuPercent(durationMs = 200) {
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

  return {
    cpuCores: os.cpus().length,
    cpuPercent,
    ramTotalMb: totalRamMb,
    ramUsedMb: usedRamMb,
    ramFreeMb: freeRamMb,
    ramUsedPercent: totalRamMb > 0 ? Math.round((usedRamMb / totalRamMb) * 100) : 0,
    ffmpegProcessCount: ffmpegPids.length,
    ffmpegPids,
    uploadKbps: cachedUploadCheck.kbps,
  };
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

  return new Promise((resolve) => {
    const payload = Buffer.alloc(512 * 1024, 0x61); // 512 KB lightweight probe
    const startMs = Date.now();
    const req = https.request(
      'https://speed.cloudflare.com/__up',
      {
        method: 'POST',
        timeout: 6000,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': payload.length,
          'User-Agent': 'KangBasServer/2.0',
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          const elapsedSec = Math.max(0.05, (Date.now() - startMs) / 1000);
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
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', inputTarget],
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
        try {
          fs.unlinkSync(item.fullPath);
        } catch {
          // Abaikan file yang sedang terkunci
        }
      }
    });
  } catch {
    // Abaikan error cleanup
  }
}

function downloadHttpToFile(urlString, destPath, entry, redirectDepth = 0, secretsToMask = []) {
  return new Promise((resolve, reject) => {
    if (entry.status === 'stopped') {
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
        timeout: 30000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) KangBasServer/2.0',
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
          return reject(new Error(`Gagal mengunduh file sumber (HTTP ${res.statusCode}). Pastikan link Google Drive publik.`));
        }

        const contentType = String(res.headers['content-type'] || '').toLowerCase();
        if (contentType.includes('text/html')) {
          let html = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            if (html.length < 200000) html += chunk;
          });
          res.on('end', () => {
            if (/id="download-form"|confirm=/i.test(html)) {
              const confirmUrl = extractDriveConfirmUrl(html, urlString);
              downloadHttpToFile(confirmUrl, destPath, entry, redirectDepth + 1, secretsToMask)
                .then(resolve)
                .catch(reject);
            } else {
              reject(new Error('Google Drive mengembalikan halaman HTML, bukan file video. Pastikan akses link diatur ke "Siapa saja yang memiliki link - Viewer".'));
            }
          });
          return;
        }

        const totalBytes = Number(res.headers['content-length'] || 0);
        const tempPath = destPath + '.part';
        const fileStream = fs.createWriteStream(tempPath);
        entry.downloadStream = res;

        let downloadedBytes = 0;
        let lastLoggedPct = -10;
        let lastLogTime = 0;

        res.on('data', (chunk) => {
          if (entry.status === 'stopped') {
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
              appendStreamLog(entry, `Mengunduh video Google Drive ke server (${pct}% · ${mb} MB)...`, secretsToMask);
            }
          } else if (now - lastLogTime > 4000) {
            lastLogTime = now;
            appendStreamLog(entry, `Mengunduh video Google Drive ke server (${mb} MB)...`, secretsToMask);
          }
        });

        res.pipe(fileStream);

        fileStream.on('finish', () => {
          entry.downloadStream = null;
          if (entry.status === 'stopped') {
            try { fs.unlinkSync(tempPath); } catch {}
            return reject(new Error('Dihentikan oleh pengguna.'));
          }
          try {
            fs.renameSync(tempPath, destPath);
            resolve(destPath);
          } catch (err) {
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

async function resolveAdaptiveProfile(reqOptions, probe, systemStats, entry, secretsToMask) {
  const mode = ['auto', '480p', '720p', '1080p'].includes(reqOptions.qualityMode)
    ? reqOptions.qualityMode
    : 'auto';

  const uploadKbps = systemStats.uploadKbps;
  // Sisakan ~25% headroom upload agar pengiriman RTMP tidak drop saat ada fluktuasi jaringan
  const safeUploadBudgetKbps =
    uploadKbps && uploadKbps > 0 ? Math.round(uploadKbps * 0.75) : null;

  const sourceW = probe?.width || null;
  const sourceH = probe?.height || null;
  const sourceFps = probe?.fps || null;
  const sourceBitrate = probe?.bitrateKbps || null;

  let targetMaxW = 1920;
  let targetMaxH = 1080;
  let targetFps = 30;
  let targetBitrateKbps = 2500;
  let targetAudioKbps = 128;

  if (mode === '480p') {
    targetMaxW = 854;
    targetMaxH = 480;
    targetFps = 25;
    targetBitrateKbps = Number(reqOptions.videoBitrateKbps) || 1000;
    targetAudioKbps = Number(reqOptions.audioBitrateKbps) || 96;
  } else if (mode === '720p') {
    targetMaxW = 1280;
    targetMaxH = 720;
    targetFps = Number(reqOptions.fps) === 25 ? 25 : 30;
    targetBitrateKbps = Number(reqOptions.videoBitrateKbps) || 2500;
    targetAudioKbps = Number(reqOptions.audioBitrateKbps) || 128;
  } else if (mode === '1080p') {
    targetMaxW = 1920;
    targetMaxH = 1080;
    targetFps = Number(reqOptions.fps) === 25 ? 25 : 30;
    targetBitrateKbps = Number(reqOptions.videoBitrateKbps) || 4500;
    targetAudioKbps = Number(reqOptions.audioBitrateKbps) || 128;
  } else {
    // Mode 'auto' adaptif: jaga kualitas asli sumber tanpa turun ke 480p kecuali koneksi/CPU memaksa
    if (sourceW && sourceH && sourceW >= 1920 && (!safeUploadBudgetKbps || safeUploadBudgetKbps >= 4800) && systemStats.cpuCores >= 4) {
      targetMaxW = 1920;
      targetMaxH = 1080;
      targetFps = 30;
      targetBitrateKbps = 4500;
    } else if (!safeUploadBudgetKbps || safeUploadBudgetKbps >= 2200) {
      targetMaxW = 1280;
      targetMaxH = 720;
      targetFps = 30;
      targetBitrateKbps = safeUploadBudgetKbps ? Math.min(2500, Math.max(1500, safeUploadBudgetKbps - 128)) : 2500;
    } else {
      targetMaxW = 854;
      targetMaxH = 480;
      targetFps = 25;
      targetBitrateKbps = Math.max(900, Math.min(1200, safeUploadBudgetKbps - 96));
      targetAudioKbps = 96;
      appendStreamLog(
        entry,
        `Upload server terdeteksi terbatas (~${uploadKbps} kbps); mode adaptif memilih 480p ${targetBitrateKbps}k agar YouTube tidak buffering.`,
        secretsToMask
      );
    }
  }

  // Jangan memaksa bitrate melebihi kapasitas upload server jika user memilih 1080p/720p terlalu tinggi
  if (safeUploadBudgetKbps && targetBitrateKbps > safeUploadBudgetKbps) {
    const adjusted = Math.max(800, safeUploadBudgetKbps - targetAudioKbps);
    if (mode === '1080p' && adjusted < 2800) {
      targetMaxW = 1280;
      targetMaxH = 720;
      targetBitrateKbps = Math.min(2500, adjusted);
      appendStreamLog(
        entry,
        `Upload internet (${uploadKbps} kbps) tidak cukup untuk 1080p 4500k; otomatis adaptasi ke 720p ${targetBitrateKbps}k agar stabil.`,
        secretsToMask
      );
    } else {
      targetBitrateKbps = adjusted;
      appendStreamLog(
        entry,
        `Menyesuaikan bitrate video menjadi ${targetBitrateKbps}k mengikuti batas upload server (~${uploadKbps} kbps).`,
        secretsToMask
      );
    }
  }

  // Pertahankan kualitas asli (Direct Stream Copy) jika sumber sudah H.264 yuv420p kompatibel & muat dalam anggaran upload
  const copyMaxBitrate =
    mode === 'auto'
      ? safeUploadBudgetKbps
        ? Math.min(6500, safeUploadBudgetKbps)
        : 6000
      : Math.round(targetBitrateKbps * 1.15);

  const canCopyVideo = Boolean(
    reqOptions.smartCopy !== false &&
      probe &&
      probe.videoCodec === 'h264' &&
      probe.pixFmt === 'yuv420p' &&
      sourceW &&
      sourceH &&
      sourceW <= targetMaxW &&
      sourceH <= targetMaxH &&
      sourceFps &&
      sourceFps <= 60.5 &&
      sourceBitrate &&
      sourceBitrate <= copyMaxBitrate
  );

  const canCopyAudio = Boolean(
    canCopyVideo &&
      probe &&
      probe.audioCodec === 'aac' &&
      (probe.audioSampleRate === 44100 || probe.audioSampleRate === 48000) &&
      probe.audioChannels === 2
  );

  return {
    mode,
    targetMaxW,
    targetMaxH,
    targetFps,
    targetBitrateKbps,
    targetMaxrateKbps: targetBitrateKbps,
    targetBufsizeKbps: targetBitrateKbps * 2,
    targetAudioKbps,
    canCopyVideo,
    canCopyAudio,
    effectiveResolution:
      canCopyVideo && sourceW && sourceH
        ? `${sourceW}x${sourceH}`
        : sourceW && sourceH
          ? `${Math.min(targetMaxW, sourceW)}x${Math.min(targetMaxH, sourceH)}`
          : `${targetMaxW}x${targetMaxH}`,
  };
}

function buildFfmpegArgs(options) {
  const {
    sourceType,
    inputTarget,
    rtmpTarget,
    loop,
    encoder,
    profile,
  } = options;

  const args = ['-hide_banner', '-loglevel', 'warning', '-progress', 'pipe:1', '-nostats', '-fflags', '+genpts'];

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

  if (profile.canCopyVideo) {
    args.push('-c:v', 'copy');
  } else {
    const gop = profile.targetFps * 2;
    const scaleFilter =
      `scale='min(${profile.targetMaxW},iw)':'min(${profile.targetMaxH},ih)':force_original_aspect_ratio=decrease,` +
      `scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1`;

    args.push('-vf', scaleFilter, '-r', String(profile.targetFps), '-c:v', encoder || DEFAULT_ENCODER);

    if (encoder === 'libx264' || !encoder) {
      args.push('-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'high');
    } else if (encoder === 'h264_nvenc') {
      args.push('-preset', 'p4', '-tune', 'll');
    }

    args.push(
      '-b:v', `${profile.targetBitrateKbps}k`,
      '-maxrate', `${profile.targetMaxrateKbps}k`,
      '-bufsize', `${profile.targetBufsizeKbps}k`,
      '-pix_fmt', 'yuv420p',
      '-g', String(gop),
      '-keyint_min', String(profile.targetFps),
      '-sc_threshold', '0'
    );
  }

  if (profile.canCopyAudio) {
    args.push('-c:a', 'copy');
  } else {
    args.push(
      '-af', 'aresample=async=1:first_pts=0',
      '-c:a', 'aac',
      '-b:a', `${profile.targetAudioKbps}k`,
      '-ar', '44100',
      '-ac', '2'
    );
  }

  args.push('-rw_timeout', '15000000', '-flvflags', 'no_duration_filesize', '-f', 'flv', rtmpTarget);
  return args;
}

function stopStreamProcess(entry, reason = 'Dihentikan oleh pengguna.') {
  entry.manualStop = true;
  if (entry.reconnectTimer) {
    clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = null;
  }
  if (entry.downloadStream) {
    try {
      entry.downloadStream.destroy();
    } catch {}
    entry.downloadStream = null;
  }
  entry.status = 'stopped';
  entry.endedAt = new Date().toISOString();

  const child = entry.process;
  if (child && child.exitCode === null) {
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
            execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
          } else {
            child.kill('SIGKILL');
          }
        }
      } catch {}
    }, 2000);
    if (forceTimer.unref) forceTimer.unref();
  }

  appendStreamLog(entry, reason, entry.secretsToMask);
}

async function cleanupOrphanFfmpegOnWindows() {
  if (process.platform !== 'win32') return;
  const trackedPids = new Set(
    Array.from(activeStreams.values())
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
      if (Number.isFinite(n)) entry.metrics.frame = n;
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
        entry.metrics.speedOk = sp >= 0.9;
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

function spawnFfmpegForEntry(entry, resolvedSourceType, resolvedInputTarget, profile) {
  const args = buildFfmpegArgs({
    sourceType: resolvedSourceType,
    inputTarget: resolvedInputTarget,
    rtmpTarget: entry.rtmpTarget,
    loop: entry.loop,
    encoder: entry.encoder,
    profile,
  });

  entry.resolution = profile.effectiveResolution;
  entry.fps = profile.targetFps;
  entry.videoBitrateKbps = profile.targetBitrateKbps;
  entry.audioBitrateKbps = profile.targetAudioKbps;
  entry.metrics.videoMode = profile.canCopyVideo ? 'copy' : 'transcode';
  entry.metrics.audioMode = profile.canCopyAudio ? 'copy' : 'transcode';

  appendStreamLog(
    entry,
    `Menjalankan FFmpeg (${entry.resolution}, ${entry.fps} FPS, ${entry.videoBitrateKbps}k, video=${entry.metrics.videoMode}, audio=${entry.metrics.audioMode})`,
    entry.secretsToMask
  );

  const child = spawn('ffmpeg', args, {
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  entry.process = child;
  entry.status = 'live';

  child.stdout.on('data', (chunk) => {
    parseProgressOutput(entry, chunk.toString('utf8'));
  });

  child.stderr.on('data', (chunk) => {
    const lines = String(chunk).split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      appendStreamLog(entry, line, entry.secretsToMask);
      if (/error|failed|invalid|refused|timed out|broken pipe/i.test(line)) {
        entry.error = maskSecret(line, entry.secretsToMask);
      }
    }
  });

  child.on('error', (err) => {
    entry.status = 'error';
    entry.endedAt = new Date().toISOString();
    entry.error = 'Gagal menjalankan FFmpeg: ' + err.message;
    appendStreamLog(entry, entry.error, entry.secretsToMask);
  });

  child.on('close', (code) => {
    entry.exitCode = code;
    if (entry.manualStop || entry.status === 'stopped') {
      entry.status = 'stopped';
      entry.endedAt = new Date().toISOString();
      appendStreamLog(entry, `Proses FFmpeg berhenti normal (kode: ${code}).`, entry.secretsToMask);
      return;
    }

    if (code !== 0 && entry.reconnectAttempts < 5) {
      entry.reconnectAttempts += 1;
      appendStreamLog(
        entry,
        `Koneksi FFmpeg terputus (kode: ${code}). Mencoba menyambung ulang (${entry.reconnectAttempts}/5) dalam 3 detik...`,
        entry.secretsToMask
      );
      entry.reconnectTimer = setTimeout(() => {
        if (!entry.manualStop && entry.status !== 'stopped') {
          spawnFfmpegForEntry(entry, resolvedSourceType, resolvedInputTarget, profile);
        }
      }, 3000);
      return;
    }

    entry.status = code === 0 ? 'stopped' : 'error';
    entry.endedAt = new Date().toISOString();
    if (!entry.error && code !== 0) {
      entry.error = `Proses FFmpeg berhenti tidak normal (kode: ${code}).`;
    }
    appendStreamLog(entry, `Proses FFmpeg selesai (kode: ${code}).`, entry.secretsToMask);
  });
}

function serializeStream(entry, systemStats = null) {
  return {
    id: entry.id,
    title: entry.title,
    status: entry.status,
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
    system: systemStats,
    lastLog: entry.logs[entry.logs.length - 1] || '',
    logs: entry.logs.slice(-30),
  };
}

app.get('/', async (_req, res) => {
  const ffmpeg = await checkFfmpegVersion();
  const sys = await getSystemStats();
  const runningCount = Array.from(activeStreams.values()).filter((s) => s.status === 'live' || s.status === 'preparing').length;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>KangBas Server Lokal</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background:#f6f7f8; color:#111827; margin:0; padding:40px 20px; }
    .card { max-width:660px; margin:0 auto; background:#fff; border:1px solid #e5e7eb; border-radius:12px; padding:28px; }
    h1 { margin:0 0 8px; font-size:22px; }
    p { color:#4b5563; line-height:1.6; margin:0 0 20px; }
    dl { display:grid; grid-template-columns:180px 1fr; gap:10px 16px; border-top:1px solid #f1f3f5; padding-top:16px; font-size:14px; }
    dt { color:#6b7280; }
    dd { margin:0; font-family:ui-monospace, monospace; font-weight:600; word-break:break-all; }
    .ok { color:#15803d; }
    .err { color:#b91c1c; }
  </style>
</head>
<body>
  <div class="card">
    <h1>KangBas Server Lokal Aktif</h1>
    <p>Komputer Windows 10 ini siap melayani permintaan live streaming YouTube dari <strong>kangbas.my.id</strong>.</p>
    <dl>
      <dt>Port Server</dt><dd>${PORT}</dd>
      <dt>Status FFmpeg</dt><dd class="${ffmpeg.available ? 'ok' : 'err'}">${ffmpeg.available ? 'Siap digunakan' : 'Belum terdeteksi'}</dd>
      <dt>Stream Aktif</dt><dd>${runningCount}</dd>
      <dt>Proses ffmpeg.exe</dt><dd>${sys.ffmpegProcessCount}</dd>
      <dt>CPU / RAM</dt><dd>${sys.cpuPercent}% (${sys.cpuCores} core) · ${sys.ramUsedMb}/${sys.ramTotalMb} MB</dd>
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
  const liveCount = Array.from(activeStreams.values()).filter(
    (s) => s.status === 'live' || s.status === 'preparing'
  ).length;
  res.json({
    ok: true,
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
  res.json({
    ok: true,
    hostname: os.hostname(),
    platform: process.platform,
    ffmpeg,
    system: sys,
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
  try {
    fs.unlinkSync(safePath);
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
      error: 'FFmpeg belum ditemukan di Windows PATH. Jalankan ulang PASANG_SERVER_1KLIK.bat.',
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
    smartCopy = true,
  } = req.body || {};

  const cleanKey = String(streamKey || '').trim();
  if (!cleanKey) {
    return res.status(400).json({ ok: false, error: 'Stream Key YouTube wajib diisi.' });
  }
  if (!isValidRtmpBase(rtmpUrl)) {
    return res.status(400).json({ ok: false, error: 'URL RTMP tidak valid (harus diawali rtmp:// atau rtmps://).' });
  }

  // Cegah proses FFmpeg ganda jika diminta replaceExisting (default true)
  if (replaceExisting) {
    for (const existing of activeStreams.values()) {
      if (existing.status === 'live' || existing.status === 'preparing') {
        stopStreamProcess(existing, 'Menghentikan stream sebelumnya untuk mencegah proses FFmpeg ganda.');
      }
    }
    await cleanupOrphanFfmpegOnWindows();
  }

  const allowedEncoders = new Set(['libx264', 'h264_nvenc', 'h264_qsv', 'h264_amf']);
  const safeEncoder = allowedEncoders.has(encoder) ? encoder : 'libx264';
  const safeRtmpBase = String(rtmpUrl).replace(/\/+$/, '');
  const rtmpTarget = safeRtmpBase + '/' + cleanKey;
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

  const streamId = 'str_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const entry = {
    id: streamId,
    title: String(title).slice(0, 80),
    status: 'preparing',
    sourceType,
    sourceLabel,
    localFilePath,
    rtmpTarget,
    secretsToMask,
    resolution: String(resolution),
    fps: Number(fps) === 25 ? 25 : 30,
    videoBitrateKbps: Number(videoBitrateKbps) || DEFAULT_VIDEO_BITRATE,
    audioBitrateKbps: Number(audioBitrateKbps) || DEFAULT_AUDIO_BITRATE,
    encoder: safeEncoder,
    loop: Boolean(loop),
    manualStop: false,
    reconnectAttempts: 0,
    reconnectTimer: null,
    downloadStream: null,
    downloadProgress: null,
    startedAt: new Date().toISOString(),
    endedAt: null,
    exitCode: null,
    error: null,
    process: null,
    sourceInfo: null,
    metrics: {
      frame: 0,
      fps: 0,
      bitrateKbps: 0,
      speed: 1,
      speedOk: true,
      outTime: '00:00:00',
      dropFrames: 0,
      videoMode: null,
      audioMode: null,
      lastUpdatedAt: Date.now(),
    },
    logs: [],
  };

  activeStreams.set(streamId, entry);
  // Bersihkan riwayat stream selesai yang lebih dari 10 entri agar memori tetap ringan
  const finishedKeys = Array.from(activeStreams.entries())
    .filter(([, s]) => s.status === 'stopped' || s.status === 'error')
    .map(([k]) => k);
  while (finishedKeys.length > 10) {
    const oldestKey = finishedKeys.shift();
    if (oldestKey) activeStreams.delete(oldestKey);
  }

  const prepareAndLaunch = async () => {
    try {
      let resolvedSourceType = sourceType;
      let resolvedInputTarget = '';

      if (sourceType === 'file') {
        resolvedInputTarget = localFilePath;
      } else if (sourceType === 'test') {
        resolvedInputTarget = 'testsrc';
      } else if (autoDownload && detectedDriveId) {
        const cachedPath = path.join(VIDEOS_DIR, `gdrive_${detectedDriveId}.mp4`);
        let cacheReady = false;
        if (fs.existsSync(cachedPath) && fs.statSync(cachedPath).size > 100 * 1024) {
          const existingProbe = await probeMediaFile(cachedPath);
          if (existingProbe) {
            cacheReady = true;
            appendStreamLog(entry, `Menggunakan cache video lokal: ${path.basename(cachedPath)}`, secretsToMask);
          } else {
            try { fs.unlinkSync(cachedPath); } catch {}
          }
        }

        if (!cacheReady) {
          appendStreamLog(entry, 'Mengunduh video Google Drive ke server Windows 10...', secretsToMask);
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

      let probe = null;
      if (resolvedSourceType !== 'test') {
        appendStreamLog(entry, 'Memeriksa spesifikasi video sumber via ffprobe...', secretsToMask);
        probe = await probeMediaFile(resolvedInputTarget);
        entry.sourceInfo = probe;
        if (resolvedSourceType === 'file' && !probe) {
          throw new Error('File hasil unduhan bukan video valid atau korup. Pastikan link Google Drive mengarah ke file video publik.');
        }
        if (probe) {
          appendStreamLog(
            entry,
            `Video sumber: ${probe.width}x${probe.height} @ ${probe.fps || '?'} fps, codec=${probe.videoCodec}, bitrate=${probe.bitrateKbps || '?'} kbps, audio=${probe.audioCodec || 'none'}`,
            secretsToMask
          );
        }
      }

      await measureUploadSpeedKbps(false);
      const sysStats = await getSystemStats();
      appendStreamLog(
        entry,
        `Kondisi server: CPU ${sysStats.cpuPercent}% (${sysStats.cpuCores} core), RAM bebas ${sysStats.ramFreeMb} MB, upload ~${sysStats.uploadKbps || '?'} kbps`,
        secretsToMask
      );

      if (entry.manualStop || entry.status === 'stopped') return;

      const profile = await resolveAdaptiveProfile(
        {
          qualityMode,
          fps: Number(fps),
          videoBitrateKbps,
          audioBitrateKbps,
          smartCopy,
        },
        probe,
        sysStats,
        entry,
        secretsToMask
      );

      spawnFfmpegForEntry(entry, resolvedSourceType, resolvedInputTarget, profile);
    } catch (err) {
      if (!entry.manualStop && entry.status !== 'stopped') {
        entry.status = 'error';
        entry.endedAt = new Date().toISOString();
        entry.error = maskSecret(err.message || 'Gagal menyiapkan video streaming.', secretsToMask);
        appendStreamLog(entry, 'Error persiapan stream: ' + entry.error, secretsToMask);
      }
    }
  };

  // Jalankan persiapan di background agar HTTP start tidak timeout untuk file Drive besar
  const prepPromise = prepareAndLaunch();

  // Tunggu maksimal 1.5 detik jika file sudah di-cache agar status langsung 'live' bila siap cepat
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
    if (shouldStop && (entry.status === 'live' || entry.status === 'preparing')) {
      stopStreamProcess(entry, 'Dihentikan oleh pengguna.');
      stoppedIds.push(streamId);
    }
  }

  if (Boolean(all)) {
    await cleanupOrphanFfmpegOnWindows();
  }

  return res.json({ ok: true, stoppedIds });
});

app.use((err, _req, res, _next) => {
  return res.status(400).json({ ok: false, error: err.message || 'Permintaan tidak valid.' });
});

function shutdownAll() {
  for (const entry of activeStreams.values()) {
    if (entry.status === 'live' || entry.status === 'preparing') {
      stopStreamProcess(entry, 'Server dimatikan.');
    }
  }
  process.exit(0);
}

process.on('SIGINT', shutdownAll);
process.on('SIGTERM', shutdownAll);

app.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('====================================================');
  console.log('  KangBas Live Stream Server v2 AKTIF');
  console.log('  URL Lokal   : http://localhost:' + PORT);
  console.log('  Web Utama   : https://kangbas.my.id');
  console.log('  Folder Video: ' + VIDEOS_DIR);
  console.log('  Folder Log  : ' + LOGS_DIR);
  console.log('====================================================');
  console.log('');
});
