export interface DriveInspectResult {
  fileId: string;
  name: string;
  mimeType: string;
  sizeBytes: number | null;
  previewUrl: string;
  directDownloadUrl: string;
  openUrl: string;
  isPubliclyAccessible: boolean;
  source: 'drive-api' | 'public-link';
}

export interface YoutubeTarget {
  sourceType: 'video' | 'channel-live';
  targetId: string;
}

export interface YoutubeInspectResult {
  sourceType: 'video' | 'channel-live';
  targetId: string;
  videoId?: string;
  title: string;
  channelTitle: string;
  liveStatus: 'live' | 'upcoming' | 'none' | 'unknown';
  concurrentViewers: number | null;
  actualStartTime: string | null;
  embedUrl: string;
  externalUrl: string;
  apiConfigured: boolean;
}

const DRIVE_ID_REGEX = /^[a-zA-Z0-9_-]{10,120}$/;
const YT_VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;
const YT_CHANNEL_ID_REGEX = /^UC[a-zA-Z0-9_-]{20,}$/;

function decodeBasicEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

export function extractDriveFileId(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  if (DRIVE_ID_REGEX.test(trimmed) && !trimmed.includes('.')) {
    return trimmed;
  }

  let normalized = trimmed;
  if (!/^https?:\/\//i.test(normalized)) {
    normalized = `https://${normalized}`;
  }

  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();
    if (
      host !== 'drive.google.com' &&
      host !== 'docs.google.com' &&
      host !== 'drive.usercontent.google.com' &&
      !host.endsWith('.drive.google.com')
    ) {
      return null;
    }

    const idParam = parsed.searchParams.get('id');
    if (idParam && DRIVE_ID_REGEX.test(idParam)) {
      return idParam;
    }

    const match = parsed.pathname.match(/\/d\/([a-zA-Z0-9_-]{10,120})/);
    if (match && DRIVE_ID_REGEX.test(match[1])) {
      return match[1];
    }
  } catch {
    return null;
  }

  return null;
}

export function buildDriveUrls(fileId: string) {
  const safeId = encodeURIComponent(fileId);
  return {
    previewUrl: `https://drive.google.com/file/d/${safeId}/preview`,
    directDownloadUrl: `https://drive.usercontent.google.com/download?id=${safeId}&export=download&confirm=t`,
    openUrl: `https://drive.google.com/file/d/${safeId}/view`,
  };
}

export function buildDriveFfmpegUrl(fileId: string, driveApiKey?: string): string {
  const safeId = encodeURIComponent(fileId);
  const trimmedKey = driveApiKey?.trim();
  if (trimmedKey) {
    return `https://www.googleapis.com/drive/v3/files/${safeId}?alt=media&key=${encodeURIComponent(
      trimmedKey
    )}`;
  }
  return `https://drive.usercontent.google.com/download?id=${safeId}&export=download&confirm=t`;
}

export function isValidStreamKey(streamKey: string): boolean {
  return /^[a-zA-Z0-9._-]{4,200}$/.test(streamKey.trim());
}

export type StreamQualityMode = 'auto' | '480p' | '720p' | '1080p';

export interface StreamQualityPreset {
  mode: StreamQualityMode;
  label: string;
  resolution: string;
  maxWidth: number;
  maxHeight: number;
  fps: 25 | 30;
  videoBitrateKbps: number;
  maxrateKbps: number;
  bufsizeKbps: number;
  audioBitrateKbps: number;
  audioSampleRate: 44100;
  audioChannels: 2;
  encoder: 'libx264';
  preset: 'veryfast';
  smartCopy: boolean;
}

