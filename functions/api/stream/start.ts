import { extractBearerToken, verifyFirebaseIdToken } from '../../../shared/firebaseAuthVerify';
import {
  buildDriveFfmpegUrl,
  buildDriveUrls,
  extractDriveFileId,
  getStreamQualityPreset,
  isValidStreamKey,
} from '../../../shared/mediaHandlers';

interface Env {
  GOOGLE_DRIVE_API_KEY?: string;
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
  try {
    const token = extractBearerToken(context.request.headers.get('Authorization'));
    const verified = await verifyFirebaseIdToken(token);
    if (!verified) {
      return Response.json(
        { error: 'Sesi login Firebase tidak valid. Silakan muat ulang atau masuk kembali.' },
        { status: 401 }
      );
    }

    const body = (await context.request.json()) as {
      driveUrl?: unknown;
      streamKey?: unknown;
      qualityMode?: unknown;
    };
    const driveUrl = typeof body?.driveUrl === 'string' ? body.driveUrl.trim() : '';
    const streamKey = typeof body?.streamKey === 'string' ? body.streamKey.trim() : '';
    const qualityPreset = getStreamQualityPreset(body?.qualityMode);
    const ownerUid = verified.uid;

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
          headers['Authorization'] = `Bearer ${secret}`;
        }

        const sourceUrl = buildDriveFfmpegUrl(fileId, context.env.GOOGLE_DRIVE_API_KEY);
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
            sessionId: ownerUid,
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
            return Response.json(
              {
                error: secret
                  ? 'Akses ditolak oleh server PC (401): STREAM_RELAY_SECRET belum cocok dengan API_SECRET di .env PC.'
                  : 'Akses ditolak oleh server PC (401): STREAM_RELAY_SECRET masih kosong.',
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
            // Ignore probe timeout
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
      message: 'Siaran aktif.',
    });
  } catch {
    return Response.json(
      { error: 'Gagal memulai sesi siaran atau menghubungi server relay.' },
      { status: 502 }
    );
  }
}
