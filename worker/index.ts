import {
  buildDriveFfmpegUrl,
  buildDriveUrls,
  extractDriveFileId,
  getStreamQualityPreset,
  inspectGoogleDriveFile,
  inspectYoutubeLive,
  isValidStreamKey,
} from '../shared/mediaHandlers';

interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  ASSETS: AssetsBinding;
  YOUTUBE_API_KEY?: string;
  GOOGLE_DRIVE_API_KEY?: string;
  STREAM_RELAY_URL?: string;
  STREAM_RELAY_SECRET?: string;
}

function normalizeRelayBase(raw?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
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

function sanitizeRelayStreamId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(trimmed)) return null;
  return trimmed;
}

function formatSafeRelayError(err: unknown): string {
  if (!(err instanceof Error)) return 'Koneksi ke server relay gagal.';
  if (err.name === 'TimeoutError' || err.name === 'AbortError') {
    return 'Timeout menghubungi server relay (>9 detik).';
  }
  return `${err.name || 'Error'}: ${err.message.slice(0, 120)}`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/api/status' && request.method === 'GET') {
      const relayBase = normalizeRelayBase(env.STREAM_RELAY_URL);
      const relaySecretConfigured = Boolean(env.STREAM_RELAY_SECRET?.trim());
      let relayReachable: boolean | null = null;
      let relayFfmpegAvailable: boolean | null = null;
      let relayAuthRequired: boolean | null = null;
      let relayAuthValid: boolean | null = null;
      let relayStatusCode: number | null = null;
      let relayError: string | null = null;
      let relaySystem: Record<string, unknown> | null = null;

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
                system?: Record<string, unknown>;
              };
              relayReachable = Boolean(healthData?.ok ?? true);
              relayFfmpegAvailable =
                typeof healthData?.ffmpeg?.available === 'boolean'
                  ? healthData.ffmpeg.available
                  : null;
              relayAuthRequired =
                typeof healthData?.authRequired === 'boolean'
                  ? healthData.authRequired
                  : null;
              relaySystem = healthData?.system ?? null;

              if (relayReachable) {
                try {
                  const authCheckRes = await fetch(`${relayBase}/api/streams`, {
                    method: 'GET',
                    headers: buildRelayHeaders(env.STREAM_RELAY_SECRET),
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
          relayError = formatSafeRelayError(err);
        }
      }

      return Response.json({
        youtubeApiConfigured: Boolean(env.YOUTUBE_API_KEY?.trim()),
        driveApiConfigured: Boolean(env.GOOGLE_DRIVE_API_KEY?.trim()),
        streamRelayConfigured: Boolean(relayBase),
        relaySecretConfigured,
        relayReachable,
        relayFfmpegAvailable,
        relayAuthRequired,
        relayAuthValid,
        relayStatusCode,
        relayError,
        relaySystem,
      });
    }

    if (path === '/api/drive/inspect' && request.method === 'POST') {
      try {
        const body = (await request.json()) as { url?: unknown };
        const rawUrl = typeof body?.url === 'string' ? body.url.trim() : '';
        if (!rawUrl || rawUrl.length > 1000) {
          return Response.json(
            { error: 'Masukkan tautan Google Drive yang valid.' },
            { status: 400 }
          );
        }

        const result = await inspectGoogleDriveFile(rawUrl, env.GOOGLE_DRIVE_API_KEY);
        return Response.json(result);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Gagal mengambil data file Google Drive.';
        return Response.json({ error: message }, { status: 400 });
      }
    }

    if (path === '/api/youtube/live' && request.method === 'POST') {
      try {
        const body = (await request.json()) as { urlOrId?: unknown };
        const rawInput = typeof body?.urlOrId === 'string' ? body.urlOrId.trim() : '';
        if (!rawInput || rawInput.length > 1000) {
          return Response.json(
            { error: 'Masukkan tautan atau ID YouTube yang valid.' },
            { status: 400 }
          );
        }

        const result = await inspectYoutubeLive(rawInput, env.YOUTUBE_API_KEY);
        return Response.json(result);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Gagal mengambil data siaran YouTube.';
        return Response.json({ error: message }, { status: 400 });
      }
    }

    if (path === '/api/stream/start' && request.method === 'POST') {
      try {
        const body = (await request.json()) as {
          driveUrl?: unknown;
          streamKey?: unknown;
          qualityMode?: unknown;
          sessionId?: unknown;
        };
        const driveUrl = typeof body?.driveUrl === 'string' ? body.driveUrl.trim() : '';
        const streamKey = typeof body?.streamKey === 'string' ? body.streamKey.trim() : '';
        const qualityPreset = getStreamQualityPreset(body?.qualityMode);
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
        const relayBase = normalizeRelayBase(env.STREAM_RELAY_URL);

        if (relayBase) {
          const headers = buildRelayHeaders(env.STREAM_RELAY_SECRET);
          const sourceUrl = buildDriveFfmpegUrl(fileId, env.GOOGLE_DRIVE_API_KEY);

          const relayRes = await fetch(`${relayBase}/api/streams/start`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              title: `AMAN LIVE YOUTUBE (${sessionId.slice(0, 12)})`,
              streamKey,
              sourceType: 'url',
              sourceUrl,
              fileId,
              sessionId,
              autoDownload: true,
              replaceExisting: true,
              loop: true,
              qualityMode: qualityPreset.mode,
              resolution: qualityPreset.resolution,
              fps: qualityPreset.fps,
              videoBitrateKbps: qualityPreset.videoBitrateKbps,
              maxrateKbps: qualityPreset.maxrateKbps,
              bufsizeKbps: qualityPreset.bufsizeKbps,
              audioBitrateKbps: qualityPreset.audioBitrateKbps,
              audioSampleRate: qualityPreset.audioSampleRate,
              audioChannels: qualityPreset.audioChannels,
              encoder: qualityPreset.encoder,
              preset: qualityPreset.preset,
              copyCodec: qualityPreset.smartCopy,
              smartCopy: qualityPreset.smartCopy,
            }),
            signal: AbortSignal.timeout(20000),
          });

          if (relayRes.status === 404) {
            const legacyRes = await fetch(`${relayBase}/api/stream/start`, {
              method: 'POST',
              headers,
              body: JSON.stringify({
                driveUrl,
                streamKey,
                qualityMode: qualityPreset.mode,
                sessionId,
              }),
              signal: AbortSignal.timeout(15000),
            });
            const legacyData = (await legacyRes.json().catch(() => ({}))) as Record<string, unknown>;
            return Response.json(legacyData, { status: legacyRes.status });
          }

          const relayData = (await relayRes.json().catch(() => ({}))) as {
            ok?: boolean;
            error?: string;
            stream?: { id?: string; startedAt?: string; status?: string };
          };

          if (!relayRes.ok) {
            if (relayRes.status === 401) {
              const secretPresent = Boolean(env.STREAM_RELAY_SECRET?.trim());
              return Response.json(
                {
                  error: secretPresent
                    ? 'Akses ditolak oleh server PC (401): STREAM_RELAY_SECRET di Cloudflare belum cocok dengan API_SECRET di file .env PC (atau server.js belum di-restart).'
                    : 'Akses ditolak oleh server PC (401): STREAM_RELAY_SECRET di Cloudflare masih kosong atau salah nama.',
                },
                { status: 401 }
              );
            }
            return Response.json(
              {
                error:
                  relayData?.error ||
                  `Server relay gagal memulai siaran (HTTP ${relayRes.status}).`,
              },
              { status: relayRes.status }
            );
          }

          const relayStreamId = sanitizeRelayStreamId(relayData?.stream?.id);
          let streamStatus = relayData?.stream?.status || 'live';
          let startMessage = `Siaran langsung (${qualityPreset.label}) dikirim ke server YouTube.`;

          // Verify FFmpeg did not immediately exit with an error right after spawn
          if (relayStreamId) {
            await new Promise((resolve) => setTimeout(resolve, 1600));
            try {
              const verifyRes = await fetch(`${relayBase}/api/streams`, {
                method: 'GET',
                headers,
                signal: AbortSignal.timeout(5000),
              });
              if (verifyRes.ok) {
                const verifyJson = (await verifyRes.json()) as {
                  streams?: Array<{
                    id?: string;
                    status?: string;
                    lastLog?: string;
                    error?: string;
                  }>;
                };
                const matched = verifyJson.streams?.find((s) => s.id === relayStreamId);
                if (matched && matched.status === 'error') {
                  return Response.json(
                    {
                      error:
                        matched.error ||
                        matched.lastLog ||
                        'Proses FFmpeg langsung berhenti sesaat setelah dimulai. Periksa kembali akses publik Google Drive dan Stream Key YouTube Anda.',
                    },
                    { status: 502 }
                  );
                }
                if (matched?.status === 'preparing' || matched?.status === 'connecting') {
                  streamStatus = matched.status;
                  startMessage =
                    matched.lastLog ||
                    (matched.status === 'connecting'
                      ? 'Menghubungkan aliran FFmpeg ke server YouTube Live...'
                      : 'Mengunduh video Google Drive ke server agar siaran stabil tanpa putus...');
                } else if (matched?.status) {
                  streamStatus = matched.status;
                }
              }
            } catch {
              // Ignore verification probe timeout and allow active session
            }
          }

          return Response.json({
            ok: true,
            relayActive: true,
            relayStreamId,
            streamStatus,
            fileId,
            previewUrl,
            qualityMode: qualityPreset.mode,
            startedAt: relayData?.stream?.startedAt || new Date().toISOString(),
            message: startMessage,
          });
        }

        return Response.json({
          ok: true,
          relayActive: false,
          relayStreamId: null,
          fileId,
          previewUrl,
          startedAt: new Date().toISOString(),
          message:
            'Pratinjau & timer siaran aktif (mode Worker tanpa VPS relay).',
        });
      } catch {
        return Response.json(
          { error: 'Gagal memulai sesi siaran atau menghubungi server relay.' },
          { status: 502 }
        );
      }
    }

    if (path === '/api/stream/stop' && request.method === 'POST') {
      try {
        let sessionId = 'default';
        let relayStreamId: string | null = null;
        try {
          const body = (await request.json()) as {
            sessionId?: unknown;
            relayStreamId?: unknown;
          };
          if (typeof body?.sessionId === 'string' && body.sessionId.trim()) {
            sessionId = body.sessionId.trim().slice(0, 128);
          }
          relayStreamId = sanitizeRelayStreamId(body?.relayStreamId);
        } catch {
          // Allow empty POST body
        }

        const relayBase = normalizeRelayBase(env.STREAM_RELAY_URL);
        if (relayBase) {
          const headers = buildRelayHeaders(env.STREAM_RELAY_SECRET);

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
      } catch {
        // Fallback response below
      }

      return Response.json({
        ok: true,
        stoppedAt: new Date().toISOString(),
        message: 'Siaran dihentikan.',
      });
    }

    if (path === '/api/stream/health' && request.method === 'GET') {
      const relayBase = normalizeRelayBase(env.STREAM_RELAY_URL);
      const relayStreamId = sanitizeRelayStreamId(url.searchParams.get('relayStreamId'));
      if (!relayBase || !relayStreamId) {
        return Response.json({ ok: true, relayActive: false, alive: null, status: 'preview' });
      }

      try {
        const headers = buildRelayHeaders(env.STREAM_RELAY_SECRET);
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
        const fpsVal =
          typeof m?.fps === 'number' && m.fps > 0 ? m.fps : matched.fps || null;
        const bitrateVal =
          typeof m?.bitrateKbps === 'number' && m.bitrateKbps > 0
            ? Math.round(m.bitrateKbps)
            : matched.videoBitrateKbps || null;
        const bufLabel =
          typeof m?.bufsizeKbps === 'number' && m.bufsizeKbps > 0
            ? ` (buf ${m.bufsizeKbps}k)`
            : '';
        const speedVal = typeof m?.speed === 'number' ? m.speed : null;
        const uploadVal =
          typeof sys?.uploadMbps === 'number' ? `${sys.uploadMbps} Mbps` : 'N/A';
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
          monitoring: {
            youtubeConnection: ytState,
            streamStatus: matched.status || 'live',
            activeTier: matched.activeTier || null,
            resolution: matched.resolution || null,
            fps: fpsVal,
            bitrateKbps: bitrateVal,
            bufsizeKbps: m?.bufsizeKbps ?? null,
            speed: speedVal,
            uploadMbps: sys?.uploadMbps ?? null,
            cpuPercent: sys?.cpuPercent ?? null,
            ramUsedMb: sys?.ramUsedMb ?? null,
            ramTotalMb: sys?.ramTotalMb ?? null,
            ramUsedPercent: sys?.ramUsedPercent ?? null,
            reconnectAttempts: reconnects,
            dropFrames: drops,
          },
          error: null,
        });
      } catch {
        return Response.json({ ok: true, relayActive: true, alive: null, status: 'unknown' });
      }
    }

    if (path.startsWith('/api/')) {
      return Response.json({ error: 'Endpoint API tidak ditemukan.' }, { status: 404 });
    }

    return env.ASSETS.fetch(request);
  },
};