const STREAM_QUALITY_PRESETS: Record<StreamQualityMode, StreamQualityPreset> = {
  auto: {
    mode: 'auto',
    label: 'Otomatis Adaptif (Pertahankan Kualitas Asli)',
    resolution: 'auto',
    maxWidth: 1920,
    maxHeight: 1080,
    fps: 30,
    videoBitrateKbps: 2500,
    maxrateKbps: 2500,
    bufsizeKbps: 5000,
    audioBitrateKbps: 128,
    audioSampleRate: 44100,
    audioChannels: 2,
    encoder: 'libx264',
    preset: 'veryfast',
    smartCopy: true,
  },
  '480p': {
    mode: '480p',
    label: '480p Ringan & Hemat Upload (854x480 · 25 FPS · 1000 kbps)',
    resolution: '854x480',
    maxWidth: 854,
    maxHeight: 480,
    fps: 25,
    videoBitrateKbps: 1000,
    maxrateKbps: 1000,
    bufsizeKbps: 2000,
    audioBitrateKbps: 96,
    audioSampleRate: 44100,
    audioChannels: 2,
    encoder: 'libx264',
    preset: 'veryfast',
    smartCopy: true,
  },
  '720p': {
    mode: '720p',
    label: '720p HD (1280x720 · 30 FPS · 2500 kbps)',
    resolution: '1280x720',
    maxWidth: 1280,
    maxHeight: 720,
    fps: 30,
    videoBitrateKbps: 2500,
    maxrateKbps: 2500,
    bufsizeKbps: 5000,
    audioBitrateKbps: 128,
    audioSampleRate: 44100,
    audioChannels: 2,
    encoder: 'libx264',
    preset: 'veryfast',
    smartCopy: true,
  },
  '1080p': {
    mode: '1080p',
    label: '1080p Full HD (1920x1080 · 30 FPS · 4500 kbps)',
    resolution: '1920x1080',
    maxWidth: 1920,
    maxHeight: 1080,
    fps: 30,
    videoBitrateKbps: 4500,
    maxrateKbps: 4500,
    bufsizeKbps: 9000,
    audioBitrateKbps: 128,
    audioSampleRate: 44100,
    audioChannels: 2,
    encoder: 'libx264',
    preset: 'veryfast',
    smartCopy: true,
  },
};

export function normalizeStreamQualityMode(raw: unknown): StreamQualityMode {
  if (raw === '480p' || raw === '720p' || raw === '1080p' || raw === 'auto') {
    return raw;
  }
  return 'auto';
}

export function getStreamQualityPreset(raw: unknown): StreamQualityPreset {
  return STREAM_QUALITY_PRESETS[normalizeStreamQualityMode(raw)];
}

