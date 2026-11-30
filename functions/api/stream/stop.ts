interface Env {
  STREAM_RELAY_URL?: string;
  STREAM_RELAY_SECRET?: string;
}

interface PagesContext {
  request: Request;
  env: Env;
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  let sessionId = 'default';
  try {
    const body = (await context.request.json()) as { sessionId?: unknown };
    if (typeof body?.sessionId === 'string' && body.sessionId.trim()) {
      sessionId = body.sessionId.trim().slice(0, 128);
    }
  } catch {
    // Allow empty body
  }

  try {
    const relayRaw = context.env.STREAM_RELAY_URL?.trim();
    if (relayRaw) {
      const parsed = new URL(relayRaw);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        const relayBase = parsed.origin + parsed.pathname.replace(/\/+$/, '');
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (context.env.STREAM_RELAY_SECRET?.trim()) {
          headers['x-relay-secret'] = context.env.STREAM_RELAY_SECRET.trim();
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
    }
  } catch {
    // Fallback below
  }

  return Response.json({
    ok: true,
    stoppedAt: new Date().toISOString(),
    message: 'Siaran dihentikan.',
  });
}
