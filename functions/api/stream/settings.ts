import { extractBearerToken, verifyFirebaseIdToken } from '../../../shared/firebaseAuthVerify';

interface Env {
  STREAM_RELAY_URL?: string;
  STREAM_RELAY_SECRET?: string;
}

interface PagesContext {
  request: Request;
  env: Env;
}

function buildRelayHeaders(secret?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': 'AmanLiveYoutube-Worker/1.0',
  };
  const trimmed = secret?.trim();
  if (trimmed) {
    headers['x-api-key'] = trimmed;
    headers['x-relay-secret'] = trimmed;
    headers['Authorization'] = `Bearer ${trimmed}`;
  }
  return headers;
}

export async function onRequestGet(context: PagesContext): Promise<Response> {
  const token = extractBearerToken(context.request.headers.get('Authorization'));
  const verified = await verifyFirebaseIdToken(token);
  if (!verified) {
    return Response.json({ ok: false, error: 'Autentikasi diperlukan.' }, { status: 401 });
  }

  const relayRaw = context.env.STREAM_RELAY_URL?.trim();
  if (!relayRaw) {
    return Response.json({
      ok: true,
      settings: {
        autoRestartEnabled: true,
        autoRestartIntervalMs: 36000000,
        autoRestartIntervalHours: 10,
        autoRestartIntervalSeconds: 36000,
      },
    });
  }

  try {
    const parsed = new URL(relayRaw);
    const relayBase = parsed.origin + parsed.pathname.replace(/\/+$/, '');
    const relayRes = await fetch(`${relayBase}/api/streams/settings`, {
      method: 'GET',
      headers: buildRelayHeaders(context.env.STREAM_RELAY_SECRET),
      signal: AbortSignal.timeout(7000),
    });
    const data = await relayRes.json().catch(() => ({}));
    return Response.json(data, { status: relayRes.status });
  } catch {
    return Response.json({ ok: false, error: 'Gagal menghubungi server relay.' }, { status: 503 });
  }
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  const token = extractBearerToken(context.request.headers.get('Authorization'));
  const verified = await verifyFirebaseIdToken(token);
  if (!verified || !verified.isAdmin) {
    return Response.json(
      { ok: false, error: 'Hanya admin terverifikasi yang dapat mengubah batas auto-restart server.' },
      { status: verified ? 403 : 401 }
    );
  }

  const relayRaw = context.env.STREAM_RELAY_URL?.trim();
  if (!relayRaw) {
    return Response.json({ ok: false, error: 'Server relay belum dikonfigurasi.' }, { status: 400 });
  }

  try {
    const body = await context.request.json();
    const parsed = new URL(relayRaw);
    const relayBase = parsed.origin + parsed.pathname.replace(/\/+$/, '');
    const relayRes = await fetch(`${relayBase}/api/streams/settings`, {
      method: 'POST',
      headers: buildRelayHeaders(context.env.STREAM_RELAY_SECRET),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const data = await relayRes.json().catch(() => ({}));
    return Response.json(data, { status: relayRes.status });
  } catch {
    return Response.json({ ok: false, error: 'Gagal menyimpan pengaturan auto-restart ke relay.' }, { status: 503 });
  }
}