export async function inspectGoogleDriveFile(
  rawInput: string,
  driveApiKey?: string
): Promise<DriveInspectResult> {
  const fileId = extractDriveFileId(rawInput);
  if (!fileId) {
    throw new Error('Link Google Drive tidak valid. Pastikan memakai URL drive.google.com atau ID file yang benar.');
  }

  const urls = buildDriveUrls(fileId);
  const trimmedKey = driveApiKey?.trim();

  if (trimmedKey) {
    const apiUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
      fileId
    )}?fields=id,name,mimeType,size&supportsAllDrives=true&key=${encodeURIComponent(trimmedKey)}`;

    const res = await fetch(apiUrl, { signal: AbortSignal.timeout(7000) });
    if (res.ok) {
      const data = (await res.json()) as {
        id?: string;
        name?: string;
        mimeType?: string;
        size?: string;
      };
      return {
        fileId,
        name: data.name || `File Google Drive (${fileId.slice(0, 8)})`,
        mimeType: data.mimeType || 'application/octet-stream',
        sizeBytes: data.size ? Number(data.size) : null,
        ...urls,
        isPubliclyAccessible: true,
        source: 'drive-api',
      };
    }
  }

  // Fallback: inspect public Google Drive share page
  try {
    const res = await fetch(urls.openUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; AmanLiveYoutube/1.0)',
        'Accept-Language': 'id,en;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(7000),
    });

    const html = await res.text();
    const ogTitleMatch = html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i);
    const titleTagMatch = html.match(/<title>([^<]+)<\/title>/i);
    const rawTitle = titleTagMatch?.[1] ? decodeBasicEntities(titleTagMatch[1]).trim() : '';

    const requiresLogin =
      res.url.includes('accounts.google.com') ||
      /sign[\s-]?in|you need access|request access|access denied/i.test(rawTitle);

    let extractedName = `File Google Drive (${fileId.slice(0, 8)})`;
    if (ogTitleMatch?.[1]) {
      extractedName = decodeBasicEntities(ogTitleMatch[1]).trim();
    } else if (rawTitle) {
      const cleaned = rawTitle
        .replace(/\s*-\s*Google Drive\s*$/i, '')
        .trim();
      if (cleaned && !/sign[\s-]?in|access denied/i.test(cleaned)) {
        extractedName = cleaned;
      }
    }

    const lowerName = extractedName.toLowerCase();
    let guessedMime = 'video/mp4';
    if (lowerName.endsWith('.mp3') || lowerName.endsWith('.wav') || lowerName.endsWith('.m4a')) {
      guessedMime = 'audio/mpeg';
    } else if (lowerName.endsWith('.pdf')) {
      guessedMime = 'application/pdf';
    } else if (
      lowerName.endsWith('.png') ||
      lowerName.endsWith('.jpg') ||
      lowerName.endsWith('.jpeg')
    ) {
      guessedMime = 'image/jpeg';
    } else if (!/\.[a-z0-9]{2,5}$/i.test(lowerName)) {
      guessedMime = 'video/google-drive-preview';
    }

    return {
      fileId,
      name: extractedName,
      mimeType: guessedMime,
      sizeBytes: null,
      ...urls,
      isPubliclyAccessible: !requiresLogin && res.ok,
      source: 'public-link',
    };
  } catch {
    return {
      fileId,
      name: `File Google Drive (${fileId.slice(0, 8)})`,
      mimeType: 'video/google-drive-preview',
      sizeBytes: null,
      ...urls,
      isPubliclyAccessible: true,
      source: 'public-link',
    };
  }
}

export function extractYoutubeTarget(rawInput: string): YoutubeTarget | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  if (YT_VIDEO_ID_REGEX.test(trimmed)) {
    return { sourceType: 'video', targetId: trimmed };
  }

  if (YT_CHANNEL_ID_REGEX.test(trimmed)) {
    return { sourceType: 'channel-live', targetId: trimmed };
  }

  let normalized = trimmed;
  if (!/^https?:\/\//i.test(normalized)) {
    normalized = `https://${normalized}`;
  }

  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();

    if (host === 'youtu.be') {
      const vid = parsed.pathname.split('/').filter(Boolean)[0];
      if (vid && YT_VIDEO_ID_REGEX.test(vid)) {
        return { sourceType: 'video', targetId: vid };
      }
    }

    if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'youtube-nocookie.com'
    ) {
      const vParam = parsed.searchParams.get('v');
      if (vParam && YT_VIDEO_ID_REGEX.test(vParam)) {
        return { sourceType: 'video', targetId: vParam };
      }

      const segments = parsed.pathname.split('/').filter(Boolean);
      if (
        segments.length >= 2 &&
        (segments[0] === 'live' || segments[0] === 'embed' || segments[0] === 'shorts')
      ) {
        const candidate = segments[1];
        if (candidate === 'live_stream') {
          const chParam = parsed.searchParams.get('channel');
          if (chParam && YT_CHANNEL_ID_REGEX.test(chParam)) {
            return { sourceType: 'channel-live', targetId: chParam };
          }
        }
        if (YT_VIDEO_ID_REGEX.test(candidate)) {
          return { sourceType: 'video', targetId: candidate };
        }
      }

      if (segments.length >= 2 && segments[0] === 'channel') {
        const channelId = segments[1];
        if (YT_CHANNEL_ID_REGEX.test(channelId)) {
          return { sourceType: 'channel-live', targetId: channelId };
        }
      }
    }
  } catch {
    return null;
  }

  return null;
}

export function buildYoutubeEmbedUrl(
  sourceType: 'video' | 'channel-live',
  targetId: string
): string {
  const params = new URLSearchParams({
    rel: '0',
    modestbranding: '1',
    playsinline: '1',
  });
  if (sourceType === 'channel-live') {
    params.set('channel', targetId);
    return `https://www.youtube-nocookie.com/embed/live_stream?${params.toString()}`;
  }
  return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(
    targetId
  )}?${params.toString()}`;
}

export function buildYoutubeExternalUrl(
  sourceType: 'video' | 'channel-live',
  targetId: string
): string {
  if (sourceType === 'channel-live') {
    return `https://www.youtube.com/channel/${encodeURIComponent(targetId)}/live`;
  }
  return `https://www.youtube.com/watch?v=${encodeURIComponent(targetId)}`;
}

