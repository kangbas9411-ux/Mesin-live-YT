interface Env {
  YOUTUBE_API_KEY?: string;
  GOOGLE_DRIVE_API_KEY?: string;
}

interface PagesContext {
  env: Env;
}

export async function onRequestGet(context: PagesContext): Promise<Response> {
  return Response.json({
    youtubeApiConfigured: Boolean(context.env.YOUTUBE_API_KEY?.trim()),
    driveApiConfigured: Boolean(context.env.GOOGLE_DRIVE_API_KEY?.trim()),
  });
}
