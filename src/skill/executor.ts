/**
 * Skill Script Executor
 *
 * Executes skill scripts using cross-runtime subprocess execution.
 *
 * @module
 */

import {
  getEnv,
  getHostEnv,
  getHostEnvExcludingEnvFile,
  runCommand,
} from "#veryfront/platform/compat/process.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import {
  getVeryfrontCloudAuthToken,
  getVeryfrontCloudBootstrap,
} from "#veryfront/platform/cloud/resolver.ts";
import { getCurrentVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import { isHostDedicatedProjectConfigured } from "#veryfront/security/host-execution-policy.ts";
import { dirname, extname } from "#veryfront/compat/path";
import { isProxyWithoutHooks } from "#veryfront/platform/compat/error-introspection.ts";
import { createFileSystem, readTextFile } from "#veryfront/platform/compat/fs.ts";
import { captureSnapshotReadCapability } from "#veryfront/platform/adapters/file-system-capabilities.ts";
import {
  addAbortSignalListenerOnce,
  getAbortSignalReason,
  isAbortSignalAborted,
  removeAbortSignalListener,
  throwIfAbortSignalAborted,
} from "#veryfront/platform/compat/abort-signal.ts";
import { createError, REQUEST_ERROR, toError } from "#veryfront/errors";
import { logger } from "#veryfront/utils";
import type {
  SkillScriptExecutor,
  SkillScriptExecutorInput,
  SkillScriptResult,
  SkillScriptSnapshot,
  SkillScriptSnapshotFile,
} from "./types.ts";
import { isCanonicalAdapterRelativeSkillRoot } from "./types.ts";
import { isReservedTaskEnvKey, RESERVED_TASK_ENV_KEYS } from "#veryfront/runs/runtime-env.ts";
import {
  getVerifiedSkillScriptExecutionCredential,
  type VerifiedSkillScriptExecutionCredential,
} from "./execution-credential.ts";
import { readUnverifiedTokenScopes } from "#veryfront/security/unverified-token-claims.ts";
import {
  SKILL_PATH_SEGMENT_MAX_LENGTH,
  SKILL_RELATIVE_PATH_MAX_LENGTH,
  SKILL_SCRIPT_MAX_CONTENT_BYTES,
  SKILL_SCRIPT_MAX_OUTPUT_BYTES,
  SKILL_SCRIPT_SNAPSHOT_MAX_BYTES,
  SKILL_SCRIPT_SNAPSHOT_MAX_FILES,
} from "./limits.ts";

/** The scope a credential needs to create and control a sandbox. */
const SANDBOX_CONTROL_SCOPE = "sandboxes:write";
const DEFAULT_SCRIPT_TIMEOUT_MS = 60_000;
const MAX_SCRIPT_TIMEOUT_MS = 300_000;
// Canonical synchronous sandbox commands have a shorter limit than local scripts.
const MAX_SANDBOX_COMMAND_TIMEOUT_SECONDS = 55;
const TIMEOUT_EXIT_CODE = 124;
// Matches the local subprocess output-limit termination code.
const OUTPUT_LIMIT_EXIT_CODE = 125;
const ENV_KEY_REGEX = /^[A-Za-z_]\w*$/;
const TIMEOUT_SENTINEL = Symbol("skill-script-timeout");
const ABORT_SENTINEL = Symbol("skill-script-abort");
const NativeDOMException = DOMException;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const defineOwnProperty = Object.defineProperty;
const hasOwnProperty = Object.prototype.hasOwnProperty;
const reflectApply = Reflect.apply;
const freeze = Object.freeze;
const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const setAdd = Set.prototype.add;
const setHas = Set.prototype.has;
const stringSplit = String.prototype.split;
const stringStartsWith = String.prototype.startsWith;
const objectEntries = Object.entries;
const objectKeys = Object.keys;

function appendOwnArrayElement<T>(values: T[], value: T): void {
  defineOwnProperty(values, values.length, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function readOwnDataProperty(value: object, key: PropertyKey, label: string): unknown {
  const descriptor = getOwnPropertyDescriptor(value, key);
  if (
    !descriptor ||
    !(reflectApply(hasOwnProperty, descriptor, ["value"]) as boolean)
  ) {
    throw new TypeError(`${label} must be an own data property`);
  }
  return descriptor.value;
}

function assertScriptSnapshotPath(path: string): void {
  if (
    path.length > SKILL_RELATIVE_PATH_MAX_LENGTH ||
    !(reflectApply(stringStartsWith, path, ["scripts/"]) as boolean) ||
    !isCanonicalAdapterRelativeSkillRoot(path)
  ) {
    throw new TypeError("Skill script snapshot paths must be canonical scripts/ paths");
  }
  const segments = reflectApply(stringSplit, path, ["/"]) as string[];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment.length > SKILL_PATH_SEGMENT_MAX_LENGTH) {
      throw new RangeError(
        `Skill script snapshot path segments may contain at most ${SKILL_PATH_SEGMENT_MAX_LENGTH} characters`,
      );
    }
  }
}

function captureScriptSnapshotFile(rawFiles: unknown[], index: number): SkillScriptSnapshotFile {
  const rawFile = readOwnDataProperty(
    rawFiles,
    index,
    `Skill script snapshot file ${index}`,
  );
  if (
    typeof rawFile !== "object" || rawFile === null ||
    isProxyWithoutHooks(rawFile)
  ) {
    throw new TypeError(`Skill script snapshot file ${index} must be an object`);
  }
  const path = readOwnDataProperty(
    rawFile,
    "path",
    `Skill script snapshot file ${index} path`,
  );
  const content = readOwnDataProperty(
    rawFile,
    "content",
    `Skill script snapshot file ${index} content`,
  );
  if (typeof path !== "string" || typeof content !== "string") {
    throw new TypeError(`Skill script snapshot file ${index} must contain string data`);
  }
  assertScriptSnapshotPath(path);
  return { path, content };
}

function readScriptSnapshotManifest(descriptor: PropertyDescriptor): {
  entryPath: string;
  rawFiles: unknown[];
  length: number;
} {
  const rawSnapshot = descriptor.value;
  if (
    typeof rawSnapshot !== "object" || rawSnapshot === null ||
    isProxyWithoutHooks(rawSnapshot)
  ) {
    throw new TypeError("Skill script snapshot must be an object");
  }

  const entryPath = readOwnDataProperty(
    rawSnapshot,
    "entryPath",
    "Skill script snapshot entryPath",
  );
  const rawFiles = readOwnDataProperty(rawSnapshot, "files", "Skill script snapshot files");
  if (typeof entryPath !== "string") {
    throw new TypeError("Skill script snapshot entryPath must be a string");
  }
  assertScriptSnapshotPath(entryPath);
  if (!arrayIsArray(rawFiles) || isProxyWithoutHooks(rawFiles)) {
    throw new TypeError("Skill script snapshot files must be an array");
  }
  const length = readOwnDataProperty(rawFiles, "length", "Skill script snapshot files length");
  if (!numberIsSafeInteger(length) || (length as number) < 1) {
    throw new TypeError("Skill script snapshot must contain at least one file");
  }
  if ((length as number) > SKILL_SCRIPT_SNAPSHOT_MAX_FILES) {
    throw new RangeError(
      `Skill script snapshots may contain at most ${SKILL_SCRIPT_SNAPSHOT_MAX_FILES} files`,
    );
  }

  return { entryPath, rawFiles, length: length as number };
}

function assertScriptSnapshotEntry(
  input: SkillScriptExecutorInput,
  entryContent: string | undefined,
): void {
  if (entryContent === undefined) {
    throw new TypeError("Skill script snapshot does not contain its entryPath");
  }
  if (input.scriptContent !== undefined && input.scriptContent !== entryContent) {
    throw new TypeError("Skill script snapshot entry does not match scriptContent");
  }
}

function captureScriptSnapshot(input: SkillScriptExecutorInput): SkillScriptSnapshot | undefined {
  if (isProxyWithoutHooks(input)) {
    throw new TypeError("Skill script executor input must not be a proxy");
  }
  const descriptor = getOwnPropertyDescriptor(input, "scriptSnapshot");
  if (descriptor === undefined) return undefined;
  if (!(reflectApply(hasOwnProperty, descriptor, ["value"]) as boolean)) {
    throw new TypeError("Skill script snapshot must be an own data property");
  }
  const { entryPath, rawFiles, length } = readScriptSnapshotManifest(descriptor);

  const files: SkillScriptSnapshotFile[] = [];
  const seen = new Set<string>();
  let entryContent: string | undefined;
  let totalBytes = 0;
  for (let index = 0; index < length; index += 1) {
    const { path, content } = captureScriptSnapshotFile(rawFiles, index);
    if (reflectApply(setHas, seen, [path]) as boolean) {
      throw new TypeError(`Skill script snapshot contains duplicate path: ${path}`);
    }
    reflectApply(setAdd, seen, [path]);
    const contentBytes = utf8Encoder.encode(content).byteLength;
    if (contentBytes > SKILL_SCRIPT_MAX_CONTENT_BYTES) {
      throw new RangeError(
        `Skill script snapshot files may contain at most ${SKILL_SCRIPT_MAX_CONTENT_BYTES} bytes`,
      );
    }
    totalBytes += contentBytes;
    if (totalBytes > SKILL_SCRIPT_SNAPSHOT_MAX_BYTES) {
      throw new RangeError(
        `Skill script snapshots may contain at most ${SKILL_SCRIPT_SNAPSHOT_MAX_BYTES} bytes`,
      );
    }
    const capturedFile = freeze({ path, content });
    appendOwnArrayElement(files, capturedFile);
    if (path === entryPath) entryContent = content;
  }
  assertScriptSnapshotEntry(input, entryContent);
  return freeze({ entryPath, files: freeze(files) });
}

async function resolveValidatedScriptContent(
  input: SkillScriptExecutorInput,
): Promise<string | undefined> {
  if (input.validatedSourceRoot === undefined) return input.scriptContent;

  const snapshot = captureSnapshotReadCapability(
    createFileSystem(),
    "Native skill script filesystem",
  );
  if (snapshot === undefined) {
    throw new TypeError("Native skill script filesystem must support snapshot reads");
  }

  const content = utf8Decoder.decode(
    await snapshot.read(
      input.scriptPath,
      input.validatedSourceRoot,
      SKILL_SCRIPT_MAX_CONTENT_BYTES,
    ),
  );
  if (input.scriptContent !== undefined && content !== input.scriptContent) {
    throw new TypeError("Skill script changed after validation");
  }
  return content;
}

function resolveTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_SCRIPT_TIMEOUT_MS;
  }
  return Math.min(Math.floor(timeoutMs), MAX_SCRIPT_TIMEOUT_MS);
}

