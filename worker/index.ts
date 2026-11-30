import {
  buildDriveUrls,
  extractDriveFileId,
  inspectGoogleDriveFile,
  inspectYoutubeLive,
  isValidStreamKey,
} from '../shared/mediaHandlers';

interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  ASSETS: AssetsBinding;
  YOUTUBE_API_KEY?: string;
  GOOGLE_DRIVE_API_KEY?: string;
  STREAM_RELAY_URL?: string;
  STREAM_RELAY_SECRET?: string;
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/api/status' && request.method === 'GET') {
      return Response.json({
        youtubeApiConfigured: Boolean(env.YOUTUBE_API_KEY?.trim()),
        driveApiConfigured: Boolean(env.GOOGLE_DRIVE_API_KEY?.trim()),
        streamRelayConfigured: Boolean(normalizeRelayBase(env.STREAM_RELAY_URL)),
      });
    }

    if (path === '/api/drive/inspect' && request.method === 'POST') {
      try {
        const body = (await request.json()) as { url?: unknown };
        const rawUrl = typeof body?.url === 'string' ? body.url.trim() : '';
        if (!rawUrl || rawUrl.length > 1000) {
          return Response.json(
            { error: 'Masukkan tautan Google Drive yang valid.' },
            { status: 400 }
          );
        }

        const result = await inspectGoogleDriveFile(rawUrl, env.GOOGLE_DRIVE_API_KEY);
        return Response.json(result);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Gagal mengambil data file Google Drive.';
        return Response.json({ error: message }, { status: 400 });
      }
    }

    if (path === '/api/youtube/live' && request.method === 'POST') {
      try {
        const body = (await request.json()) as { urlOrId?: unknown };
        const rawInput = typeof body?.urlOrId === 'string' ? body.urlOrId.trim() : '';
        if (!rawInput || rawInput.length > 1000) {
          return Response.json(
            { error: 'Masukkan tautan atau ID YouTube yang valid.' },
            { status: 400 }
          );
        }

        const result = await inspectYoutubeLive(rawInput, env.YOUTUBE_API_KEY);
        return Response.json(result);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Gagal mengambil data siaran YouTube.';
        return Response.json({ error: message }, { status: 400 });
      }
    }

    if (path === '/api/stream/start' && request.method === 'POST') {
      try {
        const body = (await request.json()) as {
          driveUrl?: unknown;
          streamKey?: unknown;
          sessionId?: unknown;
        };
        const driveUrl = typeof body?.driveUrl === 'string' ? body.driveUrl.trim() : '';
        const streamKey = typeof body?.streamKey === 'string' ? body.streamKey.trim() : '';
        const sessionId =
          typeof body?.sessionId === 'string' ? body.sessionId.trim().slice(0, 128) : 'default';

        const fileId = extractDriveFileId(driveUrl);
        if (!fileId) {
          return Response.json(
            { error: 'URL Video Google Drive tidak valid.' },
            { status: 400 }
          );
        }

        if (!isValidStreamKey(streamKey)) {
          return Response.json(
            { error: 'Masukkan YouTube Stream Key yang valid (tanpa spasi).' },
            { status: 400 }
          );
        }

        const relayBase = normalizeRelayBase(env.STREAM_RELAY_URL);
        if (relayBase) {
          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          if (env.STREAM_RELAY_SECRET?.trim()) {
            headers['x-relay-secret'] = env.STREAM_RELAY_SECRET.trim();
          }
          const relayRes = await fetch(`${relayBase}/api/stream/start`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ driveUrl, streamKey, sessionId }),
            signal: AbortSignal.timeout(10000),
          });
          const relayData = await relayRes.json();
          return Response.json(relayData, { status: relayRes.status });
        }

        const { previewUrl } = buildDriveUrls(fileId);
        return Response.json({
          ok: true,
          relayActive: false,
          fileId,
          previewUrl,
          startedAt: new Date().toISOString(),
          message:
            'Pratinjau & timer siaran aktif (mode Worker tanpa VPS relay).',
        });
      } catch {
        return Response.json(
          { error: 'Gagal memulai sesi siaran.' },
          { status: 400 }
        );
      }
    }

    if (path === '/api/stream/stop' && request.method === 'POST') {
      try {
        let sessionId = 'default';
        try {
          const body = (await request.json()) as { sessionId?: unknown };
          if (typeof body?.sessionId === 'string' && body.sessionId.trim()) {
            sessionId = body.sessionId.trim().slice(0, 128);
          }
        } catch {
          // Allow empty POST body
        }

        const relayBase = normalizeRelayBase(env.STREAM_RELAY_URL);
        if (relayBase) {
          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          if (env.STREAM_RELAY_SECRET?.trim()) {
            headers['x-relay-secret'] = env.STREAM_RELAY_SECRET.trim();
          }
          const relayRes = await fetch(`${relayBase}/api/stream/stop`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ sessionId }),
            signal: AbortSignal.timeout(8000),
          });
          const relayData = await relayRes.json();
          return Response.json(relayData, { status: relayRes.status });
        }
      } catch {
        // Fallback response below
      }

      return Response.json({
        ok: true,
        stoppedAt: new Date().toISOString(),
        message: 'Siaran dihentikan.',
      });
    }

    if (path.startsWith('/api/')) {
      return Response.json({ error: 'Endpoint API tidak ditemukan.' }, { status: 404 });
    }

    return env.ASSETS.fetch(request);
  },
};
