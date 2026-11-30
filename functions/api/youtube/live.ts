import { inspectYoutubeLive } from '../../../shared/mediaHandlers';

interface Env {
  YOUTUBE_API_KEY?: string;
}

interface PagesContext {
  request: Request;
  env: Env;
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  try {
    const body = (await context.request.json()) as { urlOrId?: unknown };
    const rawInput = typeof body?.urlOrId === 'string' ? body.urlOrId.trim() : '';
    if (!rawInput || rawInput.length > 1000) {
      return Response.json(
        { error: 'Masukkan tautan atau ID YouTube yang valid.' },
        { status: 400 }
      );
    }

    const result = await inspectYoutubeLive(rawInput, context.env.YOUTUBE_API_KEY);
    return Response.json(result);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Gagal mengambil data siaran YouTube.';
    return Response.json({ error: message }, { status: 400 });
  }
}
