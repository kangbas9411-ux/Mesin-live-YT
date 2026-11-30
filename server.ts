import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  buildDriveUrls,
  extractDriveFileId,
  inspectGoogleDriveFile,
  inspectYoutubeLive,
} from './shared/mediaHandlers.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const port = Number(process.env.PORT || 3000);

  app.use(express.json({ limit: '64kb' }));

  app.get('/api/status', (_req, res) => {
    res.json({
      youtubeApiConfigured: Boolean(process.env.YOUTUBE_API_KEY?.trim()),
      driveApiConfigured: Boolean(process.env.GOOGLE_DRIVE_API_KEY?.trim()),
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
    const driveUrl = typeof req.body?.driveUrl === 'string' ? req.body.driveUrl.trim() : '';
    const streamKey =
      typeof req.body?.streamKey === 'string' ? req.body.streamKey.trim() : '';

    const fileId = extractDriveFileId(driveUrl);
    if (!fileId) {
      res.status(400).json({ error: 'URL Video Google Drive tidak valid.' });
      return;
    }

    if (!streamKey || streamKey.length < 4 || streamKey.length > 200) {
      res.status(400).json({ error: 'Masukkan YouTube Stream Key yang valid.' });
      return;
    }

    const { previewUrl } = buildDriveUrls(fileId);

    res.json({
      ok: true,
      fileId,
      previewUrl,
      startedAt: new Date().toISOString(),
      message: 'Siaran aktif.',
    });
  });

  app.post('/api/stream/stop', (_req, res) => {
    res.json({
      ok: true,
      stoppedAt: new Date().toISOString(),
      message: 'Siaran dihentikan.',
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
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

  app.listen(port, '0.0.0.0', () => {
    console.log(`AMAN LIVE YOUTUBE server running on http://0.0.0.0:${port}`);
  });
}

startServer();
