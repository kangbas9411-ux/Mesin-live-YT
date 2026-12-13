interface Env {
  YOUTUBE_API_KEY?: string;
  GOOGLE_DRIVE_API_KEY?: string;
  STREAM_RELAY_URL?: string;
  STREAM_RELAY_SECRET?: string;
}

interface PagesContext {
  env: Env;
}

export async function onRequestGet(context: PagesContext): Promise<Response> {
  const relayRaw = context.env.STREAM_RELAY_URL?.trim();
  const relaySecret = context.env.STREAM_RELAY_SECRET?.trim();
  let relayBase: string | null = null;
  if (relayRaw) {
    try {
      const parsed = new URL(relayRaw);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        relayBase = parsed.origin + parsed.pathname.replace(/\/+$/, '');
      }
    } catch {
      relayBase = null;
    }
  }

  let relayReachable: boolean | null = null;
  let relayFfmpegAvailable: boolean | null = null;
  let relayAuthRequired: boolean | null = null;
  let relayAuthValid: boolean | null = null;
  let relayStatusCode: number | null = null;
  let relayError: string | null = null;

  if (relayBase) {
    try {
      const healthRes = await fetch(`${relayBase}/api/health`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'AmanLiveYoutube-Worker/1.0',
          'Cache-Control': 'no-cache',
        },
        signal: AbortSignal.timeout(9000),
      });
      relayStatusCode = healthRes.status;

      if (healthRes.ok) {
        const rawText = await healthRes.text();
        try {
          const healthData = JSON.parse(rawText) as {
            ok?: boolean;
            ffmpeg?: { available?: boolean };
            authRequired?: boolean;
          };
          relayReachable = Boolean(healthData?.ok ?? true);
          relayFfmpegAvailable =
            typeof healthData?.ffmpeg?.available === 'boolean'
              ? healthData.ffmpeg.available
              : null;
          relayAuthRequired =
            typeof healthData?.authRequired === 'boolean' ? healthData.authRequired : null;

          if (relayReachable) {
            try {
              const authHeaders: Record<string, string> = {
                Accept: 'application/json',
                'User-Agent': 'AmanLiveYoutube-Worker/1.0',
              };
              if (relaySecret) {
                authHeaders['x-api-key'] = relaySecret;
                authHeaders['x-relay-secret'] = relaySecret;
                authHeaders['Authorization'] = `Bearer ${relaySecret}`;
              }
              const authCheckRes = await fetch(`${relayBase}/api/streams`, {
                method: 'GET',
                headers: authHeaders,
                signal: AbortSignal.timeout(6000),
              });
              relayAuthValid = authCheckRes.ok;
            } catch {
              relayAuthValid = null;
            }
          }
        } catch {
          relayReachable = false;
          relayError = 'Respons /api/health bukan JSON valid (kemungkinan terblokir halaman challenge/Access).';
        }
      } else {
        relayReachable = false;
        relayError = `HTTP ${healthRes.status} ${healthRes.statusText || ''}`.trim();
      }
    } catch (err) {
      relayReachable = false;
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        relayError = 'Timeout menghubungi server relay (>9 detik).';
      } else if (err instanceof Error) {
        relayError = `${err.name || 'Error'}: ${err.message.slice(0, 120)}`;
      } else {
        relayError = 'Koneksi ke server relay gagal.';
      }
    }
  }

  return Response.json({
    youtubeApiConfigured: Boolean(context.env.YOUTUBE_API_KEY?.trim()),
    driveApiConfigured: Boolean(context.env.GOOGLE_DRIVE_API_KEY?.trim()),
    streamRelayConfigured: Boolean(relayBase),
    relaySecretConfigured: Boolean(relaySecret),
    relayReachable,
    relayFfmpegAvailable,
    relayAuthRequired,
    relayAuthValid,
    relayStatusCode,
    relayError,
  });
}
