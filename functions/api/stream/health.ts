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
      system?: {
        cpuPercent?: number;
        ramUsedMb?: number;
        ramTotalMb?: number;
        ramUsedPercent?: number;
        uploadMbps?: number | null;
      };
      streams?: Array<{
        id?: string;
        status?: string;
        youtubeConnection?: string;
        activeTier?: string | null;
        resolution?: string;
        fps?: number;
        videoBitrateKbps?: number;
        reconnectAttempts?: number;
        error?: string;
        lastLog?: string;
        lastError?: string;
        metrics?: {
          frame?: number | null;
          fps?: number | null;
          bitrateKbps?: number | null;
          bufsizeKbps?: number | null;
          speed?: number | null;
          speedOk?: boolean | null;
          dropFrames?: number | null;
          videoMode?: string | null;
        };
        system?: {
          cpuPercent?: number;
          ramUsedMb?: number;
          ramTotalMb?: number;
          ramUsedPercent?: number;
          uploadMbps?: number | null;
        } | null;
      }>;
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
          matched?.lastLog ||
          'Proses FFmpeg terputus atau berhenti di server relay.',
      });
    }

    if (matched.status === 'preparing' || matched.status === 'connecting') {
      return Response.json({
        ok: true,
        relayActive: true,
        alive: true,
        status: matched.status,
        detail:
          matched.lastLog ||
          matched.youtubeConnection ||
          (matched.status === 'connecting'
            ? 'Menghubungkan aliran video ke YouTube Live...'
            : 'Mengunduh & memeriksa file video Google Drive di server Windows 10...'),
        error: null,
      });
    }

    const m = matched.metrics;
    const sys = matched.system || verifyJson.system || null;
    const ytState = matched.youtubeConnection || 'Terhubung';
    const resLabel = matched.activeTier || matched.resolution || 'Adaptif';
    const fpsVal = typeof m?.fps === 'number' && m.fps > 0 ? m.fps : matched.fps || null;
    const bitrateVal =
      typeof m?.bitrateKbps === 'number' && m.bitrateKbps > 0
        ? Math.round(m.bitrateKbps)
        : matched.videoBitrateKbps || null;
    const bufLabel =
      typeof m?.bufsizeKbps === 'number' && m.bufsizeKbps > 0 ? ` (buf ${m.bufsizeKbps}k)` : '';
    const speedVal = typeof m?.speed === 'number' ? m.speed : null;
    const uploadVal = typeof sys?.uploadMbps === 'number' ? `${sys.uploadMbps} Mbps` : 'N/A';
    const cpuVal = typeof sys?.cpuPercent === 'number' ? `${sys.cpuPercent}%` : 'N/A';
    const ramVal =
      typeof sys?.ramUsedMb === 'number' && typeof sys?.ramTotalMb === 'number'
        ? `${sys.ramUsedMb}/${sys.ramTotalMb} MB (${sys.ramUsedPercent ?? 0}%)`
        : 'N/A';
    const reconnects = matched.reconnectAttempts ?? 0;
    const drops = typeof m?.dropFrames === 'number' ? m.dropFrames : 0;

    const parts = [
      `YouTube: ${ytState}`,
      `Status: ${(matched.status || 'live').toUpperCase()}`,
      `Profil: ${resLabel}`,
      fpsVal ? `${fpsVal} fps` : null,
      bitrateVal ? `Bitrate: ${bitrateVal} kbps${bufLabel}` : null,
      speedVal !== null ? `Speed FFmpeg: ${speedVal.toFixed(2)}x` : null,
      `Upload: ${uploadVal}`,
      `CPU: ${cpuVal}`,
      `RAM: ${ramVal}`,
      `Reconnect: ${reconnects}`,
      `Frame Drop: ${drops}`,
    ].filter(Boolean);

    const detail =
      speedVal !== null && speedVal < 0.92
        ? `Peringatan encoding lambat (${speedVal.toFixed(2)}x) — adaptasi otomatis aktif · ${parts.join(' · ')}`
        : parts.join(' · ');

    return Response.json({
      ok: true,
      relayActive: true,
      alive: true,
      status: matched.status || 'live',
      detail,
      metrics: m ?? null,
      error: null,
    });
  } catch {
    return Response.json({ ok: true, relayActive: true, alive: null, status: 'unknown' });
  }
}
