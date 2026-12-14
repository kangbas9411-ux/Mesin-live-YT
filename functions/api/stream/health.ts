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

export async function onRequestGet(context: PagesContext): Promise<Response> {
  const url = new URL(context.request.url);
  const relayRaw = context.env.STREAM_RELAY_URL?.trim();
  const relayStreamId = sanitizeRelayStreamId(url.searchParams.get('relayStreamId'));

  if (!relayRaw || !relayStreamId) {
    return Response.json({ ok: true, relayActive: false, alive: null, status: 'preview' });
  }

  try {
    const parsed = new URL(relayRaw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return Response.json({ ok: true, relayActive: false, alive: null, status: 'preview' });
    }
    const relayBase = parsed.origin + parsed.pathname.replace(/\/+$/, '');
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'AmanLiveYoutube-Worker/1.0',
    };
    const secret = context.env.STREAM_RELAY_SECRET?.trim();
    if (secret) {
      headers['x-api-key'] = secret;
      headers['x-relay-secret'] = secret;
      headers['Authorization'] = `Bearer ${secret}`;
    }

    const verifyRes = await fetch(`${relayBase}/api/streams`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(6000),
    });
    if (!verifyRes.ok) {
      return Response.json({ ok: true, relayActive: true, alive: null, status: 'unknown' });
    }

    const verifyJson = (await verifyRes.json()) as {
      streams?: Array<{ id?: string; status?: string; error?: string; lastError?: string }>;
    };
    const matched = verifyJson.streams?.find((s) => s.id === relayStreamId);
    if (!matched || matched.status === 'error' || matched.status === 'stopped') {
      return Response.json({
        ok: true,
        relayActive: true,
        alive: false,
        status: matched?.status || 'stopped',
        error:
          matched?.error ||
          matched?.lastError ||
          'Proses FFmpeg terputus atau berhenti di server relay.',
      });
    }

    return Response.json({
      ok: true,
      relayActive: true,
      alive: true,
      status: matched.status || 'running',
      error: null,
    });
  } catch {
    return Response.json({ ok: true, relayActive: true, alive: null, status: 'unknown' });
  }
}
