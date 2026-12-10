/**
 * The dependency store on an S3-compatible object store: the storage every
 * server shares.
 *
 * `putIfAbsent` is one conditional PUT (`If-None-Match: *`). The object store
 * accepts it only when the key has no object, so the first write wins without
 * a read-then-write gap. Before its first write a server checks that the
 * object store enforces the condition, and refuses to write to one that
 * does not.
 *
 * Every request has a deadline. An object store that is slow or down fails
 * the load with `dependency-unavailable` instead of holding a build open.
 *
 * @module transforms/dependency-store/object-store-backend
 */
import { guardedOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { readHttpModuleText } from "#veryfront/transforms/shared/http-module-response.ts";
import { signRequest } from "./sigv4.ts";
import { defineError, type VeryfrontError } from "#veryfront/errors/types.ts";
import {
  type DependencyStoreBackend,
  dependencyUnavailableError,
  isDependencyUnavailableError,
} from "./store.ts";

export interface ObjectStoreSettings {
  /** The object store's origin, such as `https://objects.example.com`. */
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export interface ObjectStoreBackendOptions extends ObjectStoreSettings {
  /** Largest object `get` reads. */
  readonly maxBytes: number;
  /** Deadline for one request. */
  readonly timeoutMs?: number;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly now?: () => Date;
}

/** The object store's settings are incomplete or malformed. */
export const OBJECT_STORE_CONFIGURATION_ERROR = defineError({
  slug: "dependency-store-misconfigured",
  category: "CONFIG",
  status: 500,
  title: "The dependency store's object storage settings are incomplete or malformed",
  suggestion: "Set every object storage variable of the dependency store, or none of them.",
});

function configurationError(message: string): VeryfrontError {
  return OBJECT_STORE_CONFIGURATION_ERROR.create({ message });
}

export const OBJECT_STORE_ENV = {
  endpoint: "VERYFRONT_DEPENDENCY_STORE_S3_ENDPOINT",
  region: "VERYFRONT_DEPENDENCY_STORE_S3_REGION",
  bucket: "VERYFRONT_DEPENDENCY_STORE_S3_BUCKET",
  accessKeyId: "VERYFRONT_DEPENDENCY_STORE_S3_ACCESS_KEY_ID",
  secretAccessKey: "VERYFRONT_DEPENDENCY_STORE_S3_SECRET_ACCESS_KEY",
} as const;

// Credentials pass through these, so they are taken when this module loads.
const ReflectApply = Reflect.apply;
const StringPrototypeTrim = String.prototype.trim;

const DEFAULT_TIMEOUT_MS = 10_000;
const STORE_KEY = /^[a-z0-9.-]+(?::[a-z0-9.-]+)+$/;
const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION_NAME = /^[a-z0-9-]+$/;
/** Written once per bucket, to prove the object store enforces the condition. */
const CONDITION_CHECK_KEY = "check:conditional-write";
const PUT_ATTEMPTS = 3;
const encoder = new TextEncoder();

/**
 * The settings from the host environment: null when none is set, an error
 * when only some are. A half-configured store must not fall back to local
 * storage unnoticed.
 */
export function readObjectStoreSettings(
  env: (name: string) => string | undefined,
): ObjectStoreSettings | null {
  const read = (name: string): string => {
    const value = env(name);
    return value === undefined ? "" : ReflectApply(StringPrototypeTrim, value, []) as string;
  };
  const settings: ObjectStoreSettings = {
    endpoint: read(OBJECT_STORE_ENV.endpoint),
    region: read(OBJECT_STORE_ENV.region),
    bucket: read(OBJECT_STORE_ENV.bucket),
    accessKeyId: read(OBJECT_STORE_ENV.accessKeyId),
    secretAccessKey: read(OBJECT_STORE_ENV.secretAccessKey),
  };
  const missing = Object.values(OBJECT_STORE_ENV).filter((name) => read(name) === "");
  if (missing.length === Object.keys(OBJECT_STORE_ENV).length) return null;
  if (missing.length > 0) {
    throw configurationError(
      `Dependency store object storage is partly configured. Missing: ${missing.join(", ")}`,
    );
  }
  return validateSettings(settings);
}

function validateSettings<T extends ObjectStoreSettings>(settings: T): T {
  let endpoint: URL;
  try {
    endpoint = new URL(settings.endpoint);
  } catch {
    throw configurationError(`${OBJECT_STORE_ENV.endpoint} is not a URL`);
  }
  const plainOrigin = endpoint.pathname === "/" && !endpoint.search && !endpoint.hash &&
    !endpoint.username && !endpoint.password;
  if (endpoint.protocol !== "https:" || !plainOrigin) {
    throw configurationError(
      `${OBJECT_STORE_ENV.endpoint} must be an https origin with no path`,
    );
  }
  if (!BUCKET_NAME.test(settings.bucket) || settings.bucket.includes("..")) {
    throw configurationError(`${OBJECT_STORE_ENV.bucket} is not a bucket name`);
  }
  if (!REGION_NAME.test(settings.region)) {
    throw configurationError(`${OBJECT_STORE_ENV.region} is not a region name`);
  }
  return settings;
}

export function createObjectStoreBackend(
  options: ObjectStoreBackendOptions,
): DependencyStoreBackend {
  const settings = validateSettings(options);
  const origin = new URL(settings.endpoint).origin;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());
  const send = options.fetch ??
    ((url: string, init: RequestInit) =>
      guardedOutboundFetch(url, init, {
        authorizeUrl(target: URL): void {
          if (target.origin !== origin) {
            throw dependencyUnavailableError(
              "The shared dependency store redirected a request",
            );
          }
        },
      }));

  function urlOf(key: string): URL {
    if (!STORE_KEY.test(key) || key.includes("..")) {
      throw new TypeError("Invalid dependency store key");
    }
    return new URL(`${origin}/${settings.bucket}/${key.split(":").join("/")}`);
  }

  /** One signed request. `read` receives the response before the deadline ends. */
  async function request<T>(
    method: "GET" | "PUT",
    key: string,
    body: Uint8Array,
    headers: Record<string, string>,
    read: (response: Response, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const url = urlOf(key);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const signed = await signRequest({ method, url, headers, body }, settings, now());
      // The runtime sets `host` itself.
      delete signed.host;
      const response = await send(url.href, {
        method,
        headers: signed,
        body: method === "PUT" ? body as BodyInit : undefined,
        redirect: "error",
        signal: controller.signal,
      });
      return await read(response, controller.signal);
    } catch (error) {
      if (isDependencyUnavailableError(error)) throw error;
      const cause = error instanceof Error ? error.name : "error";
      const reason = controller.signal.aborted
        ? `did not answer within ${timeoutMs} ms`
        : `could not be reached (${cause})`;
      throw dependencyUnavailableError(`The shared dependency store ${reason}`);
    } finally {
      clearTimeout(timeout);
    }
  }

  async function discard(response: Response): Promise<void> {
    await response.body?.cancel().catch(() => undefined);
  }

  function refused(action: string, status: number): VeryfrontError {
    return dependencyUnavailableError(
      `The shared dependency store refused a ${action} with status ${status}`,
    );
  }

  async function get(key: string): Promise<string | null> {
    return await request("GET", key, new Uint8Array(), {}, async (response, signal) => {
      if (response.status === 404) {
        await discard(response);
        return null;
      }
      if (response.status !== 200) {
        await discard(response);
        throw refused("read", response.status);
      }
      return await readHttpModuleText(response, options.maxBytes, signal);
    });
  }

  /** True when this write created the object, false when the key had one. */
  async function conditionalPut(key: string, value: string): Promise<boolean> {
    const body = encoder.encode(value);
    for (let attempt = 1;; attempt += 1) {
      const status = await request(
        "PUT",
        key,
        body,
        { "content-type": "text/plain; charset=utf-8", "if-none-match": "*" },
        async (response) => {
          await discard(response);
          return response.status;
        },
      );
      if (status === 200 || status === 201 || status === 204) return true;
      if (status === 412) return false;
      // 409: another conditional write to this key is in flight. Ask again.
      if (status !== 409 || attempt >= PUT_ATTEMPTS) throw refused("write", status);
    }
  }

  let conditionEnforced: Promise<void> | undefined;

  /**
   * An object store that ignores the condition would let a later write
   * replace a stored module. If the check object is new, write it once more:
   * that second write must be refused.
   */
  function requireConditionalWrites(): Promise<void> {
    conditionEnforced ??= (async () => {
      if (!(await conditionalPut(CONDITION_CHECK_KEY, "1"))) return;
      if (await conditionalPut(CONDITION_CHECK_KEY, "1")) {
        throw dependencyUnavailableError(
          "The shared dependency store does not enforce conditional writes, so it cannot be used",
        );
      }
    })();
    // A failed check is asked again by the next write, never remembered as passed.
    conditionEnforced.catch(() => {
      conditionEnforced = undefined;
    });
    return conditionEnforced;
  }

  return {
    get,

    async putIfAbsent(key, value) {
      urlOf(key);
      await requireConditionalWrites();
      if (await conditionalPut(key, value)) return value;
      const stored = await get(key);
      if (stored === null) {
        throw dependencyUnavailableError(
          "The shared dependency store refused a write but holds no value for its key",
        );
      }
      return stored;
    },
  };
}
