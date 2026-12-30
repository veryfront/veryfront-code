import denoConfig from "#deno-config" with { type: "json" };
import { getEnv } from "#veryfront/platform/compat/process/env.ts";
import { VERSION } from "./version-constant.ts";
export { VERSION } from "./version-constant.ts";

export function normalizeVeryfrontVersion(version: string | undefined): string | undefined {
  if (!version) return undefined;
  return version.replace(/^v(?=\d)/, "");
}

function getVersionEnv(name: string): string | undefined {
  try {
    return getEnv(name);
  } catch {
    return undefined;
  }
}

export function resolveRuntimeVersion(options: {
  veryfrontVersion?: string;
  releaseVersion?: string;
  denoVersion?: string;
  fallbackVersion?: string;
} = {}): string {
  return normalizeVeryfrontVersion(options.veryfrontVersion ?? options.releaseVersion) ??
    normalizeVeryfrontVersion(options.denoVersion) ??
    options.fallbackVersion ??
    VERSION;
}

export const RUNTIME_VERSION = resolveRuntimeVersion({
  veryfrontVersion: getVersionEnv("VERYFRONT_VERSION"),
  releaseVersion: getVersionEnv("RELEASE_VERSION"),
  denoVersion: typeof denoConfig.version === "string" ? denoConfig.version : undefined,
});

/** The deployed artifact tag (OTEL_SERVICE_VERSION), or the runtime version when unset. */
export function resolveServiceVersion(
  serviceVersion: string | undefined,
  fallbackVersion: string = RUNTIME_VERSION,
): string {
  return serviceVersion?.trim() || fallbackVersion;
}

export const SERVICE_VERSION = resolveServiceVersion(getVersionEnv("OTEL_SERVICE_VERSION"));

export const SERVER_START_TIME: number = Date.now();

export interface BuildVersion {
  framework: string;
  /** Local restarts invalidate the document. Hosted replicas share zero. */
  serverStart: number;
  projectRevision?: string;
  projectUpdated?: string;
}

export function createBuildVersion(
  projectUpdated?: string,
  options?: { isLocalProject: boolean; projectRevision?: string },
): BuildVersion {
  return {
    framework: RUNTIME_VERSION,
    serverStart: options?.isLocalProject === false ? 0 : SERVER_START_TIME,
    projectRevision: options?.projectRevision,
    projectUpdated,
  };
}
