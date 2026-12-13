interface Env {
  YOUTUBE_API_KEY?: string;
  GOOGLE_DRIVE_API_KEY?: string;
  STREAM_RELAY_URL?: string;
}

interface PagesContext {
  env: Env;
}

export async function onRequestGet(context: PagesContext): Promise<Response> {
  const relayRaw = context.env.STREAM_RELAY_URL?.trim();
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

  if (relayBase) {
    try {
      const healthRes = await fetch(`${relayBase}/api/health`, {
        signal: AbortSignal.timeout(3500),
      });
      if (healthRes.ok) {
        const healthData = (await healthRes.json()) as {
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
      } else {
        relayReachable = false;
      }
    } catch {
      relayReachable = false;
    }
  }

  return Response.json({
    youtubeApiConfigured: Boolean(context.env.YOUTUBE_API_KEY?.trim()),
    driveApiConfigured: Boolean(context.env.GOOGLE_DRIVE_API_KEY?.trim()),
    streamRelayConfigured: Boolean(relayBase),
    relayReachable,
    relayFfmpegAvailable,
    relayAuthRequired,
  });
}