export async function inspectYoutubeLive(
  rawInput: string,
  youtubeApiKey?: string
): Promise<YoutubeInspectResult> {
  const target = extractYoutubeTarget(rawInput);
  if (!target) {
    throw new Error(
      'Link atau ID YouTube tidak valid. Gunakan link youtube.com/watch?v=..., youtube.com/live/..., youtu.be/..., atau channel/UC...'
    );
  }

  const embedUrl = buildYoutubeEmbedUrl(target.sourceType, target.targetId);
  const externalUrl = buildYoutubeExternalUrl(target.sourceType, target.targetId);
  const trimmedKey = youtubeApiKey?.trim();

  if (trimmedKey) {
    let resolvedVideoId = target.sourceType === 'video' ? target.targetId : undefined;
    let fallbackChannelTitle = 'Channel YouTube';

    if (target.sourceType === 'channel-live') {
      const searchUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&channelId=${encodeURIComponent(
        target.targetId
      )}&eventType=live&type=video&maxResults=1&key=${encodeURIComponent(trimmedKey)}`;
      const searchRes = await fetch(searchUrl, { signal: AbortSignal.timeout(7000) });
      if (searchRes.ok) {
        const searchJson = (await searchRes.json()) as {
          items?: Array<{ id?: { videoId?: string }; snippet?: { channelTitle?: string } }>;
        };
        const first = searchJson.items?.[0];
        if (first?.id?.videoId) {
          resolvedVideoId = first.id.videoId;
        }
        if (first?.snippet?.channelTitle) {
          fallbackChannelTitle = first.snippet.channelTitle;
        }
      }

      if (!resolvedVideoId) {
        const chUrl = `https://www.googleapis.com/youtube/v3/channels?part=snippet&id=${encodeURIComponent(
          target.targetId
        )}&key=${encodeURIComponent(trimmedKey)}`;
        const chRes = await fetch(chUrl, { signal: AbortSignal.timeout(7000) });
        if (chRes.ok) {
          const chJson = (await chRes.json()) as {
            items?: Array<{ snippet?: { title?: string } }>;
          };
          const chTitle = chJson.items?.[0]?.snippet?.title;
          if (chTitle) fallbackChannelTitle = chTitle;
        }
      }
    }

    if (resolvedVideoId) {
      const videoUrl = `https://www.googleapis.com/youtube/v3/videos?part=snippet,liveStreamingDetails&id=${encodeURIComponent(
        resolvedVideoId
      )}&key=${encodeURIComponent(trimmedKey)}`;
      const vidRes = await fetch(videoUrl, { signal: AbortSignal.timeout(7000) });
      if (vidRes.ok) {
        const vidJson = (await vidRes.json()) as {
          items?: Array<{
            snippet?: {
              title?: string;
              channelTitle?: string;
              liveBroadcastContent?: 'live' | 'upcoming' | 'none';
            };
            liveStreamingDetails?: {
              concurrentViewers?: string;
              actualStartTime?: string;
            };
          }>;
        };
        const item = vidJson.items?.[0];
        if (item) {
          const liveStatus = item.snippet?.liveBroadcastContent ?? 'none';
          const viewersRaw = item.liveStreamingDetails?.concurrentViewers;
          return {
            sourceType: target.sourceType,
            targetId: target.targetId,
            videoId: resolvedVideoId,
            title: item.snippet?.title || `Siaran YouTube (${resolvedVideoId})`,
            channelTitle: item.snippet?.channelTitle || fallbackChannelTitle,
            liveStatus,
            concurrentViewers: viewersRaw ? Number(viewersRaw) : null,
            actualStartTime: item.liveStreamingDetails?.actualStartTime ?? null,
            embedUrl,
            externalUrl,
            apiConfigured: true,
          };
        }
      }
    }

    return {
      sourceType: target.sourceType,
      targetId: target.targetId,
      title: `Live Stream — ${fallbackChannelTitle}`,
      channelTitle: fallbackChannelTitle,
      liveStatus: 'none',
      concurrentViewers: null,
      actualStartTime: null,
      embedUrl,
      externalUrl,
      apiConfigured: true,
    };
  }

  // Fallback without API key: YouTube public oEmbed for videos
  if (target.sourceType === 'video') {
    try {
      const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(
        externalUrl
      )}&format=json`;
      const res = await fetch(oembedUrl, { signal: AbortSignal.timeout(6000) });
      if (res.ok) {
        const data = (await res.json()) as { title?: string; author_name?: string };
        return {
          sourceType: 'video',
          targetId: target.targetId,
          videoId: target.targetId,
          title: data.title || `Siaran YouTube (${target.targetId})`,
          channelTitle: data.author_name || 'YouTube',
          liveStatus: 'unknown',
          concurrentViewers: null,
          actualStartTime: null,
          embedUrl,
          externalUrl,
          apiConfigured: false,
        };
      }
    } catch {
      // Ignore oEmbed failure and return baseline object
    }
  }

  return {
    sourceType: target.sourceType,
    targetId: target.targetId,
    title:
      target.sourceType === 'channel-live'
        ? `Siaran Langsung Channel (${target.targetId})`
        : `Siaran YouTube (${target.targetId})`,
    channelTitle: 'YouTube',
    liveStatus: 'unknown',
    concurrentViewers: null,
    actualStartTime: null,
    embedUrl,
    externalUrl,
    apiConfigured: false,
  };
}
