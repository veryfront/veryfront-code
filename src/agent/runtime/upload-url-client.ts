import { privateJsonParse } from "#veryfront/security/private-json.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { INVALID_ARGUMENT, NETWORK_ERROR } from "#veryfront/errors";

const DEFAULT_RUNTIME_UPLOAD_URL_TIMEOUT_MS = 15_000;

const getRuntimeUploadUrlResponseSchema = defineSchema((v) =>
  v.object({
    signed_url: v.string(),
  })
);

const getApiErrorBodySchema = defineSchema((v) =>
  v.object({
    detail: v.string().optional(),
    message: v.string().optional(),
    error: v.string().optional(),
  }).passthrough()
);

/** Public API contract for runtime upload URL fetch. */
export type RuntimeUploadUrlFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Options accepted by runtime upload URL client. */
export type RuntimeUploadUrlClientOptions = {
  apiUrl: string | URL;
  fetch?: RuntimeUploadUrlFetch;
  timeoutMs?: number;
};

/** Options accepted by runtime upload URL. */
export type RuntimeUploadUrlOptions = RuntimeUploadUrlClientOptions & {
  authToken: string;
  uploadId: string;
  projectId?: string | null;
  /** Lifetime the API is asked to sign the URL for; the API caps it. */
  ttlSeconds?: number;
};

/** Return runtime upload URL. */
export async function getRuntimeUploadUrl(options: RuntimeUploadUrlOptions): Promise<string> {
  // veryfront-api signs an upload only under its project
  // (`GET /projects/{project}/uploads/{upload}/url`); it has no project-free
  // route. A run without a project is refused here, before any request, so the
  // caller's degrade path reports the attachment instead of a 404 doing it.
  if (!options.projectId) {
    throw INVALID_ARGUMENT.create({
      detail:
        `Cannot fetch signed upload URL for ${options.uploadId}: uploads are project-scoped and this run has no project`,
    });
  }
  const url = createRuntimeUploadUrl({ ...options, projectId: options.projectId });
  if (options.ttlSeconds !== undefined) {
    url.searchParams.set("ttl_seconds", String(options.ttlSeconds));
  }
  const response = await (options.fetch ?? fetch)(url.toString(), {
    headers: {
      Authorization: `Bearer ${options.authToken}`,
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_RUNTIME_UPLOAD_URL_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw NETWORK_ERROR.create({
      detail:
        `Failed to fetch signed upload URL for ${options.uploadId}: ${await readApiErrorMessage(
          response,
        )}`,
    });
  }

  const parsed = getRuntimeUploadUrlResponseSchema().safeParse(await response.json());
  if (!parsed.success) {
    throw NETWORK_ERROR.create({
      detail: `Failed to fetch signed upload URL for ${options.uploadId}: invalid API response`,
    });
  }

  return parsed.data.signed_url;
}

function createRuntimeUploadUrl(input: {
  apiUrl: string | URL;
  uploadId: string;
  projectId: string;
}): URL {
  const apiUrl = new URL(input.apiUrl);
  const pathname = `/projects/${encodeURIComponent(input.projectId)}/uploads/${
    encodeURIComponent(input.uploadId)
  }/url`;
  return new URL(pathname, apiUrl.origin);
}

async function readApiErrorMessage(response: Response): Promise<string> {
  const body = await response.text().catch(() => "");
  if (!body.trim()) {
    return response.statusText || `HTTP ${response.status}`;
  }

  let parsedJson: { success: true; data: { detail?: string; message?: string; error?: string } } | {
    success: false;
  };
  try {
    const jsonValue = privateJsonParse(body);
    const result = getApiErrorBodySchema().safeParse(jsonValue);
    parsedJson = result.success ? { success: true, data: result.data } : { success: false };
  } catch {
    parsedJson = { success: false };
  }

  if (parsedJson.success) {
    return parsedJson.data.detail ?? parsedJson.data.message ?? parsedJson.data.error ?? body;
  }

  return body;
}
