export function proxyFailure(error: unknown): Response {
  const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
  return Response.json(
    { error: { message: timedOut ? 'The upstream service timed out.' : 'The upstream service is unavailable.' } },
    { status: timedOut ? 504 : 502, headers: { 'cache-control': 'no-store' } }
  );
}

/** Fetch a trusted application upstream within the interactive proxy deadline. */
export async function proxyFetch(target: string | URL, options: RequestInit): Promise<Response> {
  const signal = AbortSignal.timeout(15000);
  try {
    return await fetch(target, { ...options, signal });
  } catch (error) {
    return proxyFailure(signal.aborted ? signal.reason : error);
  }
}
