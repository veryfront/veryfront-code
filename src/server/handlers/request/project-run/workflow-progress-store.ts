/**
 * Reads and saves a workflow run's progress through the control plane API.
 *
 * @module server/handlers/request/project-run/workflow-progress-store
 */

import { INVALID_ARGUMENT, ORCHESTRATION_ERROR } from "#veryfront/errors";
import {
  type SavedWorkflowProgress,
  type WorkflowProgressCommit,
  WorkflowProgressOwnershipLostError,
  type WorkflowProgressStore,
} from "#veryfront/workflow/backends/control-plane/index.ts";
import type { WorkflowProgressEntry } from "#veryfront/workflow/backends/control-plane/run-state-entries.ts";

/** How long an unanswered request is repeated. The control plane gives a run away after a minute. */
const RETRY_WINDOW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const FIRST_RETRY_MS = 250;
const LONGEST_RETRY_MS = 5_000;
/**
 * The control plane refuses a larger request by closing the connection, which would look like a
 * lost answer. Values are text inside JSON, so a save can grow well beyond the sum of its values.
 */
const REQUEST_LIMIT_BYTES = 10 * 1024 * 1024 - 4096;
/** A page is read again from the start when the version changes; only a stale execution sees that. */
const LOAD_ATTEMPTS = 3;

export interface WorkflowProgressStoreConfig {
  apiUrl: string;
  /** UUID of the run. */
  runId: string;
  /** The run event credential of this attempt. */
  eventToken: string;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
}

interface ProgressPage {
  format: number | null;
  version: number;
  entries: WorkflowProgressEntry[];
  next_cursor: string | null;
}

function isRetryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

async function readProblem(response: Response): Promise<{ code?: string; detail?: string }> {
  try {
    const problem = await response.json() as { code?: unknown; detail?: unknown } | null;
    return {
      ...(typeof problem?.code === "string" ? { code: problem.code } : {}),
      ...(typeof problem?.detail === "string" ? { detail: problem.detail } : {}),
    };
  } catch {
    return {};
  }
}

/** The control plane's refusal, as the error the run should end with. */
async function refusal(response: Response): Promise<Error> {
  const { status } = response;
  const { code, detail } = await readProblem(response);
  if (
    status === 401 || status === 403 || status === 404 ||
    code === "workflow_progress_version_conflict"
  ) return new WorkflowProgressOwnershipLostError();
  if (status === 413) {
    return INVALID_ARGUMENT.create({
      detail: `Workflow progress is too large to save. ${detail ?? ""}`.trim(),
    });
  }
  return ORCHESTRATION_ERROR.create({
    detail: `Workflow progress was refused (${code ?? status})`,
  });
}

function tooLarge(changes: WorkflowProgressCommit, bytes: number): Error {
  const [largest] = changes.put.toSorted((left, right) => right.value.length - left.value.length);
  const culprit = largest === undefined
    ? ""
    : ` The largest entry is ${largest.kind} "${largest.key.slice(0, 200)}".`;
  return INVALID_ARGUMENT.create({
    detail: `Workflow progress is too large to save. One save would be ${bytes} bytes; ` +
      `the limit is ${REQUEST_LIMIT_BYTES} bytes.${culprit}`,
  });
}

export function createWorkflowProgressStore(
  config: WorkflowProgressStoreConfig,
): WorkflowProgressStore {
  const now = config.now ?? Date.now;
  const base = `${config.apiUrl}/runs/${encodeURIComponent(config.runId)}/workflow-progress`;

  /** One try: the parsed answer, or undefined when nothing usable came back. */
  async function send(url: string, body?: string): Promise<{ answer: unknown } | undefined> {
    let response: Response;
    try {
      response = await config.fetch(url, {
        method: body === undefined ? "GET" : "POST",
        redirect: "error",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${config.eventToken}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) return { answer: await response.json() };
    } catch {
      return undefined;
    }
    if (!isRetryable(response.status)) throw await refusal(response);
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }

  /** Repeating is safe: a save carries its ID, and the control plane applies it once. */
  async function request(url: string, body?: string): Promise<unknown> {
    const deadline = now() + RETRY_WINDOW_MS;
    for (let wait = FIRST_RETRY_MS;; wait = Math.min(wait * 2, LONGEST_RETRY_MS)) {
      const sent = await send(url, body);
      if (sent) return sent.answer;
      if (now() + wait >= deadline) {
        throw ORCHESTRATION_ERROR.create({
          detail: "Workflow progress could not be saved or read: the control plane did not answer",
        });
      }
      await config.sleep(wait);
    }
  }

  async function loadOnce(): Promise<SavedWorkflowProgress | null> {
    const entries: WorkflowProgressEntry[] = [];
    let first: ProgressPage | undefined;
    let cursor: string | null = null;
    do {
      const page = await request(
        cursor === null ? base : `${base}?cursor=${encodeURIComponent(cursor)}`,
      ) as ProgressPage;
      first ??= page;
      if (page.version !== first.version) return null;
      entries.push(...page.entries);
      cursor = page.next_cursor;
    } while (cursor !== null);
    return { version: first.version, format: first.format, entries };
  }

  return {
    async load() {
      for (let attempt = 0; attempt < LOAD_ATTEMPTS; attempt++) {
        const saved = await loadOnce();
        if (saved !== null) return saved;
      }
      throw new WorkflowProgressOwnershipLostError();
    },
    async commit(changes: WorkflowProgressCommit) {
      const body = JSON.stringify({
        commit_id: crypto.randomUUID(),
        base_version: changes.baseVersion,
        format: changes.format,
        put: changes.put,
        delete: changes.delete,
      });
      const bytes = new TextEncoder().encode(body).byteLength;
      if (bytes > REQUEST_LIMIT_BYTES) throw tooLarge(changes, bytes);
      const answer = await request(`${base}/commits`, body) as { version: number };
      return { version: answer.version };
    },
  };
}
