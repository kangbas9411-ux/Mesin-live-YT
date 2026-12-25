import { extractBearerToken, verifyFirebaseIdToken } from '../../../shared/firebaseAuthVerify';

interface Env {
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
  const token = extractBearerToken(context.request.headers.get('Authorization'));
  const verified = await verifyFirebaseIdToken(token);
  if (!verified) {
    return Response.json(
      { error: 'Sesi login Firebase tidak valid untuk menghentikan siaran.' },
      { status: 401 }
    );
  }

  let relayStreamId: string | null = null;
  try {
    const body = (await context.request.json()) as {
      relayStreamId?: unknown;
    };
    relayStreamId = sanitizeRelayStreamId(body?.relayStreamId);
  } catch {
    // Allow empty body
  }

  const relayRaw = context.env.STREAM_RELAY_URL?.trim();
  if (!relayRaw) {
    return Response.json({
      ok: true,
      lifecycleStatus: 'STOP MANUAL',
      stoppedAt: new Date().toISOString(),
      message: 'Siaran dihentikan manual dan sesi dibersihkan.',
    });
  }

  try {
    const parsed = new URL(relayRaw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return Response.json({ error: 'Konfigurasi server relay tidak valid.' }, { status: 502 });
    }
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
      headers['Authorization'] = `Bearer ${secret}`;
    }

    const relayRes = await fetch(`${relayBase}/api/streams/stop`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: relayStreamId,
        ownerUid: verified.uid,
      }),
      signal: AbortSignal.timeout(10000),
    });

    const relayData = (await relayRes.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      stoppedIds?: string[];
      lifecycleStatus?: string;
    };

    if (!relayRes.ok) {
      return Response.json(
        {
          error:
            relayData?.error ||
            `Server relay gagal menghentikan siaran (HTTP ${relayRes.status}).`,
        },
        { status: relayRes.status }
      );
    }

    return Response.json({
      ok: true,
      stoppedIds: relayData?.stoppedIds ?? (relayStreamId ? [relayStreamId] : []),
      lifecycleStatus: relayData?.lifecycleStatus || 'STOP MANUAL',
      stoppedAt: new Date().toISOString(),
      message: 'Siaran dihentikan manual. Jadwal auto-restart dan Stream Key telah dihapus.',
    });
  } catch {
    return Response.json(
      {
        error:
          'Server relay tidak merespons perintah STOP. Sesi tidak dihapus sebelum relay mengonfirmasi berhenti.',
      },
      { status: 503 }
    );
  }
}
