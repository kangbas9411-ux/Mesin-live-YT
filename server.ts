import 'dotenv/config';
import { execFile, spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { extractBearerToken, verifyFirebaseIdToken } from './shared/firebaseAuthVerify.ts';
import {
  buildDriveFfmpegUrl,
  buildDriveUrls,
  extractDriveFileId,
  getStreamQualityPreset,
  inspectGoogleDriveFile,
  inspectYoutubeLive,
  isValidStreamKey,
  type StreamQualityMode,
  type StreamQualityPreset,
} from './shared/mediaHandlers.ts';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '.data'));
const SESSION_STORE_FILE = path.join(DATA_DIR, 'active-sessions.enc.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'relay-settings.json');
const SESSION_KEY_FILE = path.join(DATA_DIR, '.session.key');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

type LifecycleStatus =
  | 'LIVE AKTIF'
  | 'MEMULIHKAN SESI'
  | 'PERSIAPAN AUTO-RESTART'
  | 'AUTO-RESTART BERHASIL'
  | 'AUTO-RESTART GAGAL'
  | 'STOP MANUAL';

interface ActiveStreamSession {
  id: string;
  ownerUid: string;
  driveUrl: string;
  fileId: string;
  streamKey: string;
  qualityMode: StreamQualityMode;
  proc: ChildProcess | null;
  status: 'preparing' | 'starting' | 'connecting' | 'live' | 'error' | 'stopped';
  lifecycleStatus: LifecycleStatus;
  lastError: string;
  startedAt: string;
  sessionStartedAtMs: number;
  cycleStartedAtMs: number;
  nextRestartAtMs: number | null;
  autoRestartIntervalMs: number;
  autoRestartCount: number;
  autoRestartState: 'idle' | 'preparing' | 'restarting' | 'succeeded' | 'failed';
  lastRestartAtMs: number | null;
  lastRestartError: string | null;
  restartSuccessBannerUntilMs: number | null;
  manualStop: boolean;
  switchingProcess: boolean;
  restartingSession: boolean;
  awaitingRestartConfirm: boolean;
  autoRestartTimer: ReturnType<typeof setInterval> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempts: number;
  rtmpTarget: string;
  inputUrl: string;
  probe: MediaProbeSummary | null;
  preset: StreamQualityPreset;
  secretsToMask: string[];
}

interface MediaProbeSummary {
  videoCodec: string | null;
  pixFmt: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  bitrateKbps: number | null;
  audioCodec: string | null;
  audioSampleRate: number | null;
  audioChannels: number | null;
}

const activeStreams = new Map<string, ActiveStreamSession>();

function getSessionAesKey(): Buffer {
  const envSecret =
    process.env.SESSION_ENCRYPTION_KEY?.trim() || process.env.STREAM_RELAY_SECRET?.trim();
  let secretMaterial = envSecret || '';
  if (!secretMaterial) {
    try {
      if (fs.existsSync(SESSION_KEY_FILE)) {
        secretMaterial = fs.readFileSync(SESSION_KEY_FILE, 'utf8').trim();
      }
      if (!secretMaterial) {
        secretMaterial = crypto.randomBytes(32).toString('hex');
        fs.writeFileSync(SESSION_KEY_FILE, secretMaterial, { encoding: 'utf8', mode: 0o600 });
      }
    } catch {
      secretMaterial = `${__dirname}:local-fallback`;
    }
  }
  return crypto.scryptSync(secretMaterial, 'amanlive-yt-session-salt-v1', 32);
}

const SESSION_AES_KEY = getSessionAesKey();

interface ServerRestartSettings {
  autoRestartEnabled: boolean;
  autoRestartIntervalMs: number;
}

function getDefaultRestartSettings(): ServerRestartSettings {
  const envSec = Number(process.env.AUTO_RESTART_INTERVAL_SECONDS || 0);
  const envHrs = Math.max(0.01, Number(process.env.AUTO_RESTART_INTERVAL_HOURS || 10));
  const intervalMs =
    Number.isFinite(envSec) && envSec > 0
      ? Math.max(15000, Math.round(envSec * 1000))
      : Math.max(15000, Math.round(envHrs * 3600 * 1000));
  return {
    autoRestartEnabled: true,
    autoRestartIntervalMs: intervalMs,
  };
}

function loadServerRestartSettings(): ServerRestartSettings {
  const defaults = getDefaultRestartSettings();
  try {
    if (!fs.existsSync(SETTINGS_FILE)) return defaults;
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) as Partial<ServerRestartSettings>;
    const envSec = Number(process.env.AUTO_RESTART_INTERVAL_SECONDS || 0);
    const intervalMs =
      Number.isFinite(envSec) && envSec > 0
        ? defaults.autoRestartIntervalMs
        : typeof raw.autoRestartIntervalMs === 'number' && raw.autoRestartIntervalMs >= 15000
        ? Math.round(raw.autoRestartIntervalMs)
        : defaults.autoRestartIntervalMs;
    return {
      autoRestartEnabled: typeof raw.autoRestartEnabled === 'boolean' ? raw.autoRestartEnabled : true,
      autoRestartIntervalMs: intervalMs,
    };
  } catch {
    return defaults;
  }
}

let serverRestartSettings = loadServerRestartSettings();

function saveServerRestartSettings(next: ServerRestartSettings): ServerRestartSettings {
  serverRestartSettings = {
    autoRestartEnabled: Boolean(next.autoRestartEnabled),
    autoRestartIntervalMs: Math.max(15000, Math.min(7 * 24 * 3600 * 1000, Math.round(next.autoRestartIntervalMs))),
  };
  try {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(serverRestartSettings, null, 2), 'utf8');
  } catch {
    // Ignore disk write error
  }
  return serverRestartSettings;
}

interface PersistedSessionRecord {
  id: string;
  ownerUid: string;
  driveUrl: string;
  fileId: string;
  streamKey: string;
  qualityMode: StreamQualityMode;
  sessionStartedAtMs: number;
  cycleStartedAtMs: number;
  autoRestartIntervalMs: number;
  autoRestartCount: number;
  lastRestartAtMs: number | null;
  lastRestartError: string | null;
}

