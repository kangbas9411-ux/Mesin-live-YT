import { extractBearerToken, verifyFirebaseIdToken } from '../shared/firebaseAuthVerify';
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

    if (path === '/api/stream/active' && request.method === 'GET') {
      const token = extractBearerToken(request.headers.get('Authorization'));
      const verified = await verifyFirebaseIdToken(token);
      if (!verified) {
        return Response.json(
          { ok: false, error: 'Autentikasi Firebase diperlukan untuk memulihkan sesi.' },
          { status: 401 }
        );
      }

      const relayBase = normalizeRelayBase(env.STREAM_RELAY_URL);
      if (!relayBase) {
        return Response.json({
          ok: true,
          active: false,
          relayActive: false,
          backendUnavailable: false,
          session: null,
        });
      }

      try {
        const relayRes = await fetch(
          `${relayBase}/api/streams/active?ownerUid=${encodeURIComponent(verified.uid)}`,
          {
            method: 'GET',
            headers: buildRelayHeaders(env.STREAM_RELAY_SECRET),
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

    if (path === '/api/stream/settings' && request.method === 'GET') {
      const token = extractBearerToken(request.headers.get('Authorization'));
      const verified = await verifyFirebaseIdToken(token);
      if (!verified) {
        return Response.json({ ok: false, error: 'Autentikasi diperlukan.' }, { status: 401 });
      }
      const relayBase = normalizeRelayBase(env.STREAM_RELAY_URL);
      if (!relayBase) {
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
        const relayRes = await fetch(`${relayBase}/api/streams/settings`, {
          method: 'GET',
          headers: buildRelayHeaders(env.STREAM_RELAY_SECRET),
          signal: AbortSignal.timeout(7000),
        });
        const data = await relayRes.json().catch(() => ({}));
        return Response.json(data, { status: relayRes.status });
      } catch {
        return Response.json({ ok: false, error: 'Gagal menghubungi server relay.' }, { status: 503 });
      }
    }

    if (path === '/api/stream/settings' && request.method === 'POST') {
      const token = extractBearerToken(request.headers.get('Authorization'));
      const verified = await verifyFirebaseIdToken(token);
      if (!verified || !verified.isAdmin) {
        return Response.json(
          { ok: false, error: 'Hanya admin terverifikasi yang dapat mengubah pengaturan auto-restart server.' },
          { status: verified ? 403 : 401 }
        );
      }
      const relayBase = normalizeRelayBase(env.STREAM_RELAY_URL);
      if (!relayBase) {
        return Response.json({ ok: false, error: 'Server relay belum dikonfigurasi.' }, { status: 400 });
      }
      try {
        const body = await request.json();
        const relayRes = await fetch(`${relayBase}/api/streams/settings`, {
          method: 'POST',
          headers: buildRelayHeaders(env.STREAM_RELAY_SECRET),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        });
        const data = await relayRes.json().catch(() => ({}));
        return Response.json(data, { status: relayRes.status });
      } catch {
        return Response.json({ ok: false, error: 'Gagal menyimpan pengaturan auto-restart.' }, { status: 503 });
      }
    }

    if (path === '/api/stream/start' && request.method === 'POST') {
      try {
        const token = extractBearerToken(request.headers.get('Authorization'));
        const verified = await verifyFirebaseIdToken(token);
        if (!verified) {
          return Response.json(
            { error: 'Sesi login Firebase tidak valid. Silakan muat ulang atau masuk kembali.' },
            { status: 401 }
          );
        }

        const body = (await request.json()) as {
          ownerUid?: unknown;
          driveUrl?: unknown;
          streamKey?: unknown;
          sessionId?: unknown;
          qualityMode?: unknown;
        };
        const requestedOwnerUid =
          typeof body?.ownerUid === 'string' ? body.ownerUid.trim() : '';
        const driveUrl = typeof body?.driveUrl === 'string' ? body.driveUrl.trim() : '';
        const streamKey = typeof body?.streamKey === 'string' ? body.streamKey.trim() : '';
        const requestedSessionId =
          typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
        const qualityPreset = getStreamQualityPreset(body?.qualityMode);

        if (!requestedOwnerUid || !streamKey || !driveUrl) {
          return Response.json(
            { error: 'ownerUid, streamKey, dan driveUrl wajib diisi.' },
            { status: 400 }
          );
        }

        if (!verified.uid || requestedOwnerUid !== verified.uid) {
          return Response.json(
            { error: 'ownerUid tidak sesuai dengan akun Firebase yang sedang login.' },
            { status: 403 }
          );
        }

        const ownerUid = verified.uid;
        const sessionId =
          requestedSessionId && requestedSessionId === ownerUid ? requestedSessionId : ownerUid;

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
              title: `AMAN LIVE YOUTUBE (${ownerUid.slice(0, 12)})`,
              streamKey,
              driveUrl,
              sourceType: 'url',
              sourceUrl,
              fileId,
              ownerUid,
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

          const relayData = (await relayRes.json().catch(() => ({}))) as {
            ok?: boolean;
            error?: string;
            stream?: {
              id?: string;
              startedAt?: string;
              status?: string;
              lifecycleStatus?: string;
              sessionStartedAtMs?: number;
              cycleStartedAtMs?: number;
              nextRestartAtMs?: number | null;
              remainingRestartSeconds?: number | null;
              autoRestartEnabled?: boolean;
              autoRestartIntervalMs?: number;
              autoRestartCount?: number;
            };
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
          let streamStatus = relayData?.stream?.status || 'preparing';
          let lifecycleStatus = relayData?.stream?.lifecycleStatus || 'MEMULIHKAN SESI';
          let startMessage = `Siaran langsung (${qualityPreset.label}) dikirim ke server YouTube.`;

          if (relayStreamId) {
            await new Promise((resolve) => setTimeout(resolve, 1600));
            try {
              const verifyRes = await fetch(
                `${relayBase}/api/streams?ownerUid=${encodeURIComponent(ownerUid)}`,
                {
                  method: 'GET',
                  headers,
                  signal: AbortSignal.timeout(5000),
                }
              );
              if (verifyRes.ok) {
                const verifyJson = (await verifyRes.json()) as {
                  streams?: Array<{
                    id?: string;
                    status?: string;
                    lifecycleStatus?: string;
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
                  lifecycleStatus = matched.lifecycleStatus || 'MEMULIHKAN SESI';
                  startMessage =
                    matched.lastLog ||
                    (matched.status === 'connecting'
                      ? 'Menghubungkan aliran FFmpeg ke server YouTube Live...'
                      : 'Mengunduh video Google Drive ke server agar siaran stabil tanpa putus...');
                } else if (matched?.status) {
                  streamStatus = matched.status;
                  lifecycleStatus = matched.lifecycleStatus || 'LIVE AKTIF';
                }
              }
            } catch {
              // Ignore verification probe timeout
            }
          }

          return Response.json({
            ok: true,
            relayActive: true,
            relayStreamId,
            streamStatus,
            lifecycleStatus,
            sessionStartedAtMs: relayData?.stream?.sessionStartedAtMs || Date.now(),
            cycleStartedAtMs: relayData?.stream?.cycleStartedAtMs || Date.now(),
            nextRestartAtMs: relayData?.stream?.nextRestartAtMs ?? null,
            remainingRestartSeconds: relayData?.stream?.remainingRestartSeconds ?? null,
            autoRestartEnabled: relayData?.stream?.autoRestartEnabled ?? true,
            autoRestartIntervalMs: relayData?.stream?.autoRestartIntervalMs ?? 36000000,
            autoRestartCount: relayData?.stream?.autoRestartCount ?? 0,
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
          lifecycleStatus: 'LIVE AKTIF',
          sessionStartedAtMs: Date.now(),
          fileId,
          previewUrl,
          startedAt: new Date().toISOString(),
          message: 'Pratinjau & timer siaran aktif (mode Worker tanpa VPS relay).',
        });
      } catch {
        return Response.json(
          { error: 'Gagal memulai sesi siaran atau menghubungi server relay.' },
          { status: 502 }
        );
      }
    }

    if (path === '/api/stream/stop' && request.method === 'POST') {
      const token = extractBearerToken(request.headers.get('Authorization'));
      const verified = await verifyFirebaseIdToken(token);
      if (!verified) {
        return Response.json(
          { error: 'Sesi login Firebase tidak valid untuk menghentikan siaran.' },
          { status: 401 }
        );
      }

      let relayStreamId: string | null = null;
      try {
        const body = (await request.json()) as {
          relayStreamId?: unknown;
        };
        relayStreamId = sanitizeRelayStreamId(body?.relayStreamId);
      } catch {
        // Allow empty POST body
      }

      const relayBase = normalizeRelayBase(env.STREAM_RELAY_URL);
      if (!relayBase) {
        return Response.json({
          ok: true,
          lifecycleStatus: 'STOP MANUAL',
          stoppedAt: new Date().toISOString(),
          message: 'Siaran dihentikan manual dan sesi dibersihkan.',
        });
      }

      try {
        const headers = buildRelayHeaders(env.STREAM_RELAY_SECRET);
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

    if (path === '/api/stream/health' && request.method === 'GET') {
      const token = extractBearerToken(request.headers.get('Authorization'));
      const verified = await verifyFirebaseIdToken(token);
      if (!verified) {
        return Response.json({ ok: false, error: 'Autentikasi diperlukan.' }, { status: 401 });
      }

      const relayBase = normalizeRelayBase(env.STREAM_RELAY_URL);
      const relayStreamId = sanitizeRelayStreamId(url.searchParams.get('relayStreamId'));
      if (!relayBase) {
        return Response.json({ ok: true, relayActive: false, alive: null, status: 'preview' });
      }

      try {
        const headers = buildRelayHeaders(env.STREAM_RELAY_SECRET);
        const verifyRes = await fetch(
          `${relayBase}/api/streams?ownerUid=${encodeURIComponent(verified.uid)}`,
          {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(6000),
          }
        );
        if (!verifyRes.ok) {
          return Response.json({
            ok: false,
            relayActive: true,
            backendUnavailable: true,
            alive: null,
            status: 'unknown',
          });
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
            ownerUid?: string;
            status?: string;
            lifecycleStatus?: string;
            youtubeConnection?: string;
            activeTier?: string | null;
            resolution?: string;
            fps?: number;
            videoBitrateKbps?: number;
            reconnectAttempts?: number;
            sessionStartedAtMs?: number;
            cycleStartedAtMs?: number;
            nextRestartAtMs?: number | null;
            remainingRestartSeconds?: number | null;
            autoRestartEnabled?: boolean;
            autoRestartIntervalMs?: number;
            autoRestartCount?: number;
            autoRestartState?: string;
            lastRestartAtMs?: number | null;
            lastRestartError?: string | null;
            ffmpegRunning?: boolean;
            ffmpegPid?: number | null;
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

        const streamsForUser = Array.isArray(verifyJson.streams) ? verifyJson.streams : [];
        const matched =
          streamsForUser.find((s) => s.ownerUid === verified.uid && ['preparing', 'connecting', 'live'].includes(s.status || '')) ||
          (relayStreamId ? streamsForUser.find((s) => s.id === relayStreamId) : undefined) ||
          streamsForUser.find((s) => s.ownerUid === verified.uid);

        if (!matched || matched.status === 'error' || matched.status === 'stopped') {
          return Response.json({
            ok: true,
            relayActive: true,
            alive: false,
            status: matched?.status || 'stopped',
            lifecycleStatus:
              matched?.lifecycleStatus || (matched?.status === 'error' ? 'AUTO-RESTART GAGAL' : 'STOP MANUAL'),
            error:
              matched?.error ||
              matched?.lastError ||
              matched?.lastLog ||
              'Proses FFmpeg terputus atau berhenti di server relay.',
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

        const monitoringPayload = {
          youtubeConnection: ytState,
          streamStatus: matched.status || 'live',
          lifecycleStatus: matched.lifecycleStatus || 'LIVE AKTIF',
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
          sessionStartedAtMs: matched.sessionStartedAtMs ?? null,
          cycleStartedAtMs: matched.cycleStartedAtMs ?? null,
          nextRestartAtMs: matched.nextRestartAtMs ?? null,
          remainingRestartSeconds: matched.remainingRestartSeconds ?? null,
          autoRestartEnabled: matched.autoRestartEnabled ?? true,
          autoRestartIntervalMs: matched.autoRestartIntervalMs ?? 36000000,
          autoRestartCount: matched.autoRestartCount ?? 0,
          autoRestartState: matched.autoRestartState ?? 'idle',
          lastRestartAtMs: matched.lastRestartAtMs ?? null,
          lastRestartError: matched.lastRestartError ?? null,
          ffmpegRunning: Boolean(matched.ffmpegRunning),
          ffmpegPid: matched.ffmpegPid ?? null,
          relayReachable: true,
        };

        if (matched.status === 'preparing' || matched.status === 'connecting') {
          return Response.json({
            ok: true,
            relayActive: true,
            alive: true,
            status: matched.status,
            lifecycleStatus: matched.lifecycleStatus || 'MEMULIHKAN SESI',
            detail:
              matched.lastLog ||
              matched.youtubeConnection ||
              (matched.status === 'connecting'
                ? 'Menghubungkan aliran video ke YouTube Live...'
                : 'Mengunduh & memeriksa file video Google Drive di server Windows 10...'),
            monitoring: monitoringPayload,
            error: null,
          });
        }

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
          lifecycleStatus: matched.lifecycleStatus || 'LIVE AKTIF',
          detail,
          metrics: m ?? null,
          monitoring: monitoringPayload,
          error: null,
        });
      } catch {
        return Response.json({
          ok: false,
          relayActive: true,
          backendUnavailable: true,
          alive: null,
          status: 'unknown',
        });
      }
    }

    if (path.startsWith('/api/')) {
      return Response.json({ error: 'Endpoint API tidak ditemukan.' }, { status: 404 });
    }

    return env.ASSETS.fetch(request);
  },
};
