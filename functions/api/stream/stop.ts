export async function onRequestPost(): Promise<Response> {
  return Response.json({
    ok: true,
    stoppedAt: new Date().toISOString(),
    message: 'Siaran dihentikan.',
  });
}
