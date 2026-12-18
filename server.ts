import 'dotenv/config';
import { execFile, spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import {
  buildDriveFfmpegUrl,
  buildDriveUrls,
  extractDriveFileId,
  getStreamQualityPreset,
  inspectGoogleDriveFile,
  inspectYoutubeLive,
  isValidStreamKey,
  type StreamQualityPreset,
} from './shared/mediaHandlers.ts';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface ActiveStreamSession {
  proc: ChildProcess;
  status: 'starting' | 'live' | 'error' | 'stopped';
  lastError: string;
  startedAt: string;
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

function stopSessionStream(sessionId: string): boolean {
  const existing = activeStreams.get(sessionId);
  if (!existing) return false;

  existing.status = 'stopped';
  activeStreams.delete(sessionId);

  const { proc } = existing;
  try {
    if (proc.stdin && proc.stdin.writable) {
      proc.stdin.write('q\n');
      proc.stdin.end();
    }
  } catch {
    // Ignore stdin close errors
  }

  try {
    if (proc.exitCode === null) {
      proc.kill('SIGTERM');
    }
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
  }, 2000);
  killTimer.unref();

  return true;
}

function extractRelayToken(req: express.Request): string | undefined {
  const relayHeader = req.header('x-relay-secret')?.trim();
  if (relayHeader) return relayHeader;
  const apiKeyHeader = req.header('x-api-key')?.trim();
  if (apiKeyHeader) return apiKeyHeader;
  const authHeader = req.header('authorization')?.trim();
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, '').trim();
  }
  return undefined;
}

function isAuthorizedRelayRequest(providedToken: string | undefined): boolean {
  const expected = process.env.STREAM_RELAY_SECRET?.trim();
  if (!expected) return true;
  if (!providedToken) return false;
  const a = Buffer.from(providedToken, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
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
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(session.status !== 'error' && session.proc.exitCode === null);
    }, waitMs);

    const onEarlyFinish = () => {
      clearTimeout(timer);
      resolve(false);
    };

    session.proc.once('exit', onEarlyFinish);
    session.proc.once('error', onEarlyFinish);
  });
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

  app.post('/api/stream/start', async (req, res) => {
    if (!isAuthorizedRelayRequest(extractRelayToken(req))) {
      res.status(401).json({ error: 'Akses relay tidak sah.' });
      return;
    }

    const driveUrl = typeof req.body?.driveUrl === 'string' ? req.body.driveUrl.trim() : '';
    const streamKey =
      typeof req.body?.streamKey === 'string' ? req.body.streamKey.trim() : '';
    const qualityPreset = getStreamQualityPreset(req.body?.qualityMode);
    const sessionId =
      typeof req.body?.sessionId === 'string' && req.body.sessionId.trim()
        ? req.body.sessionId.trim().slice(0, 128)
        : 'default';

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

    if (process.env.ENABLE_SERVER_FFMPEG === 'true') {
      stopSessionStream(sessionId);

      const driveApiKey = process.env.GOOGLE_DRIVE_API_KEY?.trim();
      const inputUrl = buildDriveFfmpegUrl(fileId, driveApiKey);
      const rtmpTarget = `rtmp://a.rtmp.youtube.com/live2/${encodeURIComponent(streamKey)}`;
      const secretsToRedact = [streamKey, driveApiKey ?? '', process.env.STREAM_RELAY_SECRET?.trim() ?? ''];

      const probe = await probeMediaStream(inputUrl);
      const { args, videoMode, audioMode } = buildYoutubeFfmpegArgs(
        inputUrl,
        rtmpTarget,
        probe,
        qualityPreset
      );

      try {
        const proc = spawn('ffmpeg', args, {
          shell: false,
          stdio: ['pipe', 'ignore', 'pipe'],
        });

        const session: ActiveStreamSession = {
          proc,
          status: 'starting',
          lastError: '',
          startedAt: new Date().toISOString(),
        };
        activeStreams.set(sessionId, session);

        proc.stderr?.on('data', (chunk: Buffer) => {
          const safeChunk = sanitizeFfmpegError(chunk.toString('utf8'), secretsToRedact);
          if (safeChunk) {
            const combined = session.lastError ? `${session.lastError} | ${safeChunk}` : safeChunk;
            session.lastError = combined.slice(-400);
          }
        });

        proc.on('exit', (code) => {
          if (session.status !== 'stopped' && code !== 0 && code !== null) {
            session.status = 'error';
          }
          if (activeStreams.get(sessionId) === session) {
            activeStreams.delete(sessionId);
          }
        });

        proc.on('error', (err) => {
          session.status = 'error';
          session.lastError = sanitizeFfmpegError(err.message, secretsToRedact);
          if (activeStreams.get(sessionId) === session) {
            activeStreams.delete(sessionId);
          }
        });

        const healthyStart = await waitForFfmpegStartup(session);
        if (!healthyStart) {
          stopSessionStream(sessionId);
          res.status(502).json({
            error: session.lastError
              ? `FFmpeg berhenti saat memulai siaran: ${session.lastError}`
              : 'FFmpeg gagal terhubung ke YouTube atau video Google Drive tidak bisa diakses.',
          });
          return;
        }

        session.status = 'live';

        res.json({
          ok: true,
          relayActive: true,
          fileId,
          previewUrl,
          qualityMode: qualityPreset.mode,
          videoMode,
          audioMode,
          startedAt: session.startedAt,
          message: `Siaran langsung (${qualityPreset.label}) dikirim ke server YouTube.`,
        });
        return;
      } catch {
        stopSessionStream(sessionId);
        res.status(500).json({ error: 'FFmpeg gagal dijalankan di server.' });
        return;
      }
    }

    res.json({
      ok: true,
      relayActive: false,
      fileId,
      previewUrl,
      qualityMode: qualityPreset.mode,
      startedAt: new Date().toISOString(),
      message: 'Siaran aktif.',
    });
  });

  app.post('/api/stream/stop', (req, res) => {
    if (!isAuthorizedRelayRequest(extractRelayToken(req))) {
      res.status(401).json({ error: 'Akses relay tidak sah.' });
      return;
    }

    const sessionId =
      typeof req.body?.sessionId === 'string' && req.body.sessionId.trim()
        ? req.body.sessionId.trim().slice(0, 128)
        : 'default';

    const stopped = stopSessionStream(sessionId);

    res.json({
      ok: true,
      stopped,
      stoppedAt: new Date().toISOString(),
      message: 'Siaran dihentikan.',
    });
  });

  app.get('/api/stream/health', (req, res) => {
    const ffmpegEnabled = process.env.ENABLE_SERVER_FFMPEG === 'true';
    if (!ffmpegEnabled) {
      res.json({ ok: true, relayActive: false, alive: null, status: 'preview' });
      return;
    }

    const rawSessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
    const sessionId = rawSessionId ? rawSessionId.slice(0, 128) : 'default';
    const session = activeStreams.get(sessionId);

    if (!session || session.proc.exitCode !== null || session.status === 'error' || session.status === 'stopped') {
      res.json({
        ok: true,
        relayActive: true,
        alive: false,
        status: session?.status || 'stopped',
        error: session?.lastError || 'Proses streaming FFmpeg berhenti atau terputus.',
      });
      return;
    }

    res.json({
      ok: true,
      relayActive: true,
      alive: true,
      status: session.status,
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

  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`AMAN LIVE YOUTUBE server running on http://0.0.0.0:${port}`);
  });
}

startServer();
