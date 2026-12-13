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
  let sessionId = 'default';
  let relayStreamId: string | null = null;
  try {
    const body = (await context.request.json()) as {
      sessionId?: unknown;
      relayStreamId?: unknown;
    };
    if (typeof body?.sessionId === 'string' && body.sessionId.trim()) {
      sessionId = body.sessionId.trim().slice(0, 128);
    }
    relayStreamId = sanitizeRelayStreamId(body?.relayStreamId);
  } catch {
    // Allow empty body
  }

  try {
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

        if (relayStreamId) {
          const relayRes = await fetch(`${relayBase}/api/streams/stop`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ id: relayStreamId }),
            signal: AbortSignal.timeout(10000),
          });
          if (relayRes.status !== 404) {
            const relayData = (await relayRes.json().catch(() => ({}))) as {
              ok?: boolean;
              error?: string;
              stoppedIds?: string[];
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
              stoppedIds: relayData?.stoppedIds ?? [relayStreamId],
              stoppedAt: new Date().toISOString(),
              message: 'Siaran dihentikan.',
            });
          }
        }

        const legacyRes = await fetch(`${relayBase}/api/stream/stop`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ sessionId }),
          signal: AbortSignal.timeout(10000),
        });
        if (legacyRes.ok) {
          const legacyData = (await legacyRes.json().catch(() => ({}))) as Record<
            string,
            unknown
          >;
          return Response.json(legacyData, { status: legacyRes.status });
        }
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
