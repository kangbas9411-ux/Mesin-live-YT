import {
  buildDriveUrls,
  extractDriveFileId,
  isValidStreamKey,
} from '../../../shared/mediaHandlers';

interface Env {
  STREAM_RELAY_URL?: string;
  STREAM_RELAY_SECRET?: string;
}

interface PagesContext {
  request: Request;
  env: Env;
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  try {
    const body = (await context.request.json()) as {
      driveUrl?: unknown;
      streamKey?: unknown;
      sessionId?: unknown;
    };
    const driveUrl = typeof body?.driveUrl === 'string' ? body.driveUrl.trim() : '';
    const streamKey = typeof body?.streamKey === 'string' ? body.streamKey.trim() : '';
    const sessionId =
      typeof body?.sessionId === 'string' && body.sessionId.trim()
        ? body.sessionId.trim().slice(0, 128)
        : 'default';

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

    const relayRaw = context.env.STREAM_RELAY_URL?.trim();
    if (relayRaw) {
      const parsed = new URL(relayRaw);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        const relayBase = parsed.origin + parsed.pathname.replace(/\/+$/, '');
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (context.env.STREAM_RELAY_SECRET?.trim()) {
          headers['x-relay-secret'] = context.env.STREAM_RELAY_SECRET.trim();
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
    }

    const { previewUrl } = buildDriveUrls(fileId);

    return Response.json({
      ok: true,
      relayActive: false,
      fileId,
      previewUrl,
      startedAt: new Date().toISOString(),
      message: 'Siaran aktif.',
    });
  } catch {
    return Response.json(
      { error: 'Gagal memulai sesi siaran.' },
      { status: 400 }
    );
  }
}