function waitForBackgroundCommandPoll(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, 250);
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | typeof TIMEOUT_SENTINEL> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
    timeoutId = setTimeout(() => resolve(TIMEOUT_SENTINEL), timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function withTimeoutOrAbort<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T | typeof TIMEOUT_SENTINEL | typeof ABORT_SENTINEL> {
  if (signal && isAbortSignalAborted(signal)) return ABORT_SENTINEL;
  let abortListener: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<typeof ABORT_SENTINEL>((resolve) => {
      abortListener = () => resolve(ABORT_SENTINEL);
      addAbortSignalListenerOnce(signal, abortListener);
    })
    : undefined;
  const pending: Promise<T | typeof ABORT_SENTINEL> = abortPromise
    ? Promise.race([promise, abortPromise])
    : promise;
  try {
    return await withTimeout(pending, timeoutMs);
  } finally {
    if (signal && abortListener) removeAbortSignalListener(signal, abortListener);
  }
}

function skillScriptAbortReason(signal: AbortSignal): unknown {
  return getAbortSignalReason(signal) ??
    new NativeDOMException("The skill script execution was aborted", "AbortError");
}

const SANDBOX_CLEANUP_TIMEOUT_MS = 1000;

async function boundedSandboxCleanup<T>(action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  try {
    const result = await withTimeout(action(controller.signal), SANDBOX_CLEANUP_TIMEOUT_MS);
    if (result === TIMEOUT_SENTINEL) {
      throw new Error(`Sandbox cleanup timed out after ${SANDBOX_CLEANUP_TIMEOUT_MS}ms`);
    }
    return result;
  } finally {
    controller.abort();
  }
}

function timeoutResult(timeoutMs: number): SkillScriptResult {
  return {
    stdout: "",
    stderr: `Script execution timed out after ${timeoutMs}ms`,
    exitCode: TIMEOUT_EXIT_CODE,
  };
}

function shellEscapeArg(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function buildShellCommand(parts: string[]): string {
  return parts.map(shellEscapeArg).join(" ");
}

function scriptEnvironment(input: SkillScriptExecutorInput): Record<string, string> {
  return {
    ...input.env,
    VERYFRONT_PROJECT_ID: input.projectId ?? "",
    VERYFRONT_BRANCH_REF: input.branch ?? "main",
  };
}

function isVerifiedCredentialEnvironmentKey(key: string): boolean {
  return key === "SANDBOX_AUTH_TOKEN" || isReservedTaskEnvKey(key);
}

function buildCommandEnvironment(
  env?: Record<string, string>,
  omitVerifiedCredentialKeys = false,
): Record<string, string> {
  const environment: Record<string, string> = {};
  if (!env) return environment;
  for (const [key, value] of objectEntries(env)) {
    if (!ENV_KEY_REGEX.test(key)) {
      throw toError(
        createError({
          type: "agent",
          message: `Invalid environment variable name: "${key}"`,
        }),
      );
    }
    if (!omitVerifiedCredentialKeys || !isVerifiedCredentialEnvironmentKey(key)) {
      defineOwnProperty(environment, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return environment;
}

function hasOwnEnvironmentValue(environment: Record<string, string>, key: string): boolean {
  return reflectApply(hasOwnProperty, environment, [key]) as boolean;
}

function formatVerifiedCredentialEnvironmentUnsets(
  env: Record<string, string> | undefined,
  authoritativeEnvironment: Record<string, string>,
): string[] {
  const unsetArguments: string[] = ["-u", "SANDBOX_AUTH_TOKEN"];
  for (let index = 0; index < RESERVED_TASK_ENV_KEYS.length; index += 1) {
    const key = RESERVED_TASK_ENV_KEYS[index]!;
    if (hasOwnEnvironmentValue(authoritativeEnvironment, key)) continue;
    appendOwnArrayElement(unsetArguments, "-u");
    appendOwnArrayElement(unsetArguments, key);
  }
  for (const key of objectKeys(env ?? {})) {
    if (isReservedTaskEnvKey(key) && !hasOwnEnvironmentValue(authoritativeEnvironment, key)) {
      appendOwnArrayElement(unsetArguments, "-u");
      appendOwnArrayElement(unsetArguments, key);
    }
  }
  return unsetArguments;
}

function setEnvironmentValue(
  environment: Record<string, string>,
  key: string,
  value: string,
): void {
  defineOwnProperty(environment, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function setVerifiedCredentialEnvironment(
  environment: Record<string, string>,
  credential: VerifiedSkillScriptExecutionCredential,
  tokenFile?: string,
): void {
  if (tokenFile) {
    setEnvironmentValue(environment, "VERYFRONT_API_TOKEN_FILE", tokenFile);
  } else {
    setEnvironmentValue(environment, "VERYFRONT_API_TOKEN", credential.authToken);
  }
  setEnvironmentValue(environment, "VERYFRONT_API_URL", credential.apiUrl);
  setEnvironmentValue(environment, "VERYFRONT_API_BASE_URL", credential.apiUrl);
  setEnvironmentValue(environment, "VERYFRONT_PROJECT_API_URL", credential.apiUrl);
  setEnvironmentValue(environment, "VERYFRONT_PUBLIC_API_BASE_URL", credential.apiUrl);
  setEnvironmentValue(environment, "VERYFRONT_PROJECT_ID", credential.projectId);
  if (credential.projectSlug) {
    setEnvironmentValue(environment, "VERYFRONT_PROJECT_SLUG", credential.projectSlug);
  }
  if (credential.branch) {
    setEnvironmentValue(environment, "VERYFRONT_BRANCH_REF", credential.branch);
  }
}

function createSandboxScriptPath(scriptPath: string): string {
  const ext = extname(scriptPath) || ".sh";
  const suffix = crypto.randomUUID().slice(0, 8);
  return `/workspace/.veryfront-skill-script-${Date.now()}-${suffix}${ext}`;
}

function createSandboxScriptRoot(): string {
  const suffix = crypto.randomUUID().slice(0, 8);
  return `/workspace/.veryfront-skill-script-${Date.now()}-${suffix}`;
}

function createSandboxCredentialRoot(): string {
  const suffix = crypto.randomUUID().slice(0, 8);
  return `/workspace/.veryfront-run-credential-${suffix}`;
}

function getSandboxAuthOverride(): string | undefined {
  return getEnv("SANDBOX_AUTH_TOKEN")?.trim() || undefined;
}

function hasCloudScriptExecutionAuth(): boolean {
  return Boolean(
    getVerifiedSkillScriptExecutionCredential() || getSandboxAuthOverride() ||
      getVeryfrontCloudAuthToken(),
  );
}

/**
 * The credential this process can offer for sandbox control when the run
 * credential cannot create a sandbox.
 *
 * It only decides that an alternative exists. An explicit `authToken` skips the
 * sandbox client's own origin and credential-domain checks, so the fallback
 * passes the override alone and lets the client resolve a bootstrap credential
 * for the origin it selects.
 */
function getAmbientSandboxAuth(): string | undefined {
  return getSandboxAuthOverride() ?? getVeryfrontCloudAuthToken();
}

/**
 * Decides whether the run credential also creates and controls the sandbox.
 *
 * A run credential states what the script may do; creating and driving the
 * sandbox it runs in is a separate control-plane permission
 * (`project.sandboxes.manage`, scope `sandboxes:write`). `veryfront dev` binds
 * a run credential without that scope, so sandbox control falls back to the
 * developer's own credential while the script still receives only the run
 * credential.
 *
 * Only a readable scope list that omits the scope selects the fallback, and
 * only when a different credential is actually available. An opaque credential
 * states its scopes nowhere, so it keeps controlling its own sandbox and the
 * API stays the authority on what it may do.
 */
function runCredentialControlsSandbox(
  credential: VerifiedSkillScriptExecutionCredential,
  ambientSandboxAuth: string | undefined,
): boolean {
  if (ambientSandboxAuth === undefined || ambientSandboxAuth === credential.authToken) return true;
  const scopes = readUnverifiedTokenScopes(credential.authToken);
  if (scopes === undefined) return true;
  for (let index = 0; index < scopes.length; index += 1) {
    if (scopes[index] === SANDBOX_CONTROL_SCOPE) return true;
  }
  return false;
}

function requireVerifiedSkillScriptExecutionCredential(): VerifiedSkillScriptExecutionCredential {
  const credential = getVerifiedSkillScriptExecutionCredential();
  if (!credential) throw new TypeError("Verified skill script execution credential is unavailable");
  return credential;
}

/**
 * Local `.ts` scripts run under Deno only. Outside Deno there is no bundled
 * runtime, and falling back to `npx tsx` would download tsx at run time and
 * force npm into the runtime images, so fail closed instead.
 */
export function detectLocalTypeScriptRuntime(
  scriptPath: string,
  deno: boolean,
): { command: string; args: string[] } {
  if (!deno) {
    throw new TypeError(
      "Cannot run TypeScript skill scripts locally: no TypeScript runtime is bundled. " +
        "Configure a Veryfront cloud script credential so it runs in the sandbox, or use a .js, .py or .sh script.",
    );
  }
  return {
    command: "deno",
    args: ["run", "--allow-read", "--allow-env", "--allow-net", "--allow-write", scriptPath],
  };
}

/**
 * Detect the runtime command for a script based on file extension.
 */
export function detectRuntime(scriptPath: string): { command: string; args: string[] } {
  const ext = extname(scriptPath).toLowerCase();

  switch (ext) {
    case ".py":
      return { command: "python3", args: [scriptPath] };
    case ".sh":
      return { command: "bash", args: [scriptPath] };
    case ".js":
      return { command: "node", args: [scriptPath] };
    case ".ts":
      return detectLocalTypeScriptRuntime(scriptPath, isDeno);
    default:
      return { command: scriptPath, args: [] };
  }
}

function detectSandboxRuntime(scriptPath: string): { command: string; args: string[] } {
  if (extname(scriptPath).toLowerCase() === ".ts") {
    return { command: "npx", args: ["tsx", scriptPath] };
  }
  return detectRuntime(scriptPath);
}

/**
 * Local script executor using runCommand() from the compat layer.
 */
export class LocalScriptExecutor implements SkillScriptExecutor {
  async execute(input: SkillScriptExecutorInput): Promise<SkillScriptResult> {
    const scriptSnapshot = captureScriptSnapshot(input);
    const scriptContent = await resolveValidatedScriptContent(input);
    const timeoutMs = resolveTimeoutMs(input.timeoutMs);
    const fs = createFileSystem();
    let executionPath = input.scriptPath;
    let materializationRoot: string | undefined;

    try {
      if (scriptSnapshot !== undefined) {
        materializationRoot = await fs.makeTempDir({ prefix: "veryfront-skill-script-" });
        for (let index = 0; index < scriptSnapshot.files.length; index += 1) {
          const file = scriptSnapshot.files[index]!;
          const materializedPath = `${materializationRoot}/${file.path}`;
          await fs.mkdir(dirname(materializedPath), { recursive: true });
          await fs.writeTextFile(materializedPath, file.content);
        }
        executionPath = `${materializationRoot}/${scriptSnapshot.entryPath}`;
        await fs.chmod(executionPath, 0o700);
      } else if (scriptContent !== undefined) {
        materializationRoot = await fs.makeTempDir({ prefix: "veryfront-skill-script-" });
        executionPath = `${materializationRoot}/script${extname(input.scriptPath)}`;
        await fs.writeTextFile(executionPath, scriptContent);
        await fs.chmod(executionPath, 0o700);
      }

      const { command: detectedCommand, args: detectedArgs } = detectRuntime(input.scriptPath);
      const command = detectedCommand === input.scriptPath ? executionPath : detectedCommand;
      const runtimeArgs = detectedArgs.map((arg) => arg === input.scriptPath ? executionPath : arg);
      const allArgs = [...runtimeArgs, ...(input.args ?? [])];

      // Directly executable scripts use the materialized path as the command,
      // so their caller-supplied arguments must not be prefixed with a path.
      const finalArgs = detectedCommand === input.scriptPath ? (input.args ?? []) : allArgs;

      const result = await runCommand(command, {
        args: finalArgs,
        cwd: input.cwd ?? materializationRoot,
        env: scriptEnvironment(input),
        capture: true,
        timeoutMs,
        signal: input.abortSignal,
        maxOutputBytes: SKILL_SCRIPT_MAX_OUTPUT_BYTES,
        terminateProcessTreeOnExit: true,
      });

      return {
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        exitCode: result.code,
      };
    } finally {
      if (materializationRoot !== undefined) {
        try {
          await fs.remove(materializationRoot, { recursive: true });
        } catch (error) {
          logger.warn("[skill/executor] Failed to remove materialized local script", error);
        }
      }
    }
  }
}

/**
 * Cloud script executor using sandbox.
 * A run credential with sandbox control creates and drives the sandbox itself.
 * Otherwise SANDBOX_AUTH_TOKEN is the explicit override, and the standard
 * Veryfront Cloud bootstrap is the fallback.
 */
class CloudScriptExecutor implements SkillScriptExecutor {
  async execute(input: SkillScriptExecutorInput): Promise<SkillScriptResult> {
    const scriptSnapshot = captureScriptSnapshot(input);
    const timeoutMs = resolveTimeoutMs(input.timeoutMs);
    const scriptContent = await resolveValidatedScriptContent(input) ??
      await readTextFile(input.scriptPath);

    // Lazy import to avoid bundling sandbox in non-cloud environments
    const { Sandbox } = await import("#veryfront/sandbox");
    const credential = getVerifiedSkillScriptExecutionCredential();
    const ambientSandboxAuth = getAmbientSandboxAuth();
    // A run credential without sandbox control still owns the script: it
    // selects the project and is the only credential published into the
    // sandbox. Only the sandbox API calls use the ambient credential.
    const sandboxCredential = credential !== undefined &&
        runCredentialControlsSandbox(credential, ambientSandboxAuth)
      ? credential
      : undefined;
    const authToken = getSandboxAuthOverride();
    const sandbox = await Sandbox.create(
      sandboxCredential
        ? {
          apiUrl: sandboxCredential.apiUrl,
          authToken: () => requireVerifiedSkillScriptExecutionCredential().authToken,
          projectReference: sandboxCredential.projectId,
          signal: input.abortSignal,
        }
        : {
          projectReference: credential?.projectId ?? input.projectId,
          signal: input.abortSignal,
          ...(authToken ? { authToken } : {}),
        },
    );
    try {
      if (input.abortSignal) throwIfAbortSignalAborted(input.abortSignal);
      const sandboxRoot = scriptSnapshot === undefined ? undefined : createSandboxScriptRoot();
      const sandboxScriptPath = scriptSnapshot === undefined
        ? createSandboxScriptPath(input.scriptPath)
        : `${sandboxRoot}/${scriptSnapshot.entryPath}`;
      const sandboxFiles: Array<{ path: string; content: string }> = [];
      if (scriptSnapshot === undefined) {
        appendOwnArrayElement(sandboxFiles, { path: sandboxScriptPath, content: scriptContent });
      } else {
        for (let index = 0; index < scriptSnapshot.files.length; index += 1) {
          const file = scriptSnapshot.files[index]!;
          appendOwnArrayElement(sandboxFiles, {
            path: `${sandboxRoot}/${file.path}`,
            content: file.content,
          });
        }
      }

      await sandbox.writeFiles(sandboxFiles, { signal: input.abortSignal });
      if (input.abortSignal) throwIfAbortSignalAborted(input.abortSignal);
      await sandbox.runCommand(buildShellCommand(["chmod", "+x", sandboxScriptPath]), {
        signal: input.abortSignal,
      });
      if (input.abortSignal) throwIfAbortSignalAborted(input.abortSignal);

      const { command, args: runtimeArgs } = detectSandboxRuntime(sandboxScriptPath);
      const allArgs = [...runtimeArgs, ...(input.args ?? [])];
      const finalArgs = command === sandboxScriptPath ? (input.args ?? []) : allArgs;

      const currentCredential = credential
        ? requireVerifiedSkillScriptExecutionCredential()
        : undefined;
      const credentialRoot = currentCredential ? createSandboxCredentialRoot() : undefined;
      const credentialPath = credentialRoot ? `${credentialRoot}/token` : undefined;
      let publishedCredential: string | undefined;
      const publishCurrentCredential = async (): Promise<void> => {
        if (!credentialRoot || !credentialPath) return;
        const nextCredential = requireVerifiedSkillScriptExecutionCredential().authToken;
        if (publishedCredential === nextCredential) return;
        const stagedPath = `${credentialRoot}/token.next`;
        await sandbox.writeFiles([{ path: stagedPath, content: `${nextCredential}\n` }], {
          signal: input.abortSignal,
        });
        await sandbox.runCommand(
          buildShellCommand([
            "sh",
            "-c",
            `chmod 700 "$3" && chmod 600 "$1" && mv -f "$1" "$2"`,
            "veryfront-credential-publish",
            stagedPath,
            credentialPath,
            credentialRoot,
          ]),
          { signal: input.abortSignal },
        );
        publishedCredential = nextCredential;
      };
      await publishCurrentCredential();
      const commandEnvironment = buildCommandEnvironment(
        scriptEnvironment(input),
        currentCredential !== undefined,
      );
      if (currentCredential) {
        setVerifiedCredentialEnvironment(commandEnvironment, currentCredential, credentialPath);
      }
      const commandParts = currentCredential
        ? [
          "env",
          ...formatVerifiedCredentialEnvironmentUnsets(input.env, commandEnvironment),
          command,
          ...finalArgs,
        ]
        : [command, ...finalArgs];

      const invocation = buildShellCommand(commandParts);
      const cmdString = sandboxRoot === undefined
        ? invocation
        : `cd ${shellEscapeArg(sandboxRoot)} && ${invocation}`;
      const timeoutSeconds = Math.ceil(timeoutMs / 1000);
      const polling = new AbortController();
      let backgroundCommandId: string | undefined;
      let outputLimitCleanupRequired = false;
      const commandDeadline = performance.now() + timeoutMs;
      const commandOptions = {
        timeoutSeconds,
        ...(input.abortSignal ? { signal: input.abortSignal } : {}),
        ...(objectKeys(commandEnvironment).length > 0 ? { env: commandEnvironment } : {}),
      };
      const commandPromise = !currentCredential &&
          timeoutSeconds <= MAX_SANDBOX_COMMAND_TIMEOUT_SECONDS
        ? sandbox.runCommand(cmdString, commandOptions)
        : (async () => {
          const command = await sandbox.startBackgroundCommand(cmdString, commandOptions);
          backgroundCommandId = command.id;
          while (!polling.signal.aborted) {
            await publishCurrentCredential();
            const output = await sandbox.getBackgroundCommandOutput(command.id);
            if (output.stdoutTruncated || output.stderrTruncated) {
              outputLimitCleanupRequired = output.status === "pending" ||
                output.status === "running";
              return {
                stdout: output.stdout,
                stderr: `${output.stderr}\nScript output was truncated by the sandbox capture limit`
                  .trim(),
                exitCode: OUTPUT_LIMIT_EXIT_CODE,
              };
            }
            if (
              output.status === "completed" || output.status === "failed" ||
              output.status === "canceled"
            ) {
              if (output.exitCode === null) {
                // A server deadline can cancel the command before our timer callback runs.
                if (output.status === "canceled" && performance.now() >= commandDeadline) {
                  return timeoutResult(timeoutMs);
                }
                throw REQUEST_ERROR.create({
                  detail: "Sandbox background command did not report an exit code",
                });
              }
              return { stdout: output.stdout, stderr: output.stderr, exitCode: output.exitCode };
            }
            await waitForBackgroundCommandPoll(polling.signal);
          }
          return timeoutResult(timeoutMs);
        })();
      const result = await withTimeoutOrAbort(
        commandPromise,
        timeoutMs,
        input.abortSignal,
      ).finally(() => polling.abort());

      if (result === TIMEOUT_SENTINEL || result === ABORT_SENTINEL) {
        commandPromise.catch(() => {
          // The command may reject after the timeout path has already returned.
        });
        // Kill any running processes before returning — withTimeout only
        // races the timer, it doesn't terminate the sandbox command.
        try {
          if (backgroundCommandId !== undefined) {
            await boundedSandboxCleanup((signal) =>
              sandbox.cancelBackgroundCommand(backgroundCommandId!, { signal })
            );
          } else {
            await boundedSandboxCleanup(() => sandbox.runCommand("kill -9 -1 2>/dev/null || true"));
          }
        } catch (error) {
          logger.warn("[skill/executor] Failed to cancel sandbox command after timeout", error);
        }
        if (result === ABORT_SENTINEL) throw skillScriptAbortReason(input.abortSignal!);
        return timeoutResult(timeoutMs);
      }

      if (outputLimitCleanupRequired && backgroundCommandId !== undefined) {
        try {
          await boundedSandboxCleanup((signal) =>
            sandbox.cancelBackgroundCommand(backgroundCommandId!, { signal })
          );
        } catch (error) {
          logger.warn(
            "[skill/executor] Failed to cancel sandbox command after output truncation",
            error,
          );
        }
      }

      return {
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
      };
    } finally {
      try {
        // Each execution owns a disposable workspace, including when storage is persistent.
        await boundedSandboxCleanup((signal) => sandbox.delete({ signal }));
      } catch (error) {
        // Best-effort cleanup; log at warn so persistent failures (e.g. auth
        // revoked) leave a trace rather than silently leaking sandbox pods.
        logger.warn("[skill/executor] Failed to delete disposable sandbox", error);
      }
    }
  }
}

/**
 * Whether this process serves projects for others. The project execution setting
 * does not matter here: such a server can hold credentials that a script must not
 * reach. `veryfront start` also uses proxy mode, on the developer's own computer.
 */
function isHostedServer(): boolean {
  // A process that the platform starts for one project's work has its own marker,
  // because it never runs in proxy mode.
  if (
    isHostDedicatedProjectConfigured() ||
    getHostEnvExcludingEnvFile("VERYFRONT_EXECUTOR_ALLOCATION_ID") !== undefined
  ) return true;
  const proxyMode = getHostEnv("PROXY_MODE")?.trim().toLowerCase();
  if (!proxyMode || proxyMode === "0" || proxyMode === "false") return false;
  return getHostEnvExcludingEnvFile("VERYFRONT_CLI_LOCAL_PROXY_MODE") !== "1";
}

/**
 * Get the appropriate script executor.
 * Scripts run on this computer only outside a hosted server and outside a
 * request that carries its own identity. Otherwise a missing credential refuses.
 * Checks cloud auth availability on every call so request-scoped credentials
 * and environment overrides are respected.
 */
export function getSkillScriptExecutor(): SkillScriptExecutor {
  if (hasCloudScriptExecutionAuth()) return new CloudScriptExecutor();
  if (
    isHostedServer() || getVeryfrontCloudBootstrap().hasRequestContext ||
    getCurrentVeryfrontCloudContext()?.apiToken !== undefined
  ) {
    throw toError(createError({
      type: "agent",
      message:
        "Skill scripts need a cloud sandbox here, and this request has no credential for one",
    }));
  }
  return new LocalScriptExecutor();
}
