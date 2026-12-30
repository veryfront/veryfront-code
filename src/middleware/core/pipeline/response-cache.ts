/** Default for responses that pass through project middleware. */
export function revalidateMiddlewareResponse(response: Response | undefined): Response | undefined {
  if (!response || response.status === 101) return response;
  const policy = response.headers.get("cache-control");
  if (policy && /(?:^|,)\s*no-store\s*(?:,|$)/i.test(policy)) return response;
  try {
    response.headers.set("cache-control", "private, no-cache");
    return response;
  } catch {
    // Fetch responses have immutable headers; keep their body stream intact.
  }
  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, no-cache");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
