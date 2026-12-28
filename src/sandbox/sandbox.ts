/**
 * Sandbox client for isolated workspaces.
 *
 * Runs commands and manages files in temporary or persistent sandboxes.
 *
 * @module
 */

import {
  assertSandboxFilesWritten,
  hasTemporarySandboxPolicy,
  parseSandboxBackgroundCommand,
  parseSandboxBackgroundCommandOutput,
  parseSandboxCapabilities,
  parseSandboxCommandResult,
  parseSandboxDetails,
  parseSandboxEnvironment,
  parseSandboxFileList,
  parseSandboxRuntimeCheck,
  readSandboxCommandPages,
} from "./response.ts";
import {
  assertSandboxSelector,
  buildSandboxCommandOptions,
  buildSandboxCreateInput,
} from "./create-input.ts";
import { INITIALIZATION_ERROR, TIMEOUT_ERROR } from "#veryfront/errors";
import {
  createSandboxHttpError,
  readSandboxErrorBody,
  sandboxHttpErrorFromBody,
  withMissingProjectSelectorHint,
} from "./http-error.ts";
import { LazySandbox, type LazySandboxOptions } from "./lazy-sandbox.ts";
import {
  fetchSandboxUrl,
  readSandboxAuthTokenRenewal,
  resolveSandboxApiUrl,
  resolveSandboxAuthToken,
} from "./config.ts";
import {
  currentSandboxCleanupPolicy,
  readSandboxFileContent,
  sandboxCommandRequestTimeoutMs,
  sandboxSessionRoute,
  withSandboxRequestDeadline,
} from "./proxy-routes.ts";
import { readCommandStreamEvents } from "./exec-stream.ts";
import {
  addAbortSignalListenerOnce,
  getAbortSignalReason,
  isAbortSignalAborted,
  removeAbortSignalListener,
  throwIfAbortSignalAborted,
} from "#veryfront/platform/compat/abort-signal.ts";
import type {
  BackgroundCommand,
  BackgroundCommandOutput,
  CommandOptions,
  CommandResult,
  CommandStreamEvent,
  SandboxAttachment,
  SandboxCapabilities,
  SandboxCapabilitiesOptions,
  SandboxClientOptions,
  SandboxDetails,
  SandboxEnvironment,
  SandboxFileListOptions,
  SandboxFileListResult,
  SandboxLifetimeInput,
  SandboxListOptions,
  SandboxListResult,
  SandboxOptions,
  SandboxRuntimeCheck,
  SandboxWriteFilesOptions,
} from "./types.ts";
const anyAbortSignal = AbortSignal.any.bind(AbortSignal);
export { resolveSandboxApiUrl, resolveSandboxAuthToken } from "./config.ts";
export type {
  BackgroundCommand,
  BackgroundCommandHeartbeatStatus,
  BackgroundCommandOutput,
  BackgroundCommandStatus,
  CommandOptions,
  CommandResult,
  CommandStreamEvent,
  SandboxAccessScope,
  SandboxAttachment,
  SandboxCapabilities,
  SandboxCapabilitiesOptions,
  SandboxClientOptions,
  SandboxDetails,
  SandboxEnvironment,
  SandboxFileEntry,
  SandboxFileListOptions,
  SandboxFileListResult,
  SandboxLifetimeInput,
  SandboxLifetimeMode,
  SandboxListOptions,
  SandboxListResult,
  SandboxOptions,
  SandboxRuntimeCheck,
  SandboxStatus,
  SandboxWorkspaceStorage,
  SandboxWriteFilesOptions,
} from "./types.ts";

interface SandboxPrivateState {
  endpoint: string;
  sessionId: string;
  authToken: string;
  getAuthToken?: () => string;
  apiUrl: string;
  deleteOnClose: boolean;
  createdByClient: boolean;
  lifetimeUpdates: Promise<void>;
}

const sandboxPrivateStates = new WeakMap<object, SandboxPrivateState>();
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const applyIntrinsic = Reflect.apply;

function getSandboxPrivateState(sandbox: Sandbox): SandboxPrivateState {
  const state = applyIntrinsic(weakMapGet, sandboxPrivateStates, [sandbox]) as
    | SandboxPrivateState
    | undefined;
  if (!state) throw new TypeError("Sandbox private state is unavailable");
  return state;
}

