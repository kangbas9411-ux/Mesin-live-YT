import {
  buildDriveFfmpegUrl,
  buildDriveUrls,
  extractDriveFileId,
  isValidStreamKey,
} from '../../../shared/mediaHandlers';

interface Env {
  GOOGLE_DRIVE_API_KEY?: string;
  STREAM_RELAY_URL?: string;
  STREAM_RELAY_SECRET?: string;
}

interface PagesContext {
  request: Request;
  env: Env;
}

function sanitizeRelayStreamId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(trimmed)) return null;
  return trimmed;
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

    const { previewUrl } = buildDriveUrls(fileId);
    const relayRaw = context.env.STREAM_RELAY_URL?.trim();
    if (relayRaw) {
      const parsed = new URL(relayRaw);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        const relayBase = parsed.origin + parsed.pathname.replace(/\/+$/, '');
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'AmanLiveYoutube-Worker/1.0',
        };
        const secret = context.env.STREAM_RELAY_SECRET?.trim();
        if (secret) {
          headers['x-api-key'] = secret;
          headers['x-relay-secret'] = secret;
        }

        const sourceUrl = buildDriveFfmpegUrl(fileId, context.env.GOOGLE_DRIVE_API_KEY);
        const relayRes = await fetch(`${relayBase}/api/streams/start`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            title: `AMAN LIVE YOUTUBE (${sessionId.slice(0, 12)})`,
            streamKey,
            sourceType: 'url',
            sourceUrl,
            loop: true,
          }),
          signal: AbortSignal.timeout(15000),
        });

        if (relayRes.status === 404) {
          const legacyRes = await fetch(`${relayBase}/api/stream/start`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ driveUrl, streamKey, sessionId }),
            signal: AbortSignal.timeout(15000),
          });
          const legacyData = (await legacyRes.json().catch(() => ({}))) as Record<
            string,
            unknown
          >;
          return Response.json(legacyData, { status: legacyRes.status });
        }

        const relayData = (await relayRes.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          stream?: { id?: string; startedAt?: string };
        };

        if (!relayRes.ok) {
          return Response.json(
            {
              error:
                relayData?.error ||
                `Server relay gagal memulai siaran (HTTP ${relayRes.status}).`,
            },
            { status: relayRes.status }
          );
        }

        return Response.json({
          ok: true,
          relayActive: true,
          relayStreamId: sanitizeRelayStreamId(relayData?.stream?.id),
          fileId,
          previewUrl,
          startedAt: relayData?.stream?.startedAt || new Date().toISOString(),
          message: 'Siaran langsung dikirim ke server YouTube.',
        });
      }
    }

    return Response.json({
      ok: true,
      relayActive: false,
      relayStreamId: null,
      fileId,
      previewUrl,
      startedAt: new Date().toISOString(),
      message: 'Siaran aktif.',
    });
  } catch {
    return Response.json(
      { error: 'Gagal memulai sesi siaran atau menghubungi server relay.' },
      { status: 502 }
    );
  }
}
