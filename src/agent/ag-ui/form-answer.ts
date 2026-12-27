import { defineSchema } from "#veryfront/schemas/index.ts";
import { getInputResponseValuesSchema } from "../input/request-lifecycle.ts";
import { resolveVeryfrontInferenceApiBaseUrlFromHostEnv } from "#veryfront/platform/cloud/resolver.ts";
import { requireSecureInferenceApiBaseUrl } from "#veryfront/provider/veryfront-cloud/shared.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { createAgUiBodyLimitErrorResponse, parseAgUiJsonBody } from "./request-shared.ts";

const getAnswerSchema = defineSchema((v) =>
  v.object({
    input_request_id: v.string().uuid(),
    run_id: v.string().uuid(),
    conversation_id: v.string().uuid(),
    answer_token: v.string().min(1).max(8192),
    values: getInputResponseValuesSchema(),
  }).strict()
);

const headers = { "Cache-Control": "no-store" };
function reject(status: number) {
  return Response.json({ error: "Could not submit the form." }, { status, headers });
}

// Route authorization has already run. The API checks the single-use token under
// the run lock. Never forward cookies, app credentials or an upstream error body.
export async function forwardFormAnswer(request: Request): Promise<Response> {
  if (
    request.method !== "POST" ||
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  ) return reject(400);
  let input;
  try {
    input = getAnswerSchema().parse(await parseAgUiJsonBody(request));
  } catch (error) {
    return createAgUiBodyLimitErrorResponse(error, "Invalid form answer") ?? reject(400);
  }
  try {
    const { input_request_id, ...answer } = input;
    const base = resolveVeryfrontInferenceApiBaseUrlFromHostEnv();
    requireSecureInferenceApiBaseUrl(base);
    const send = createVeryfrontApiOriginBoundOutboundFetch(base);
    const result = await send(base + "/input-requests/" + input_request_id + "/public-responses", {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(answer),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
    });
    if (!result.ok) {
      await result.body?.cancel();
      return reject(result.status >= 400 && result.status < 500 ? result.status : 502);
    }
    if ((await result.json())?.accepted !== true) return reject(502);
    return Response.json({ accepted: true }, { headers });
  } catch {
    return reject(502);
  }
}
