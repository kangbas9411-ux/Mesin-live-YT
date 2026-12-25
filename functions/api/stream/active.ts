import { extractBearerToken, verifyFirebaseIdToken } from '../../../shared/firebaseAuthVerify';

interface Env {
  STREAM_RELAY_URL?: string;
  STREAM_RELAY_SECRET?: string;
}

interface PagesContext {
  request: Request;
  env: Env;
}

export async function onRequestGet(context: PagesContext): Promise<Response> {
  const token = extractBearerToken(context.request.headers.get('Authorization'));
  const verified = await verifyFirebaseIdToken(token);
  if (!verified) {
    return Response.json(
      { ok: false, error: 'Autentikasi Firebase diperlukan untuk memulihkan sesi.' },
      { status: 401 }
    );
  }

  const relayRaw = context.env.STREAM_RELAY_URL?.trim();
  if (!relayRaw) {
    return Response.json({
      ok: true,
      active: false,
      relayActive: false,
      backendUnavailable: false,
      session: null,
    });
  }

  try {
    const parsed = new URL(relayRaw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return Response.json(
        { ok: false, backendUnavailable: true, error: 'Konfigurasi relay tidak valid.' },
        { status: 503 }
      );
    }
    const relayBase = parsed.origin + parsed.pathname.replace(/\/+$/, '');
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'AmanLiveYoutube-Worker/1.0',
      'Cache-Control': 'no-cache',
    };
    const secret = context.env.STREAM_RELAY_SECRET?.trim();
    if (secret) {
      headers['x-api-key'] = secret;
      headers['x-relay-secret'] = secret;
      headers['Authorization'] = `Bearer ${secret}`;
    }

    const relayRes = await fetch(
      `${relayBase}/api/streams/active?ownerUid=${encodeURIComponent(verified.uid)}`,
      {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(8000),
      }
    );

    if (!relayRes.ok) {
      return Response.json(
        {
          ok: false,
          backendUnavailable: true,
          error: `Server relay belum merespons (HTTP ${relayRes.status}). Data sesi aktif tidak dihapus.`,
        },
        { status: 503 }
      );
    }

    const data = (await relayRes.json()) as {
      ok?: boolean;
      found?: boolean;
      settings?: Record<string, unknown>;
      session?: Record<string, unknown> | null;
    };

    if (!data.found || !data.session) {
      return Response.json({
        ok: true,
        active: false,
        relayActive: true,
        backendUnavailable: false,
        settings: data.settings ?? null,
        session: null,
      });
    }

    return Response.json({
      ok: true,
      active: true,
      relayActive: true,
      backendUnavailable: false,
      settings: data.settings ?? null,
      session: data.session,
    });
  } catch {
    return Response.json(
      {
        ok: false,
        backendUnavailable: true,
        error: 'Server relay sedang tidak terjangkau. Data sesi aktif tidak dihapus.',
      },
      { status: 503 }
    );
  }
}
