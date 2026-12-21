import { REQUEST_ERROR, type VeryfrontError } from "#veryfront/errors";
import { sanitizeBoundedDiagnosticText } from "#veryfront/errors/diagnostic-policy.ts";
import { readResponseTextPrefix } from "#veryfront/utils/response-body.ts";

const MAX_SANDBOX_ERROR_BODY_BYTES = 8 * 1024;
const SANDBOX_ERROR_BODY_TIMEOUT_MS = 5_000;
// Parse untrusted bodies without passing them through mutable application hooks.
const parseJson = JSON.parse;
const isArray = Array.isArray;
const ownDescriptor = Object.getOwnPropertyDescriptor;

function ownValue(value: unknown, key: string): unknown {
  const descriptor = ownDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function projectSandboxProblemErrors(
  problemErrors: unknown[],
): Record<string, string>[] | undefined {
  const errors: Record<string, string>[] = [];
  for (let index = 0; index < problemErrors.length; index++) {
    const item = ownValue(problemErrors, String(index));
    if (!item || typeof item !== "object" || isArray(item)) return undefined;
    const fields: Record<string, string> = {};
    for (const key of ["field", "message", "code"]) {
      const field = ownValue(item, key);
      if (typeof field === "string" && field.length <= 1024) {
        fields[key] = sanitizeBoundedDiagnosticText(field);
      }
    }
    errors.push(fields);
  }
  return errors;
}

/** Keep the SDK error identity while exposing a bounded canonical API problem. */
function responseProblem(text: string, status: number): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = parseJson(text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || isArray(value)) return undefined;
  const problem = value;
  if (ownValue(problem, "status") !== status || status < 400 || status > 599) return undefined;
  const projected: Record<string, unknown> = { status };
  for (const key of ["type", "title", "slug", "category"] as const) {
    const field = ownValue(problem, key);
    if (typeof field !== "string" || field.length === 0 || field.length > 2048) return undefined;
    projected[key] = sanitizeBoundedDiagnosticText(field);
  }
  for (const key of ["detail", "instance", "suggestion"] as const) {
    const field = ownValue(problem, key);
    if (typeof field === "string" && field.length <= 4096) {
      projected[key] = sanitizeBoundedDiagnosticText(field);
    }
  }
  const problemErrors = ownValue(problem, "errors");
  if (isArray(problemErrors) && problemErrors.length <= 50) {
    const errors = projectSandboxProblemErrors(problemErrors);
    if (errors === undefined) return undefined;
    projected.errors = errors;
  }
  return projected;
}

function serializeSandboxProblem(problem: Record<string, unknown> | undefined): string {
  return problem ? " " + JSON.stringify(problem) : "";
}

function sandboxProblemContext(
  problem: Record<string, unknown> | undefined,
  truncated: boolean,
): { responseProblem: Record<string, unknown> } | { responseTruncated: true } | undefined {
  if (problem) return { responseProblem: problem };
  if (truncated) return { responseTruncated: true };
  return undefined;
}

/** @internal An error body read once, or the reason it could not be read. */
export type SandboxErrorBody = { text: string; truncated: boolean } | { unavailable: unknown };

/**
 * @internal Read an error body once, bounded to 8 KiB and five seconds.
 *
 * A caller that needs the body itself -- a probe telling a not-ready result from a transport
 * failure -- reads it through this and shapes its error with `sandboxHttpErrorFromBody`, so the
 * response is never read, cloned or buffered twice.
 */
export async function readSandboxErrorBody(
  response: Response,
  signal?: AbortSignal | null,
): Promise<SandboxErrorBody> {
  const deadline = AbortSignal.timeout(SANDBOX_ERROR_BODY_TIMEOUT_MS);
  try {
    return await readResponseTextPrefix(
      response,
      MAX_SANDBOX_ERROR_BODY_BYTES,
      signal ? AbortSignal.any([signal, deadline]) : deadline,
    );
  } catch (cause) {
    return { unavailable: cause };
  }
}

/** @internal Preserve HTTP status without changing the existing request-error slug/category. */
export function sandboxHttpErrorFromBody(
  status: number,
  operation: string,
  body: SandboxErrorBody,
): VeryfrontError {
  if ("unavailable" in body) {
    return REQUEST_ERROR.create({
      status,
      detail: `${operation}: ${status} (response body unavailable)`,
      cause: body.unavailable,
    });
  }
  const { text, truncated } = body;
  const problem = truncated ? undefined : responseProblem(text, status);
  return REQUEST_ERROR.create({
    status,
    detail: `${operation}: ${status}${serializeSandboxProblem(problem)}${
      truncated ? " [truncated]" : ""
    }`,
    context: sandboxProblemContext(problem, truncated),
  });
}

/** @internal Preserve HTTP status without changing the existing request-error slug/category. */
export async function createSandboxHttpError(
  response: Response,
  operation: string,
  signal?: AbortSignal | null,
): Promise<VeryfrontError> {
  return sandboxHttpErrorFromBody(
    response.status,
    operation,
    await readSandboxErrorBody(response, signal),
  );
}

/** The API's detail when a sandbox create call selects no project. */
const MISSING_PROJECT_DETAIL =
  "project_id (or an environment_id that belongs to a project) is required to create a sandbox session";
const MISSING_PROJECT_SELECTOR_HINT =
  "Pass projectReference (REST field project_reference) with the project slug or ID, or environmentId for an environment that belongs to a project.";

/**
 * @internal Name the SDK option when the API rejects a create call that selected no project.
 *
 * The API words this failure with its own field name, `project_id`, which is neither the SDK option
 * nor the REST field. Other failures pass through unchanged.
 */
export function withMissingProjectSelectorHint(
  error: VeryfrontError,
  selection: { projectReference?: string; environmentId?: string },
): VeryfrontError {
  if (selection.projectReference || selection.environmentId) return error;
  const problem = error.context && typeof error.context === "object"
    ? ownValue(error.context, "responseProblem")
    : undefined;
  if (
    !problem || ownValue(problem, "status") !== 400 ||
    ownValue(problem, "slug") !== "validation-failed"
  ) {
    return error;
  }
  const detail = ownValue(problem, "detail");
  if (detail !== MISSING_PROJECT_DETAIL) return error;
  return REQUEST_ERROR.create({
    status: 400,
    detail: `${error.message} ${MISSING_PROJECT_SELECTOR_HINT}`,
    context: error.context,
  });
}