function getSandboxAuthToken(sandbox: Sandbox): string {
  const state = getSandboxPrivateState(sandbox);
  return state.getAuthToken
    ? applyIntrinsic(state.getAuthToken, undefined, []) as string
    : state.authToken;
}

/** Client for isolated coding workspaces with command execution and file I/O. */
export class Sandbox {
  private constructor(
    endpoint: string,
    sessionId: string,
    authToken: string,
    apiUrl: string,
    deleteOnClose = true,
    createdByClient = false,
    getAuthToken?: () => string,
  ) {
    applyIntrinsic(weakMapSet, sandboxPrivateStates, [this, {
      endpoint,
      sessionId,
      authToken,
      getAuthToken,
      apiUrl,
      deleteOnClose,
      createdByClient,
      lifetimeUpdates: Promise.resolve(),
    }]);
  }

  /** Create an isolated sandbox. */
  static async create(options: SandboxOptions = {}): Promise<Sandbox> {
    const apiUrl = resolveSandboxApiUrl(options);
    const authToken = resolveSandboxAuthToken(options);
    const renewAuthToken = readSandboxAuthTokenRenewal(options);

    const res = await fetchSandboxUrl(`${apiUrl}/sandboxes`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildSandboxCreateInput(options)),
      signal: options.signal,
    });

    if (!res.ok) {
      throw withMissingProjectSelectorHint(
        await createSandboxHttpError(res, "Failed to create sandbox"),
        options,
      );
    }

    const created = await res.json();
    const { id, endpoint } = created;
    let session: Record<string, unknown>;
    try {
      options.onCreated?.(id);
      session = created.status === "running" ? created : await Sandbox.#waitForReady(
        apiUrl,
        id,
        authToken,
        renewAuthToken,
        options.signal,
      );
    } catch (error) {
      try {
        await withSandboxRequestDeadline(1000, async (signal) => {
          await fetchSandboxUrl(`${apiUrl}/sandboxes/${encodeURIComponent(id)}`, {
            method: "DELETE",
            signal,
            headers: {
              Authorization: `Bearer ${renewAuthToken?.() ?? authToken}`,
            },
          });
        });
      } catch { /* Preserve the provisioning or cancellation failure. */ }
      throw error;
    }

    return new Sandbox(
      typeof session.endpoint === "string" ? session.endpoint : endpoint,
      id,
      authToken,
      apiUrl,
      options.ttlMode !== "always_on" && hasTemporarySandboxPolicy(session),
      true,
      renewAuthToken,
    );
  }

  /** Connect to an existing sandbox. Closing this client leaves the sandbox available. */
  static async get(id: string, options: SandboxClientOptions = {}): Promise<Sandbox> {
    const apiUrl = resolveSandboxApiUrl(options);
    const authToken = resolveSandboxAuthToken(options);

    const res = await fetchSandboxUrl(`${apiUrl}/sandboxes/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });

    if (!res.ok) {
      throw await createSandboxHttpError(res, "Failed to get sandbox");
    }

    const { endpoint } = await res.json();
    return new Sandbox(
      endpoint,
      id,
      authToken,
      apiUrl,
      false,
      false,
      readSandboxAuthTokenRenewal(options),
    );
  }

  /** Attach to an existing sandbox. Closing detaches; use delete() to remove it. */
  static attach(attachment: SandboxAttachment): Sandbox {
    const apiUrl = resolveSandboxApiUrl(attachment);
    const authToken = resolveSandboxAuthToken(attachment);
    return new Sandbox(
      attachment.endpoint,
      attachment.id,
      authToken,
      apiUrl,
      false,
      false,
      readSandboxAuthTokenRenewal(attachment),
    );
  }

  /** Get platform features or selected-project creation eligibility. Creation rechecks capacity. */
  static async capabilities(
    options: SandboxCapabilitiesOptions = {},
  ): Promise<SandboxCapabilities> {
    assertSandboxSelector(options.projectReference, "projectReference");
    const query = new URLSearchParams();
    if (options.projectReference !== undefined) {
      query.set("project_reference", options.projectReference);
    }
    const path = `/sandboxes/capabilities${query.size ? `?${query}` : ""}`;
    return parseSandboxCapabilities(
      await requestSandboxControlPlane(
        resolveSandboxApiUrl(options),
        resolveSandboxAuthToken(options),
        path,
      ),
    );
  }

  /** Check runtime health without recording activity. */
  async checkHealth(): Promise<SandboxRuntimeCheck> {
    return await this.#requestProbe("/healthz");
  }

  /** Check command readiness without recording activity. */
  async checkReadiness(): Promise<SandboxRuntimeCheck> {
    return await this.#requestProbe("/readyz");
  }

  /** Get environment variable names with redacted values. */
  async getEnvironment(): Promise<SandboxEnvironment> {
    return parseSandboxEnvironment(await this.#requestControlPlane("/environment"));
  }

  /** Read one directory page. Supply pageInfo.next as cursor for another page. */
  async listFiles(options: SandboxFileListOptions = {}): Promise<SandboxFileListResult> {
    const params = new URLSearchParams({ path: options.path ?? "/workspace" });
    if (options.cursor) params.set("cursor", options.cursor);
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    return parseSandboxFileList(await this.#requestControlPlane(`/files?${params}`));
  }

  /** Update cleanup policy without changing access or storage. */
  async updateLifetime(input: SandboxLifetimeInput): Promise<SandboxDetails> {
    const policy = buildSandboxCreateInput(input);
    const state = getSandboxPrivateState(this);
    // An always-on update can commit even if its response is lost. Preserve the workspace until a temporary policy is confirmed.
    if (policy.ttl_mode === "always_on") state.deleteOnClose = false;
    const update = state.lifetimeUpdates.then(async () => {
      // Earlier queued responses may have restored cleanup before this update starts.
      if (policy.ttl_mode === "always_on") state.deleteOnClose = false;
      const details = parseSandboxDetails(
        await this.#requestControlPlane("", {
          method: "PATCH",
          body: JSON.stringify({
            ttl_mode: policy.ttl_mode,
            ...(policy.ttl_hours !== undefined ? { ttl_hours: policy.ttl_hours } : {}),
          }),
        }),
      );
      state.deleteOnClose = state.createdByClient && details.workspaceStorage !== "persistent" &&
        details.ttlMode !== "always_on";
      return details;
    });
    // Keep later updates usable after failure; the caller receives the original rejection.
    state.lifetimeUpdates = update.then(() => undefined, () => undefined);
    return await update;
  }

  #requestControlPlane(path: string, init?: RequestInit): Promise<unknown> {
    const state = getSandboxPrivateState(this);
    return requestSandboxControlPlane(
      state.apiUrl,
      getSandboxAuthToken(this),
      `/sandboxes/${encodeURIComponent(state.sessionId)}${path}`,
      init,
    );
  }

  #requestProbe(path: "/healthz" | "/readyz"): Promise<SandboxRuntimeCheck> {
    const state = getSandboxPrivateState(this);
    return requestSandboxProbe(
      state.apiUrl,
      getSandboxAuthToken(this),
      `/sandboxes/${encodeURIComponent(state.sessionId)}${path}`,
    );
  }

  /** List sandboxes with optional pagination. */
  static async list(options: SandboxListOptions = {}): Promise<SandboxListResult> {
    assertSandboxSelector(options.projectReference, "projectReference");
    const apiUrl = resolveSandboxApiUrl(options);
    const authToken = resolveSandboxAuthToken(options);

    const params = new URLSearchParams();
    const projectReference = options.projectReference;
    if (projectReference) params.set("project_reference", projectReference);
    if (options.accessScope) params.set("access_scope", options.accessScope);
    if (options.sortBy) params.set("sort_by", options.sortBy);
    if (options.sortOrder) params.set("sort_order", options.sortOrder);
    if (options.cursor) params.set("cursor", options.cursor);
    if (options.limit !== undefined) params.set("limit", String(options.limit));

    const query = params.toString();
    const url = `${apiUrl}/sandboxes${query ? `?${query}` : ""}`;

    const res = await fetchSandboxUrl(url, {
      headers: { Authorization: `Bearer ${authToken}` },
    });

    if (!res.ok) {
      throw await createSandboxHttpError(res, "Failed to list sandboxes");
    }

    const json = await res.json();

    return {
      data: json.data.map(parseSandboxDetails),
      pageInfo: {
        self: json.page_info?.self ?? null,
        first: null,
        next: json.page_info?.next ?? null,
        prev: json.page_info?.prev ?? null,
      },
    };
  }

  static async #waitForReady(
    apiUrl: string,
    id: string,
    authToken: string,
    getAuthToken?: () => string,
    signal?: AbortSignal,
    maxWaitMs = 60_000,
    pollIntervalMs = 2_000,
  ): Promise<Record<string, unknown>> {
    return await waitForSandboxReadyRecord({
      apiUrl,
      id,
      authToken,
      getAuthToken,
      signal,
      maxWaitMs,
      pollIntervalMs,
    });
  }

  /** Create a client that provisions its sandbox when first used. */
  static createLazy(options: LazySandboxOptions = {}): LazySandbox {
    return new LazySandbox(options);
  }

  /** Execute a bash command in the sandbox and return buffered result. */
  async runCommand(command: string, options?: CommandOptions): Promise<CommandResult> {
    return await withSandboxRequestDeadline(
      sandboxCommandRequestTimeoutMs(options),
      async (signal) =>
        parseSandboxCommandResult(
          await this.#requestControlPlane("/commands/run", {
            method: "POST",
            signal: options?.signal && signal
              ? anyAbortSignal([options.signal, signal])
              : options?.signal ?? signal,
            body: JSON.stringify({ command, ...buildSandboxCommandOptions(options) }),
          }),
        ),
    );
  }

  /** Execute a bash command with streaming output (NDJSON). */
  async *streamCommand(
    command: string,
    options?: CommandOptions,
  ): AsyncGenerator<CommandStreamEvent> {
    const res = await fetchSandboxUrl(
      sandboxSessionRoute(
        getSandboxPrivateState(this).apiUrl,
        getSandboxPrivateState(this).sessionId,
        "/commands/stream",
      ),
      {
        method: "POST",
        signal: options?.signal,
        headers: {
          Authorization: `Bearer ${getSandboxAuthToken(this)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ command, ...buildSandboxCommandOptions(options) }),
      },
    );

    if (!res.ok) {
      throw await createSandboxHttpError(res, "Exec failed");
    }

    if (!res.body) {
      throw new Error("Exec response has no body");
    }
    yield* readCommandStreamEvents(res.body, options?.signal);
  }

  /** Read a file from the sandbox workspace. */
  async readFile(path: string): Promise<string> {
    const res = await fetchSandboxUrl(
      sandboxSessionRoute(
        getSandboxPrivateState(this).apiUrl,
        getSandboxPrivateState(this).sessionId,
        `/file?path=${encodeURIComponent(path)}`,
      ),
      {
        headers: { Authorization: `Bearer ${getSandboxAuthToken(this)}` },
      },
    );

    if (!res.ok) {
      throw await createSandboxHttpError(res, "Read file failed");
    }

    return await readSandboxFileContent(res);
  }

  /** Write files to the sandbox workspace. */
  async writeFiles(
    files: Array<{ path: string; content: string }>,
    options?: SandboxWriteFilesOptions,
  ): Promise<void> {
    const state = getSandboxPrivateState(this);
    const res = await fetchSandboxUrl(
      sandboxSessionRoute(state.apiUrl, state.sessionId, "/files"),
      {
        method: "POST",
        signal: options?.signal,
        headers: {
          Authorization: `Bearer ${getSandboxAuthToken(this)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ files }),
      },
    );

    if (!res.ok) {
      throw await createSandboxHttpError(res, "Write files failed");
    }
    assertSandboxFilesWritten(await res.json(), files.map((file) => file.path));
  }

  /** Start an async background command in the sandbox. */
  async startBackgroundCommand(
    command: string,
    options?: CommandOptions,
  ): Promise<BackgroundCommand> {
    const res = await fetchSandboxUrl(
      sandboxSessionRoute(
        getSandboxPrivateState(this).apiUrl,
        getSandboxPrivateState(this).sessionId,
        "/commands",
      ),
      {
        method: "POST",
        signal: options?.signal,
        headers: {
          Authorization: `Bearer ${getSandboxAuthToken(this)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ command, ...buildSandboxCommandOptions(options) }),
      },
    );

    if (!res.ok) {
      throw await createSandboxHttpError(res, "Start background command failed");
    }

    return Sandbox.mapBackgroundCommand(await res.json());
  }

  /** Get the status of an async background command. */
  async getBackgroundCommand(commandId: string): Promise<BackgroundCommand> {
    const res = await fetchSandboxUrl(
      sandboxSessionRoute(
        getSandboxPrivateState(this).apiUrl,
        getSandboxPrivateState(this).sessionId,
        `/commands/${encodeURIComponent(commandId)}`,
      ),
      {
        headers: { Authorization: `Bearer ${getSandboxAuthToken(this)}` },
      },
    );

    if (!res.ok) {
      throw await createSandboxHttpError(res, "Get background command failed");
    }

    return Sandbox.mapBackgroundCommand(await res.json());
  }

  /** Get the output of an async background command. */
  async getBackgroundCommandOutput(commandId: string): Promise<BackgroundCommandOutput> {
    const res = await fetchSandboxUrl(
      sandboxSessionRoute(
        getSandboxPrivateState(this).apiUrl,
        getSandboxPrivateState(this).sessionId,
        `/commands/${encodeURIComponent(commandId)}/output`,
      ),
      {
        headers: { Authorization: `Bearer ${getSandboxAuthToken(this)}` },
      },
    );

    if (!res.ok) {
      throw await createSandboxHttpError(res, "Get background command output failed");
    }

    const json = await res.json();
    return parseSandboxBackgroundCommandOutput(json);
  }

  /** List all background commands in the sandbox. */
  async listBackgroundCommands(): Promise<BackgroundCommand[]> {
    const commands = await readSandboxCommandPages(async (cursor) => {
      const state = getSandboxPrivateState(this);
      const path = `/commands${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`;
      const response = await fetchSandboxUrl(
        sandboxSessionRoute(state.apiUrl, state.sessionId, path),
        { headers: { Authorization: `Bearer ${getSandboxAuthToken(this)}` } },
      );
      if (!response.ok) {
        throw await createSandboxHttpError(response, "List background commands failed");
      }
      return response.json();
    });
    return commands.map((command) => Sandbox.mapBackgroundCommand(command));
  }

  /** Cancel an async background command. */
  async cancelBackgroundCommand(
    commandId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<BackgroundCommand> {
    const res = await fetchSandboxUrl(
      sandboxSessionRoute(
        getSandboxPrivateState(this).apiUrl,
        getSandboxPrivateState(this).sessionId,
        `/commands/${encodeURIComponent(commandId)}/cancel`,
      ),
      {
        method: "POST",
        signal: options.signal,
        headers: { Authorization: `Bearer ${getSandboxAuthToken(this)}` },
      },
    );

    if (!res.ok) {
      throw await createSandboxHttpError(res, "Cancel background command failed", options.signal);
    }

    return Sandbox.mapBackgroundCommand(await res.json());
  }

  private static mapBackgroundCommand(json: Record<string, unknown>): BackgroundCommand {
    return parseSandboxBackgroundCommand(json);
  }

  /** Send a heartbeat to prevent idle timeout. */
  async heartbeat(): Promise<void> {
    const res = await fetchSandboxUrl(
      `${getSandboxPrivateState(this).apiUrl}/sandboxes/${
        encodeURIComponent(getSandboxPrivateState(this).sessionId)
      }/heartbeat`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${getSandboxAuthToken(this)}` },
      },
    );

    if (!res.ok) {
      throw await createSandboxHttpError(res, "Sandbox heartbeat failed");
    }
  }

  /** Close this client. Persistent and always-on workspaces remain available. */
  async close(options: { signal?: AbortSignal } = {}): Promise<void> {
    const state = getSandboxPrivateState(this);
    let updates: Promise<void>;
    do {
      updates = state.lifetimeUpdates;
      await updates;
    } while (updates !== state.lifetimeUpdates);
    if (!state.deleteOnClose) return;
    const policy = await currentSandboxCleanupPolicy({
      apiUrl: state.apiUrl,
      sessionId: state.sessionId,
      authToken: getSandboxAuthToken(this),
      signal: options.signal,
    });
    if (policy !== "temporary") {
      state.deleteOnClose = false;
      if (policy === "unavailable") state.createdByClient = false;
      return;
    }
    // A local always-on update may have started while the policy request was pending.
    if (state.deleteOnClose) await this.#deleteWorkspace(options, true);
  }

  /** Delete the sandbox and its workspace files. */
  async delete(options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.#deleteWorkspace(options, false);
  }

  async #deleteWorkspace(
    options: { signal?: AbortSignal },
    allowUnavailable: boolean,
  ): Promise<void> {
    const res = await fetchSandboxUrl(
      `${getSandboxPrivateState(this).apiUrl}/sandboxes/${
        encodeURIComponent(getSandboxPrivateState(this).sessionId)
      }`,
      {
        method: "DELETE",
        signal: options.signal,
        headers: { Authorization: `Bearer ${getSandboxAuthToken(this)}` },
      },
    );

    if (!res.ok && !(allowUnavailable && res.status === 404)) {
      throw await createSandboxHttpError(res, "Delete sandbox failed", options.signal);
    }
    const state = getSandboxPrivateState(this);
    state.deleteOnClose = false;
    state.createdByClient = false;
  }

  /** Get the sandbox ID. */
  get id(): string {
    return getSandboxPrivateState(this).sessionId;
  }

  /** Get the sandbox endpoint URL. */
  get url(): string {
    return getSandboxPrivateState(this).endpoint;
  }
}

export async function waitForSandboxReady(input: {
  apiUrl: string;
  id: string;
  authToken: string;
  maxWaitMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}): Promise<void> {
  await waitForSandboxReadyRecord(input);
}

async function waitForSandboxReadyRecord(
  input: Parameters<typeof waitForSandboxReady>[0] & { getAuthToken?: () => string },
): Promise<Record<string, unknown>> {
  const maxWaitMs = input.maxWaitMs ?? 60_000;
  const pollIntervalMs = input.pollIntervalMs ?? 2_000;
  const start = Date.now();

  while (Date.now() - start < maxWaitMs) {
    if (input.signal) throwIfAbortSignalAborted(input.signal);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(done, pollIntervalMs);
      function done() {
        clearTimeout(timer);
        if (input.signal) removeAbortSignalListener(input.signal, aborted);
        resolve();
      }
      function aborted() {
        clearTimeout(timer);
        if (input.signal) removeAbortSignalListener(input.signal, aborted);
        reject(input.signal ? getAbortSignalReason(input.signal) : undefined);
      }
      if (input.signal) {
        addAbortSignalListenerOnce(input.signal, aborted);
        if (isAbortSignalAborted(input.signal)) aborted();
      }
    });

    const res = await fetchSandboxUrl(
      `${input.apiUrl}/sandboxes/${encodeURIComponent(input.id)}`,
      {
        signal: input.signal,
        headers: {
          Authorization: `Bearer ${input.getAuthToken ? input.getAuthToken() : input.authToken}`,
        },
      },
    );

    if (!res.ok) {
      continue;
    }

    const data = await res.json();
    if (data.status === "running") return data;
    if (data.status === "error" || data.status === "deleting") {
      throw INITIALIZATION_ERROR.create({
        detail: `Sandbox failed to start: status=${data.status}`,
      });
    }
  }

  throw TIMEOUT_ERROR.create({ detail: "Sandbox did not become ready within timeout" });
}

async function requestSandboxControlPlane(
  apiUrl: string,
  authToken: string,
  path: string,
  init?: RequestInit,
): Promise<unknown> {
  const response = await fetchSandboxUrl(`${apiUrl}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${authToken}`,
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (!response.ok) {
    throw await createSandboxHttpError(response, "Sandbox request failed", init?.signal);
  }
  return response.json();
}

/**
 * A probe reports "not ready" as a result, not as a transport failure. A not-ready sandbox is
 * answered with 503 carrying the same typed probe body, so the body decides before the status
 * does. A 503 carrying anything else -- a Problem JSON from an unreachable runtime, an error
 * page -- is still a transport failure, and so is every other error status.
 */
async function requestSandboxProbe(
  apiUrl: string,
  authToken: string,
  path: string,
): Promise<SandboxRuntimeCheck> {
  const response = await fetchSandboxUrl(`${apiUrl}${path}`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  if (response.ok) return parseSandboxRuntimeCheck(await response.json());
  // One bounded read serves both outcomes, so a stalling or oversized error body stays bounded.
  const body = await readSandboxErrorBody(response);
  if (response.status === 503 && "text" in body && !body.truncated) {
    const check = decodeSandboxRuntimeCheck(body.text);
    if (check) return check;
  }
  throw sandboxHttpErrorFromBody(response.status, "Sandbox request failed", body);
}

/** Decode a typed probe body, or report none when the payload is not one. */
function decodeSandboxRuntimeCheck(text: string): SandboxRuntimeCheck | undefined {
  try {
    return parseSandboxRuntimeCheck(JSON.parse(text));
  } catch {
    /* expected: a 503 without a probe body is a transport failure, not a readiness result */
    return undefined;
  }
}