function saveEncryptedSessionsToDisk(): void {
  try {
    const records: Record<string, PersistedSessionRecord> = {};
    for (const entry of activeStreams.values()) {
      if (
        !entry.manualStop &&
        ['preparing', 'starting', 'connecting', 'live'].includes(entry.status) &&
        entry.streamKey
      ) {
        records[entry.ownerUid] = {
          id: entry.id,
          ownerUid: entry.ownerUid,
          driveUrl: entry.driveUrl,
          fileId: entry.fileId,
          streamKey: entry.streamKey,
          qualityMode: entry.qualityMode,
          sessionStartedAtMs: entry.sessionStartedAtMs,
          cycleStartedAtMs: entry.cycleStartedAtMs,
          autoRestartIntervalMs: entry.autoRestartIntervalMs,
          autoRestartCount: entry.autoRestartCount,
          lastRestartAtMs: entry.lastRestartAtMs,
          lastRestartError: entry.lastRestartError,
        };
      }
    }
    const plaintext = JSON.stringify({ updatedAt: new Date().toISOString(), sessions: records });
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', SESSION_AES_KEY, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const tmp = `${SESSION_STORE_FILE}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        version: 1,
        alg: 'aes-256-gcm',
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        ciphertext: encrypted.toString('base64'),
      }),
      { encoding: 'utf8', mode: 0o600 }
    );
    fs.renameSync(tmp, SESSION_STORE_FILE);
  } catch {
    // Ignore store write failure
  }
}

function loadEncryptedSessionsFromDisk(): Record<string, PersistedSessionRecord> {
  try {
    if (!fs.existsSync(SESSION_STORE_FILE)) return {};
    const raw = JSON.parse(fs.readFileSync(SESSION_STORE_FILE, 'utf8')) as {
      alg?: string;
      iv?: string;
      tag?: string;
      ciphertext?: string;
    };
    if (raw.alg !== 'aes-256-gcm' || !raw.iv || !raw.tag || !raw.ciphertext) return {};
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      SESSION_AES_KEY,
      Buffer.from(raw.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(raw.tag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(raw.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(decrypted) as { sessions?: Record<string, PersistedSessionRecord> };
    return parsed.sessions ?? {};
  } catch {
    return {};
  }
}

function sanitizeFfmpegError(raw: string, secrets: string[]): string {
  let sanitized = raw;
  for (const secret of secrets) {
    if (secret) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    }
  }
  sanitized = sanitized.replace(/rtmps?:\/\/[^\s]+/gi, 'rtmp://a.rtmp.youtube.com/live2/[REDACTED]');
  return sanitized.trim().slice(-400);
}

function stopChildProcessOnly(proc: ChildProcess | null): Promise<void> {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null) {
      resolve();
      return;
    }

    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    proc.once('close', done);

    try {
      if (proc.stdin && proc.stdin.writable) {
        proc.stdin.write('q\n');
        proc.stdin.end();
      }
    } catch {
      // Ignore stdin close errors
    }

    try {
      proc.kill('SIGTERM');
    } catch {
      // Ignore if already exited
    }

    const killTimer = setTimeout(() => {
      try {
        if (proc.exitCode === null) {
          proc.kill('SIGKILL');
        }
      } catch {
        // Ignore if already exited
      }
      done();
    }, 2000);
    killTimer.unref();
  });
}

async function stopSessionStream(ownerUid: string, clearSecrets = true): Promise<boolean> {
  const existing = activeStreams.get(ownerUid);
  if (!existing) return false;

  existing.manualStop = true;
  existing.restartingSession = false;
  existing.awaitingRestartConfirm = false;
  existing.lifecycleStatus = 'STOP MANUAL';
  existing.status = 'stopped';

  if (existing.autoRestartTimer) {
    clearInterval(existing.autoRestartTimer);
    existing.autoRestartTimer = null;
  }
  if (existing.reconnectTimer) {
    clearTimeout(existing.reconnectTimer);
    existing.reconnectTimer = null;
  }

  const procToStop = existing.proc;
  existing.proc = null;
  await stopChildProcessOnly(procToStop);

  if (clearSecrets) {
    existing.streamKey = '';
    existing.driveUrl = '';
    existing.rtmpTarget = '';
    existing.secretsToMask = [];
    activeStreams.delete(ownerUid);
    saveEncryptedSessionsToDisk();
  }

  return true;
}

function normalizeRelayBase(raw?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function buildRelayForwardHeaders(secret?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': 'AmanLiveYoutube-Express/1.0',
  };
  const trimmed = secret?.trim();
  if (trimmed) {
    headers['x-api-key'] = trimmed;
    headers['x-relay-secret'] = trimmed;
    headers.Authorization = `Bearer ${trimmed}`;
  }
  return headers;
}

function sanitizeRelayStreamId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(trimmed)) return null;
  return trimmed;
}

async function requireFirebaseUser(req: express.Request, res: express.Response) {
  const token = extractBearerToken(req.header('authorization'));
  const verified = await verifyFirebaseIdToken(token);
  if (!verified) {
    res.status(401).json({
      ok: false,
      error: 'Sesi login Firebase tidak valid. Silakan masuk kembali.',
    });
    return null;
  }
  return verified;
}

function parseFrameRate(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.includes('/')) return null;
  const [numStr, denStr] = raw.split('/');
  const num = Number(numStr);
  const den = Number(denStr);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return null;
  const fps = num / den;
  return fps > 0 && fps <= 240 ? Number(fps.toFixed(2)) : null;
}

async function probeMediaStream(inputUrl: string): Promise<MediaProbeSummary | null> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', inputUrl],
      { timeout: 9000, maxBuffer: 1024 * 1024 }
    );

    const parsed = JSON.parse(stdout) as {
      format?: { bit_rate?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        pix_fmt?: string;
        width?: number;
        height?: number;
        r_frame_rate?: string;
        avg_frame_rate?: string;
        bit_rate?: string;
        sample_rate?: string;
        channels?: number;
      }>;
    };

    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');

    const rawBitrate = Number(videoStream?.bit_rate || parsed.format?.bit_rate || 0);
    const bitrateKbps =
      Number.isFinite(rawBitrate) && rawBitrate > 0 ? Math.round(rawBitrate / 1000) : null;

    const sampleRateNum = Number(audioStream?.sample_rate || 0);

    return {
      videoCodec: videoStream?.codec_name?.toLowerCase() ?? null,
      pixFmt: videoStream?.pix_fmt?.toLowerCase() ?? null,
      width: typeof videoStream?.width === 'number' ? videoStream.width : null,
      height: typeof videoStream?.height === 'number' ? videoStream.height : null,
      fps:
        parseFrameRate(videoStream?.avg_frame_rate) ??
        parseFrameRate(videoStream?.r_frame_rate),
      bitrateKbps,
      audioCodec: audioStream?.codec_name?.toLowerCase() ?? null,
      audioSampleRate:
        Number.isFinite(sampleRateNum) && sampleRateNum > 0 ? sampleRateNum : null,
      audioChannels: typeof audioStream?.channels === 'number' ? audioStream.channels : null,
    };
  } catch {
    return null;
  }
}

