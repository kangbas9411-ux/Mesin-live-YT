import { inspectGoogleDriveFile } from '../../../shared/mediaHandlers';

interface Env {
  GOOGLE_DRIVE_API_KEY?: string;
}

interface PagesContext {
  request: Request;
  env: Env;
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  try {
    const body = (await context.request.json()) as { url?: unknown };
    const rawUrl = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!rawUrl || rawUrl.length > 1000) {
      return Response.json(
        { error: 'Masukkan tautan Google Drive yang valid.' },
        { status: 400 }
      );
    }

    const result = await inspectGoogleDriveFile(rawUrl, context.env.GOOGLE_DRIVE_API_KEY);
    return Response.json(result);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Gagal mengambil data file Google Drive.';
    return Response.json({ error: message }, { status: 400 });
  }
}
