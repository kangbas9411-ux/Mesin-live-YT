import 'dotenv/config';
import { spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  buildDriveUrls,
  extractDriveFileId,
  inspectGoogleDriveFile,
  inspectYoutubeLive,
  isValidStreamKey,
} from './shared/mediaHandlers.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const activeStreams = new Map<string, ChildProcess>();

function stopSessionStream(sessionId: string): boolean {
  const existing = activeStreams.get(sessionId);
  if (!existing) return false;
  activeStreams.delete(sessionId);
  try {
    existing.kill('SIGTERM');
  } catch {
    // Ignore if already exited
  }
  return true;
}

function isAuthorizedRelayRequest(providedHeader: string | undefined): boolean {
  const expected = process.env.STREAM_RELAY_SECRET?.trim();
  if (!expected) return true;
  if (!providedHeader) return false;
  const a = Buffer.from(providedHeader, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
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

  app.post('/api/stream/start', (req, res) => {
    if (!isAuthorizedRelayRequest(req.header('x-relay-secret'))) {
      res.status(401).json({ error: 'Akses relay tidak sah.' });
      return;
    }

    const driveUrl = typeof req.body?.driveUrl === 'string' ? req.body.driveUrl.trim() : '';
    const streamKey =
      typeof req.body?.streamKey === 'string' ? req.body.streamKey.trim() : '';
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

    const { previewUrl, directDownloadUrl } = buildDriveUrls(fileId);

    if (process.env.ENABLE_SERVER_FFMPEG === 'true') {
      stopSessionStream(sessionId);

      const driveApiKey = process.env.GOOGLE_DRIVE_API_KEY?.trim();
      const inputUrl = driveApiKey
        ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            fileId
          )}?alt=media&key=${encodeURIComponent(driveApiKey)}`
        : directDownloadUrl;

      const rtmpTarget = `rtmp://a.rtmp.youtube.com/live2/${encodeURIComponent(streamKey)}`;

      try {
        const proc = spawn(
          'ffmpeg',
          [
            '-re',
            '-stream_loop',
            '-1',
            '-i',
            inputUrl,
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-maxrate',
            '3000k',
            '-bufsize',
            '6000k',
            '-pix_fmt',
            'yuv420p',
            '-g',
            '60',
            '-c:a',
            'aac',
            '-b:a',
            '128k',
            '-ar',
            '44100',
            '-f',
            'flv',
            rtmpTarget,
          ],
          { shell: false, stdio: 'ignore' }
        );

        activeStreams.set(sessionId, proc);
        proc.on('exit', () => {
          if (activeStreams.get(sessionId) === proc) {
            activeStreams.delete(sessionId);
          }
        });
        proc.on('error', () => {
          if (activeStreams.get(sessionId) === proc) {
            activeStreams.delete(sessionId);
          }
        });

        res.json({
          ok: true,
          relayActive: true,
          fileId,
          previewUrl,
          startedAt: new Date().toISOString(),
          message: 'Siaran langsung dikirim ke server YouTube.',
        });
        return;
      } catch {
        res.status(500).json({ error: 'FFmpeg gagal dijalankan di server.' });
        return;
      }
    }

    res.json({
      ok: true,
      relayActive: false,
      fileId,
      previewUrl,
      startedAt: new Date().toISOString(),
      message: 'Siaran aktif.',
    });
  });

  app.post('/api/stream/stop', (req, res) => {
    if (!isAuthorizedRelayRequest(req.header('x-relay-secret'))) {
      res.status(401).json({ error: 'Akses relay tidak sah.' });
      return;
    }

    const sessionId =
      typeof req.body?.sessionId === 'string' && req.body.sessionId.trim()
        ? req.body.sessionId.trim().slice(0, 128)
        : 'default';

    stopSessionStream(sessionId);

    res.json({
      ok: true,
      stoppedAt: new Date().toISOString(),
      message: 'Siaran dihentikan.',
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