function buildYoutubeFfmpegArgs(
  inputUrl: string,
  rtmpTarget: string,
  probe: MediaProbeSummary | null,
  preset: StreamQualityPreset
): { args: string[]; videoMode: 'copy' | 'transcode'; audioMode: 'copy' | 'transcode' } {
  const args: string[] = [
    '-hide_banner',
    '-loglevel',
    'warning',
    '-fflags',
    '+genpts',
    '-reconnect',
    '1',
    '-reconnect_streamed',
    '1',
    '-reconnect_delay_max',
    '5',
    '-re',
    '-stream_loop',
    '-1',
    '-i',
    inputUrl,
  ];

  // For 'auto', allow compatible H.264 sources up to 1080p / 6000 kbps to pass through untouched.
  // For explicit presets (480p, 720p, 1080p), copy only when the source already fits within target limits.
  const copyMaxW = preset.mode === 'auto' ? 1920 : preset.maxWidth;
  const copyMaxH = preset.mode === 'auto' ? 1080 : preset.maxHeight;
  const copyMaxBitrateKbps = preset.mode === 'auto' ? 6000 : Math.round(preset.maxrateKbps * 1.15);

  const canCopyVideo = Boolean(
    preset.smartCopy &&
      probe &&
      probe.videoCodec === 'h264' &&
      probe.pixFmt === 'yuv420p' &&
      probe.width !== null &&
      probe.height !== null &&
      probe.width > 0 &&
      probe.height > 0 &&
      probe.width <= copyMaxW &&
      probe.height <= copyMaxH &&
      probe.fps !== null &&
      probe.fps <= 60.5 &&
      probe.bitrateKbps !== null &&
      probe.bitrateKbps <= copyMaxBitrateKbps
  );

  const canCopyAudio = Boolean(
    canCopyVideo &&
      probe &&
      probe.audioCodec === 'aac' &&
      (probe.audioSampleRate === 44100 || probe.audioSampleRate === 48000) &&
      probe.audioChannels === preset.audioChannels
  );

  if (canCopyVideo) {
    args.push('-c:v', 'copy');
  } else {
    const targetW = preset.mode === 'auto' ? 1280 : preset.maxWidth;
    const targetH = preset.mode === 'auto' ? 720 : preset.maxHeight;
    const gopSize = preset.fps * 2;
    const scaleFilter =
      `scale='min(${targetW},iw)':'min(${targetH},ih)':force_original_aspect_ratio=decrease,` +
      `scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1`;

    args.push(
      '-vf',
      scaleFilter,
      '-r',
      String(preset.fps),
      '-c:v',
      preset.encoder,
      '-preset',
      preset.preset,
      '-tune',
      'zerolatency',
      '-b:v',
      `${preset.videoBitrateKbps}k`,
      '-maxrate',
      `${preset.maxrateKbps}k`,
      '-bufsize',
      `${preset.bufsizeKbps}k`,
      '-pix_fmt',
      'yuv420p',
      '-g',
      String(gopSize),
      '-keyint_min',
      String(preset.fps),
      '-sc_threshold',
      '0'
    );
  }

  if (canCopyAudio) {
    args.push('-c:a', 'copy');
  } else {
    args.push(
      '-af',
      'aresample=async=1:first_pts=0',
      '-c:a',
      'aac',
      '-b:a',
      `${preset.audioBitrateKbps}k`,
      '-ar',
      String(preset.audioSampleRate),
      '-ac',
      String(preset.audioChannels)
    );
  }

  args.push('-flvflags', 'no_duration_filesize', '-f', 'flv', rtmpTarget);

  return {
    args,
    videoMode: canCopyVideo ? 'copy' : 'transcode',
    audioMode: canCopyAudio ? 'copy' : 'transcode',
  };
}

async function waitForFfmpegStartup(session: ActiveStreamSession, waitMs = 1800): Promise<boolean> {
  if (!session.proc) return false;
  return new Promise((resolve) => {
    const proc = session.proc!;
    const timer = setTimeout(() => {
      resolve(session.status !== 'error' && proc.exitCode === null);
    }, waitMs);

    const onEarlyFinish = () => {
      clearTimeout(timer);
      resolve(false);
    };

    proc.once('exit', onEarlyFinish);
    proc.once('error', onEarlyFinish);
  });
}

function buildMonitoringFromSession(session: ActiveStreamSession) {
  const now = Date.now();
  const remainingRestartSeconds =
    session.nextRestartAtMs && !session.manualStop
      ? Math.max(0, Math.ceil((session.nextRestartAtMs - now) / 1000))
      : null;

  return {
    youtubeConnection: session.status === 'live' ? 'Terhubung' : 'Menghubungkan',
    streamStatus: session.status,
    lifecycleStatus: session.lifecycleStatus,
    sessionStartedAtMs: session.sessionStartedAtMs,
    cycleStartedAtMs: session.cycleStartedAtMs,
    nextRestartAtMs: session.nextRestartAtMs,
    remainingRestartSeconds,
    autoRestartEnabled: serverRestartSettings.autoRestartEnabled,
    autoRestartIntervalMs: session.autoRestartIntervalMs,
    autoRestartCount: session.autoRestartCount,
    autoRestartState: session.autoRestartState,
    lastRestartAtMs: session.lastRestartAtMs,
    lastRestartError: session.lastRestartError,
    ffmpegRunning: Boolean(session.proc && session.proc.exitCode === null),
    ffmpegPid: session.proc?.pid ?? null,
    relayReachable: true,
  };
}

