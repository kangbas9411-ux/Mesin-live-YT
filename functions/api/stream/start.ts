import { buildDriveUrls, extractDriveFileId } from '../../../shared/mediaHandlers';

interface PagesContext {
  request: Request;
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  try {
    const body = (await context.request.json()) as {
      driveUrl?: unknown;
      streamKey?: unknown;
    };
    const driveUrl = typeof body?.driveUrl === 'string' ? body.driveUrl.trim() : '';
    const streamKey = typeof body?.streamKey === 'string' ? body.streamKey.trim() : '';

    const fileId = extractDriveFileId(driveUrl);
    if (!fileId) {
      return Response.json(
        { error: 'URL Video Google Drive tidak valid.' },
        { status: 400 }
      );
    }

    if (!streamKey || streamKey.length < 4 || streamKey.length > 200) {
      return Response.json(
        { error: 'Masukkan YouTube Stream Key yang valid.' },
        { status: 400 }
      );
    }

    const { previewUrl } = buildDriveUrls(fileId);

    return Response.json({
      ok: true,
      fileId,
      previewUrl,
      startedAt: new Date().toISOString(),
      message: 'Siaran aktif.',
    });
  } catch {
    return Response.json(
      { error: 'Gagal memulai sesi siaran.' },
      { status: 400 }
    );
  }
}