function spawnLocalFfmpegForSession(session: ActiveStreamSession): void {
  if (session.manualStop || session.status === 'stopped') return;
  const { args } = buildYoutubeFfmpegArgs(
    session.inputUrl,
    session.rtmpTarget,
    session.probe,
    session.preset
  );

  const proc = spawn('ffmpeg', args, {
    shell: false,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  session.proc = proc;
  session.status = 'connecting';

  proc.stderr?.on('data', (chunk: Buffer) => {
    const safeChunk = sanitizeFfmpegError(chunk.toString('utf8'), session.secretsToMask);
    if (safeChunk) {
      const combined = session.lastError ? `${session.lastError} | ${safeChunk}` : safeChunk;
      session.lastError = combined.slice(-400);
    }
  });

  proc.on('exit', (code) => {
    if (session.switchingProcess || session.manualStop || session.status === 'stopped') {
      return;
    }
    if (code !== 0 && code !== null) {
      session.status = 'error';
      if (session.awaitingRestartConfirm) {
        session.awaitingRestartConfirm = false;
        session.autoRestartState = 'failed';
        session.lifecycleStatus = 'AUTO-RESTART GAGAL';
        session.lastRestartError = session.lastError || `FFmpeg keluar (kode: ${code}).`;
      }
    }
  });

  proc.on('error', (err) => {
    session.status = 'error';
    session.lastError = sanitizeFfmpegError(err.message, session.secretsToMask);
    if (session.awaitingRestartConfirm) {
      session.awaitingRestartConfirm = false;
      session.autoRestartState = 'failed';
      session.lifecycleStatus = 'AUTO-RESTART GAGAL';
      session.lastRestartError = session.lastError;
    }
  });
}

async function performLocalAutoRestart(session: ActiveStreamSession): Promise<void> {
  if (session.manualStop || session.status === 'stopped' || session.restartingSession) return;
  session.restartingSession = true;
  session.switchingProcess = true;
  session.autoRestartState = 'restarting';
  session.lifecycleStatus = 'PERSIAPAN AUTO-RESTART';

  try {
    const oldProc = session.proc;
    session.proc = null;
    await stopChildProcessOnly(oldProc);

    if (session.manualStop || (session.status as ActiveStreamSession['status']) === 'stopped') {
      return;
    }

    session.cycleStartedAtMs = Date.now();
    session.autoRestartIntervalMs = serverRestartSettings.autoRestartIntervalMs;
    session.nextRestartAtMs = session.cycleStartedAtMs + session.autoRestartIntervalMs;
    session.awaitingRestartConfirm = true;
    saveEncryptedSessionsToDisk();

    if (process.env.ENABLE_SERVER_FFMPEG === 'true') {
      session.switchingProcess = false;
      spawnLocalFfmpegForSession(session);
      const healthy = await waitForFfmpegStartup(session, 1800);
      if (!healthy && !session.manualStop) {
        session.awaitingRestartConfirm = false;
        session.autoRestartState = 'failed';
        session.lifecycleStatus = 'AUTO-RESTART GAGAL';
        session.lastRestartError = session.lastError || 'FFmpeg gagal saat auto-restart.';
        saveEncryptedSessionsToDisk();
        return;
      }
    }

    if (!session.manualStop) {
      session.status = 'live';
      session.awaitingRestartConfirm = false;
      session.autoRestartCount += 1;
      session.lastRestartAtMs = Date.now();
      session.lastRestartError = null;
      session.autoRestartState = 'succeeded';
      session.lifecycleStatus = 'AUTO-RESTART BERHASIL';
      session.restartSuccessBannerUntilMs = Date.now() + 30000;
      saveEncryptedSessionsToDisk();
    }
  } finally {
    session.switchingProcess = false;
    session.restartingSession = false;
  }
}

function attachLocalAutoRestartTimer(session: ActiveStreamSession): void {
  if (session.autoRestartTimer) clearInterval(session.autoRestartTimer);
  session.autoRestartTimer = setInterval(() => {
    if (session.manualStop || session.status === 'stopped' || !serverRestartSettings.autoRestartEnabled) {
      return;
    }
    const now = Date.now();
    session.autoRestartIntervalMs = serverRestartSettings.autoRestartIntervalMs;
    if (!session.nextRestartAtMs) {
      session.nextRestartAtMs = session.cycleStartedAtMs + session.autoRestartIntervalMs;
    }
    if (
      session.lifecycleStatus === 'AUTO-RESTART BERHASIL' &&
      session.restartSuccessBannerUntilMs &&
      now >= session.restartSuccessBannerUntilMs
    ) {
      session.lifecycleStatus = 'LIVE AKTIF';
      session.restartSuccessBannerUntilMs = null;
    }
    if (session.restartingSession || session.switchingProcess) return;

    const remainingMs = session.nextRestartAtMs - now;
    const prepLeadMs = Math.min(60000, Math.max(5000, Math.floor(session.autoRestartIntervalMs * 0.15)));
    if (remainingMs <= 0) {
      void performLocalAutoRestart(session);
    } else if (remainingMs <= prepLeadMs && session.status === 'live') {
      if (session.lifecycleStatus !== 'PERSIAPAN AUTO-RESTART') {
        session.lifecycleStatus = 'PERSIAPAN AUTO-RESTART';
        session.autoRestartState = 'preparing';
        saveEncryptedSessionsToDisk();
      }
    }
  }, 1000);
  if (session.autoRestartTimer.unref) session.autoRestartTimer.unref();
}

async function startServer() {
  const app = express();
  const port = Number(process.env.PORT || 3000);

  app.use(express.json({ limit: '64kb' }));

  app.get('/api/status', (_req, res) => {
    res.json({
      youtubeApiConfigured: Boolean(process.env.YOUTUBE_API_KEY?.trim()),
      driveApiConfigured: Boolean(process.env.GOOGLE_DRIVE_API_KEY?.trim()),
      ffmpegEnabled: process.env.ENABLE_SERVER_FFMPEG === 'true',
      activeStreamsCount: activeStreams.size,
    });
  });

  app.post('/api/drive/inspect', async (req, res) => {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!rawUrl || rawUrl.length > 1000) {
      res.status(400).json({ error: 'Masukkan tautan Google Drive yang valid.' });
      return;
    }

    try {
      const result = await inspectGoogleDriveFile(
        rawUrl,
        process.env.GOOGLE_DRIVE_API_KEY
      );
      res.json(result);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Gagal mengambil data file Google Drive.';
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/youtube/live', async (req, res) => {
    const rawInput =
      typeof req.body?.urlOrId === 'string' ? req.body.urlOrId.trim() : '';
    if (!rawInput || rawInput.length > 1000) {
      res.status(400).json({ error: 'Masukkan tautan atau ID YouTube yang valid.' });
      return;
    }

    try {
      const result = await inspectYoutubeLive(rawInput, process.env.YOUTUBE_API_KEY);
      res.json(result);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Gagal mengambil data siaran YouTube.';
      res.status(400).json({ error: message });
    }
  });

  app.get('/api/stream/active', async (req, res) => {
    const verified = await requireFirebaseUser(req, res);
    if (!verified) return;

    const relayBase = normalizeRelayBase(process.env.STREAM_RELAY_URL);
    if (relayBase) {
      try {
        const relayRes = await fetch(
          `${relayBase}/api/streams/active?ownerUid=${encodeURIComponent(verified.uid)}`,
          {
            method: 'GET',
            headers: buildRelayForwardHeaders(process.env.STREAM_RELAY_SECRET),
            signal: AbortSignal.timeout(8000),
          }
        );
        if (!relayRes.ok) {
          res.status(503).json({
            ok: false,
            backendUnavailable: true,
            error: `Server relay belum merespons (HTTP ${relayRes.status}). Data sesi aktif tidak dihapus.`,
          });
          return;
        }
        const data = (await relayRes.json()) as {
          found?: boolean;
          settings?: Record<string, unknown>;
          session?: Record<string, unknown> | null;
        };
        if (!data.found || !data.session) {
          res.json({
            ok: true,
            active: false,
            relayActive: true,
            backendUnavailable: false,
            settings: data.settings ?? null,
            session: null,
          });
          return;
        }
        res.json({
          ok: true,
          active: true,
          relayActive: true,
          backendUnavailable: false,
          settings: data.settings ?? null,
          session: data.session,
        });
        return;
      } catch {
        res.status(503).json({
          ok: false,
          backendUnavailable: true,
          error: 'Server relay sedang tidak terjangkau. Data sesi aktif tidak dihapus.',
        });
        return;
      }
    }

    const session = activeStreams.get(verified.uid);
    if (
      !session ||
      session.manualStop ||
      session.status === 'stopped' ||
      session.status === 'error' ||
      !session.streamKey
    ) {
      res.json({
        ok: true,
        active: false,
        relayActive: process.env.ENABLE_SERVER_FFMPEG === 'true',
        backendUnavailable: false,
        settings: serverRestartSettings,
        session: null,
      });
      return;
    }

    const monitoring = buildMonitoringFromSession(session);
    res.json({
      ok: true,
      active: true,
      relayActive: process.env.ENABLE_SERVER_FFMPEG === 'true',
      backendUnavailable: false,
      settings: serverRestartSettings,
      session: {
        id: session.id,
        ownerUid: session.ownerUid,
        driveUrl: session.driveUrl,
        fileId: session.fileId,
        streamKey: session.streamKey,
        qualityMode: session.qualityMode,
        status: session.status,
        lifecycleStatus: session.lifecycleStatus,
        startedAt: session.startedAt,
        sessionStartedAtMs: session.sessionStartedAtMs,
        cycleStartedAtMs: session.cycleStartedAtMs,
        nextRestartAtMs: session.nextRestartAtMs,
        remainingRestartSeconds: monitoring.remainingRestartSeconds,
        autoRestartEnabled: monitoring.autoRestartEnabled,
        autoRestartIntervalMs: session.autoRestartIntervalMs,
        autoRestartCount: session.autoRestartCount,
        autoRestartState: session.autoRestartState,
        lastRestartAtMs: session.lastRestartAtMs,
        lastRestartError: session.lastRestartError,
        ffmpegRunning: monitoring.ffmpegRunning,
        ffmpegPid: monitoring.ffmpegPid,
      },
    });
  });

  app.get('/api/stream/settings', async (req, res) => {
    const verified = await requireFirebaseUser(req, res);
    if (!verified) return;

    const relayBase = normalizeRelayBase(process.env.STREAM_RELAY_URL);
    if (relayBase) {
      try {
        const relayRes = await fetch(`${relayBase}/api/streams/settings`, {
          method: 'GET',
          headers: buildRelayForwardHeaders(process.env.STREAM_RELAY_SECRET),
          signal: AbortSignal.timeout(7000),
        });
        const data = await relayRes.json().catch(() => ({}));
        res.status(relayRes.status).json(data);
        return;
      } catch {
        res.status(503).json({ ok: false, error: 'Gagal menghubungi server relay.' });
        return;
      }
    }

    res.json({
      ok: true,
      settings: {
        ...serverRestartSettings,
        autoRestartIntervalHours: Number((serverRestartSettings.autoRestartIntervalMs / 3600000).toFixed(4)),
        autoRestartIntervalSeconds: Math.round(serverRestartSettings.autoRestartIntervalMs / 1000),
      },
    });
  });

  app.post('/api/stream/settings', async (req, res) => {
    const verified = await requireFirebaseUser(req, res);
    if (!verified) return;
    if (!verified.isAdmin) {
      res.status(403).json({
        ok: false,
        error: 'Hanya admin terverifikasi yang dapat mengubah pengaturan auto-restart server.',
      });
      return;
    }

    const relayBase = normalizeRelayBase(process.env.STREAM_RELAY_URL);
    if (relayBase) {
      try {
        const relayRes = await fetch(`${relayBase}/api/streams/settings`, {
          method: 'POST',
          headers: buildRelayForwardHeaders(process.env.STREAM_RELAY_SECRET),
          body: JSON.stringify(req.body ?? {}),
          signal: AbortSignal.timeout(8000),
        });
        const data = await relayRes.json().catch(() => ({}));
        res.status(relayRes.status).json(data);
        return;
      } catch {
        res.status(503).json({ ok: false, error: 'Gagal menyimpan pengaturan auto-restart ke server relay.' });
        return;
      }
    }

    const {
      autoRestartEnabled,
      autoRestartIntervalHours,
      autoRestartIntervalSeconds,
      autoRestartIntervalMs,
    } = (req.body ?? {}) as {
      autoRestartEnabled?: unknown;
      autoRestartIntervalHours?: unknown;
      autoRestartIntervalSeconds?: unknown;
      autoRestartIntervalMs?: unknown;
    };

    let nextMs = serverRestartSettings.autoRestartIntervalMs;
    if (Number.isFinite(Number(autoRestartIntervalMs)) && Number(autoRestartIntervalMs) >= 15000) {
      nextMs = Math.round(Number(autoRestartIntervalMs));
    } else if (Number.isFinite(Number(autoRestartIntervalSeconds)) && Number(autoRestartIntervalSeconds) >= 15) {
      nextMs = Math.round(Number(autoRestartIntervalSeconds) * 1000);
    } else if (Number.isFinite(Number(autoRestartIntervalHours)) && Number(autoRestartIntervalHours) > 0) {
      nextMs = Math.round(Number(autoRestartIntervalHours) * 3600 * 1000);
    }

    const saved = saveServerRestartSettings({
      autoRestartEnabled:
        typeof autoRestartEnabled === 'boolean'
          ? autoRestartEnabled
          : serverRestartSettings.autoRestartEnabled,
      autoRestartIntervalMs: nextMs,
    });

    const nowMs = Date.now();
    for (const s of activeStreams.values()) {
      if (!s.manualStop && s.status !== 'stopped') {
        s.autoRestartIntervalMs = saved.autoRestartIntervalMs;
        s.nextRestartAtMs = (s.cycleStartedAtMs || nowMs) + saved.autoRestartIntervalMs;
        saveEncryptedSessionsToDisk();
      }
    }

    res.json({
      ok: true,
      settings: {
        ...saved,
        autoRestartIntervalHours: Number((saved.autoRestartIntervalMs / 3600000).toFixed(4)),
        autoRestartIntervalSeconds: Math.round(saved.autoRestartIntervalMs / 1000),
      },
    });
  });

  app.post('/api/stream/start', async (req, res) => {
    const verified = await requireFirebaseUser(req, res);
    if (!verified) return;

    const driveUrl = typeof req.body?.driveUrl === 'string' ? req.body.driveUrl.trim() : '';
    const streamKey =
      typeof req.body?.streamKey === 'string' ? req.body.streamKey.trim() : '';
    const qualityPreset = getStreamQualityPreset(req.body?.qualityMode);
    const ownerUid = verified.uid;

    const fileId = extractDriveFileId(driveUrl);
    if (!fileId) {
      res.status(400).json({ error: 'URL Video Google Drive tidak valid.' });
      return;
    }

    if (!isValidStreamKey(streamKey)) {
      res.status(400).json({ error: 'Masukkan YouTube Stream Key yang valid (tanpa spasi).' });
      return;
    }

    const { previewUrl } = buildDriveUrls(fileId);
    const relayBase = normalizeRelayBase(process.env.STREAM_RELAY_URL);

    if (relayBase) {
      try {
        const headers = buildRelayForwardHeaders(process.env.STREAM_RELAY_SECRET);
        const sourceUrl = buildDriveFfmpegUrl(fileId, process.env.GOOGLE_DRIVE_API_KEY);
        const relayRes = await fetch(`${relayBase}/api/streams/start`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            title: `AMAN LIVE YOUTUBE (${ownerUid.slice(0, 12)})`,
            streamKey,
            driveUrl,
            sourceType: 'url',
            sourceUrl,
            fileId,
            ownerUid,
            sessionId: ownerUid,
            autoDownload: true,
            replaceExisting: true,
            loop: true,
            qualityMode: qualityPreset.mode,
            resolution: qualityPreset.resolution,
            fps: qualityPreset.fps,
            videoBitrateKbps: qualityPreset.videoBitrateKbps,
            maxrateKbps: qualityPreset.maxrateKbps,
            bufsizeKbps: qualityPreset.bufsizeKbps,
            audioBitrateKbps: qualityPreset.audioBitrateKbps,
            audioSampleRate: qualityPreset.audioSampleRate,
            audioChannels: qualityPreset.audioChannels,
            encoder: qualityPreset.encoder,
            preset: qualityPreset.preset,
            copyCodec: qualityPreset.smartCopy,
            smartCopy: qualityPreset.smartCopy,
          }),
          signal: AbortSignal.timeout(20000),
        });
        const relayData = (await relayRes.json().catch(() => ({}))) as {
          error?: string;
          stream?: {
            id?: string;
            startedAt?: string;
            status?: string;
            lifecycleStatus?: string;
            sessionStartedAtMs?: number;
            cycleStartedAtMs?: number;
            nextRestartAtMs?: number | null;
            remainingRestartSeconds?: number | null;
            autoRestartEnabled?: boolean;
            autoRestartIntervalMs?: number;
            autoRestartCount?: number;
          };
        };
        if (!relayRes.ok) {
          res.status(relayRes.status).json({
            error: relayData?.error || `Server relay gagal memulai siaran (HTTP ${relayRes.status}).`,
          });
          return;
        }
        res.json({
          ok: true,
          relayActive: true,
          relayStreamId: sanitizeRelayStreamId(relayData?.stream?.id),
          streamStatus: relayData?.stream?.status || 'preparing',
          lifecycleStatus: relayData?.stream?.lifecycleStatus || 'MEMULIHKAN SESI',
          sessionStartedAtMs: relayData?.stream?.sessionStartedAtMs || Date.now(),
          cycleStartedAtMs: relayData?.stream?.cycleStartedAtMs || Date.now(),
          nextRestartAtMs: relayData?.stream?.nextRestartAtMs ?? null,
          remainingRestartSeconds: relayData?.stream?.remainingRestartSeconds ?? null,
          autoRestartEnabled: relayData?.stream?.autoRestartEnabled ?? true,
          autoRestartIntervalMs: relayData?.stream?.autoRestartIntervalMs ?? 36000000,
          autoRestartCount: relayData?.stream?.autoRestartCount ?? 0,
          fileId,
          previewUrl,
          qualityMode: qualityPreset.mode,
          startedAt: relayData?.stream?.startedAt || new Date().toISOString(),
          message: `Siaran langsung (${qualityPreset.label}) dikirim ke server YouTube.`,
        });
        return;
      } catch {
        res.status(502).json({ error: 'Gagal menghubungi server relay untuk memulai siaran.' });
        return;
      }
    }

    await stopSessionStream(ownerUid, true);

    const driveApiKey = process.env.GOOGLE_DRIVE_API_KEY?.trim();
    const inputUrl = buildDriveFfmpegUrl(fileId, driveApiKey);
    const rtmpTarget = `rtmp://a.rtmp.youtube.com/live2/${encodeURIComponent(streamKey)}`;
    const secretsToMask = [streamKey, driveApiKey ?? '', process.env.STREAM_RELAY_SECRET?.trim() ?? ''];
    const nowMs = Date.now();
    const intervalMs = serverRestartSettings.autoRestartIntervalMs;

    const session: ActiveStreamSession = {
      id: `local_${ownerUid.slice(0, 12)}_${nowMs}`,
      ownerUid,
      driveUrl,
      fileId,
      streamKey,
      qualityMode: qualityPreset.mode,
      proc: null,
      status: process.env.ENABLE_SERVER_FFMPEG === 'true' ? 'starting' : 'live',
      lifecycleStatus: 'LIVE AKTIF',
      lastError: '',
      startedAt: new Date(nowMs).toISOString(),
      sessionStartedAtMs: nowMs,
      cycleStartedAtMs: nowMs,
      nextRestartAtMs: nowMs + intervalMs,
      autoRestartIntervalMs: intervalMs,
      autoRestartCount: 0,
      autoRestartState: 'idle',
      lastRestartAtMs: null,
      lastRestartError: null,
      restartSuccessBannerUntilMs: null,
      manualStop: false,
      switchingProcess: false,
      restartingSession: false,
      awaitingRestartConfirm: false,
      autoRestartTimer: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
      rtmpTarget,
      inputUrl,
      probe: null,
      preset: qualityPreset,
      secretsToMask,
    };

    if (process.env.ENABLE_SERVER_FFMPEG === 'true') {
      session.probe = await probeMediaStream(inputUrl);
      try {
        activeStreams.set(ownerUid, session);
        spawnLocalFfmpegForSession(session);
        const healthyStart = await waitForFfmpegStartup(session);
        if (!healthyStart) {
          await stopSessionStream(ownerUid, true);
          res.status(502).json({
            error: session.lastError
              ? `FFmpeg berhenti saat memulai siaran: ${session.lastError}`
              : 'FFmpeg gagal terhubung ke YouTube atau video Google Drive tidak bisa diakses.',
          });
          return;
        }
        session.status = 'live';
        session.lifecycleStatus = 'LIVE AKTIF';
        saveEncryptedSessionsToDisk();
        attachLocalAutoRestartTimer(session);

        const monitoring = buildMonitoringFromSession(session);
        res.json({
          ok: true,
          relayActive: true,
          relayStreamId: session.id,
          streamStatus: 'live',
          lifecycleStatus: session.lifecycleStatus,
          sessionStartedAtMs: session.sessionStartedAtMs,
          cycleStartedAtMs: session.cycleStartedAtMs,
          nextRestartAtMs: session.nextRestartAtMs,
          remainingRestartSeconds: monitoring.remainingRestartSeconds,
          autoRestartEnabled: monitoring.autoRestartEnabled,
          autoRestartIntervalMs: session.autoRestartIntervalMs,
          autoRestartCount: session.autoRestartCount,
          fileId,
          previewUrl,
          qualityMode: qualityPreset.mode,
          startedAt: session.startedAt,
          message: `Siaran langsung (${qualityPreset.label}) dikirim ke server YouTube.`,
        });
        return;
      } catch {
        await stopSessionStream(ownerUid, true);
        res.status(500).json({ error: 'FFmpeg gagal dijalankan di server.' });
        return;
      }
    }

    activeStreams.set(ownerUid, session);
    saveEncryptedSessionsToDisk();
    attachLocalAutoRestartTimer(session);
    const monitoring = buildMonitoringFromSession(session);

    res.json({
      ok: true,
      relayActive: false,
      relayStreamId: session.id,
      streamStatus: 'live',
      lifecycleStatus: session.lifecycleStatus,
      sessionStartedAtMs: session.sessionStartedAtMs,
      cycleStartedAtMs: session.cycleStartedAtMs,
      nextRestartAtMs: session.nextRestartAtMs,
      remainingRestartSeconds: monitoring.remainingRestartSeconds,
      autoRestartEnabled: monitoring.autoRestartEnabled,
      autoRestartIntervalMs: session.autoRestartIntervalMs,
      autoRestartCount: session.autoRestartCount,
      fileId,
      previewUrl,
      qualityMode: qualityPreset.mode,
      startedAt: session.startedAt,
      message: 'Siaran aktif.',
    });
  });

  app.post('/api/stream/stop', async (req, res) => {
    const verified = await requireFirebaseUser(req, res);
    if (!verified) return;

    const relayBase = normalizeRelayBase(process.env.STREAM_RELAY_URL);
    if (relayBase) {
      const relayStreamId = sanitizeRelayStreamId(req.body?.relayStreamId);
      try {
        const relayRes = await fetch(`${relayBase}/api/streams/stop`, {
          method: 'POST',
          headers: buildRelayForwardHeaders(process.env.STREAM_RELAY_SECRET),
          body: JSON.stringify({
            id: relayStreamId,
            ownerUid: verified.uid,
          }),
          signal: AbortSignal.timeout(10000),
        });
        const relayData = (await relayRes.json().catch(() => ({}))) as {
          error?: string;
          stoppedIds?: string[];
          lifecycleStatus?: string;
        };
        if (!relayRes.ok) {
          res.status(relayRes.status).json({
            error: relayData?.error || `Server relay gagal menghentikan siaran (HTTP ${relayRes.status}).`,
          });
          return;
        }
        res.json({
          ok: true,
          stoppedIds: relayData?.stoppedIds ?? [],
          lifecycleStatus: relayData?.lifecycleStatus || 'STOP MANUAL',
          stoppedAt: new Date().toISOString(),
          message: 'Siaran dihentikan manual. Jadwal auto-restart dan Stream Key telah dihapus.',
        });
        return;
      } catch {
        res.status(503).json({
          error: 'Server relay tidak merespons perintah STOP. Sesi tidak dihapus sebelum relay mengonfirmasi berhenti.',
        });
        return;
      }
    }

    const stopped = await stopSessionStream(verified.uid, true);

    res.json({
      ok: true,
      stopped,
      lifecycleStatus: 'STOP MANUAL',
      stoppedAt: new Date().toISOString(),
      message: 'Siaran dihentikan manual. Jadwal auto-restart dan Stream Key telah dihapus.',
    });
  });

  app.get('/api/stream/health', async (req, res) => {
    const verified = await requireFirebaseUser(req, res);
    if (!verified) return;

    const relayBase = normalizeRelayBase(process.env.STREAM_RELAY_URL);
    if (relayBase) {
      try {
        const relayRes = await fetch(
          `${relayBase}/api/streams?ownerUid=${encodeURIComponent(verified.uid)}`,
          {
            method: 'GET',
            headers: buildRelayForwardHeaders(process.env.STREAM_RELAY_SECRET),
            signal: AbortSignal.timeout(6000),
          }
        );
        if (!relayRes.ok) {
          res.json({
            ok: false,
            relayActive: true,
            backendUnavailable: true,
            alive: null,
            status: 'unknown',
          });
          return;
        }
        const verifyJson = (await relayRes.json()) as {
          system?: Record<string, unknown>;
          streams?: Array<Record<string, unknown>>;
        };
        const streamsForUser = Array.isArray(verifyJson.streams) ? verifyJson.streams : [];
        const matched =
          streamsForUser.find((s) => s.ownerUid === verified.uid && ['preparing', 'connecting', 'live'].includes(String(s.status || ''))) ||
          streamsForUser.find((s) => s.ownerUid === verified.uid);

        if (!matched || matched.status === 'error' || matched.status === 'stopped') {
          res.json({
            ok: true,
            relayActive: true,
            alive: false,
            status: String(matched?.status || 'stopped'),
            lifecycleStatus: String(
              matched?.lifecycleStatus || (matched?.status === 'error' ? 'AUTO-RESTART GAGAL' : 'STOP MANUAL')
            ),
            error: String(
              matched?.error || matched?.lastError || matched?.lastLog || 'Proses streaming berhenti.'
            ),
          });
          return;
        }

        res.json({
          ok: true,
          relayActive: true,
          alive: true,
          status: String(matched.status || 'live'),
          lifecycleStatus: String(matched.lifecycleStatus || 'LIVE AKTIF'),
          detail: typeof matched.lastLog === 'string' ? matched.lastLog : undefined,
          monitoring: {
            youtubeConnection: matched.youtubeConnection ?? 'Terhubung',
            streamStatus: matched.status ?? 'live',
            lifecycleStatus: matched.lifecycleStatus ?? 'LIVE AKTIF',
            sessionStartedAtMs: matched.sessionStartedAtMs ?? null,
            cycleStartedAtMs: matched.cycleStartedAtMs ?? null,
            nextRestartAtMs: matched.nextRestartAtMs ?? null,
            remainingRestartSeconds: matched.remainingRestartSeconds ?? null,
            autoRestartEnabled: matched.autoRestartEnabled ?? true,
            autoRestartIntervalMs: matched.autoRestartIntervalMs ?? 36000000,
            autoRestartCount: matched.autoRestartCount ?? 0,
            autoRestartState: matched.autoRestartState ?? 'idle',
            lastRestartAtMs: matched.lastRestartAtMs ?? null,
            lastRestartError: matched.lastRestartError ?? null,
            ffmpegRunning: Boolean(matched.ffmpegRunning),
            ffmpegPid: matched.ffmpegPid ?? null,
            relayReachable: true,
          },
          error: null,
        });
        return;
      } catch {
        res.json({
          ok: false,
          relayActive: true,
          backendUnavailable: true,
          alive: null,
          status: 'unknown',
        });
        return;
      }
    }

    const session = activeStreams.get(verified.uid);
    const ffmpegEnabled = process.env.ENABLE_SERVER_FFMPEG === 'true';

    if (!session || session.manualStop || session.status === 'error' || session.status === 'stopped') {
      res.json({
        ok: true,
        relayActive: ffmpegEnabled,
        alive: ffmpegEnabled ? false : null,
        status: session?.status || 'stopped',
        lifecycleStatus: session?.lifecycleStatus || 'STOP MANUAL',
        error: session?.lastError || 'Proses streaming berhenti atau terputus.',
      });
      return;
    }

    if (ffmpegEnabled && (!session.proc || session.proc.exitCode !== null)) {
      res.json({
        ok: true,
        relayActive: true,
        alive: false,
        status: session.status,
        lifecycleStatus: session.lifecycleStatus,
        error: session.lastError || 'Proses streaming FFmpeg berhenti atau terputus.',
      });
      return;
    }

    const monitoring = buildMonitoringFromSession(session);
    res.json({
      ok: true,
      relayActive: ffmpegEnabled,
      alive: true,
      status: session.status,
      lifecycleStatus: session.lifecycleStatus,
      monitoring,
      error: null,
    });
  });

  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  // Recover active encrypted local sessions on server boot (when not using external relay)
  if (!normalizeRelayBase(process.env.STREAM_RELAY_URL)) {
    const saved = loadEncryptedSessionsFromDisk();
    for (const item of Object.values(saved)) {
      if (!item || !item.streamKey || !item.ownerUid) continue;
      const nowMs = Date.now();
      const preset = getStreamQualityPreset(item.qualityMode);
      const intervalMs = serverRestartSettings.autoRestartIntervalMs;
      const cycleStart =
        item.cycleStartedAtMs && nowMs - item.cycleStartedAtMs < intervalMs
          ? item.cycleStartedAtMs
          : nowMs;
      const driveApiKey = process.env.GOOGLE_DRIVE_API_KEY?.trim();
      const inputUrl = buildDriveFfmpegUrl(item.fileId, driveApiKey);
      const rtmpTarget = `rtmp://a.rtmp.youtube.com/live2/${encodeURIComponent(item.streamKey)}`;
      const session: ActiveStreamSession = {
        id: item.id,
        ownerUid: item.ownerUid,
        driveUrl: item.driveUrl,
        fileId: item.fileId,
        streamKey: item.streamKey,
        qualityMode: preset.mode,
        proc: null,
        status: process.env.ENABLE_SERVER_FFMPEG === 'true' ? 'starting' : 'live',
        lifecycleStatus: process.env.ENABLE_SERVER_FFMPEG === 'true' ? 'MEMULIHKAN SESI' : 'LIVE AKTIF',
        lastError: '',
        startedAt: new Date(item.sessionStartedAtMs || nowMs).toISOString(),
        sessionStartedAtMs: item.sessionStartedAtMs || nowMs,
        cycleStartedAtMs: cycleStart,
        nextRestartAtMs: cycleStart + intervalMs,
        autoRestartIntervalMs: intervalMs,
        autoRestartCount: item.autoRestartCount || 0,
        autoRestartState: 'idle',
        lastRestartAtMs: item.lastRestartAtMs || null,
        lastRestartError: item.lastRestartError || null,
        restartSuccessBannerUntilMs: null,
        manualStop: false,
        switchingProcess: false,
        restartingSession: false,
        awaitingRestartConfirm: false,
        autoRestartTimer: null,
        reconnectTimer: null,
        reconnectAttempts: 0,
        rtmpTarget,
        inputUrl,
        probe: null,
        preset,
        secretsToMask: [item.streamKey, driveApiKey ?? '', process.env.STREAM_RELAY_SECRET?.trim() ?? ''],
      };
      activeStreams.set(session.ownerUid, session);
      if (process.env.ENABLE_SERVER_FFMPEG === 'true') {
        void (async () => {
          session.probe = await probeMediaStream(inputUrl);
          if (!session.manualStop) {
            spawnLocalFfmpegForSession(session);
            const ok = await waitForFfmpegStartup(session);
            if (ok && !session.manualStop) {
              session.status = 'live';
              session.lifecycleStatus = 'LIVE AKTIF';
            }
          }
        })();
      }
      attachLocalAutoRestartTimer(session);
    }
  }

  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`AMAN LIVE YOUTUBE server running on http://0.0.0.0:${port}`);
  });
}

startServer();
