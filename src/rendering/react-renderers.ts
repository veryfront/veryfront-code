/**
 * The React that a project's own process renders with.
 *
 * The built-in renderer has one version. For a project that uses another one,
 * this process bundles React, `react-dom` and its server renderer into one
 * module, without running it, and has a worker without any project try it. The
 * module stays in memory, and a worker gets it when it starts.
 *
 * @module rendering/react-renderers
 */

import { createHash } from "node:crypto";
import type { Plugin } from "veryfront/extensions/bundler";
import {
  WORKER_RENDER_REACT_DOM_KEY,
  WORKER_RENDER_REACT_KEY,
} from "#veryfront/routing/api/module-loader/worker-render-plugin.ts";
import { ModuleNotBuiltError } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { getWorkerPool, WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  MAX_REACT_MODULE_URL_CHARS,
  type PreparedReactRenderer,
} from "#veryfront/security/sandbox/worker-types.ts";
import {
  fetchFromEsmSh,
  type RegistryFetch,
} from "#veryfront/transforms/dependency-store/esm-sh-source.ts";
import { buildReactUrl } from "#veryfront/transforms/import-rewriter/url-builder.ts";
import { runWithoutRequestScopedFileCache } from "#veryfront/platform/request-context-access.ts";
import { rendererLogger } from "#veryfront/utils";
import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import { isolatedRenderUnsupported } from "./isolated-worker-render.ts";
import { RenderPipelineTimeoutError, withTimeoutThrow } from "./utils/stream-utils.ts";

const logger = rendererLogger.component("react-renderers");

/** Exact stable versions of React 19. The version becomes part of an address. */
const PREPARABLE_VERSION = /^19\.(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})$/;
const MAX_KEPT_VERSIONS = 16;
/** Of all kept versions. One takes about half a MiB. */
const MAX_KEPT_BYTES = 16 * 1024 * 1024;
const MAX_KEPT_FAILURES = 256;
/** With the one in work. Whoever needs another one has to come back. */
const MAX_WAITING_VERSIONS = 8;
/** Of all downloaded modules together. A current React has less than 1 MiB. */
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const TOO_LARGE = "it has too much code";
const PREPARE_TIMEOUT_MS = 30_000;
const TRY_TIMEOUT_MS = 15_000;
/** How long a failure stands that can pass, such as a download. */
const RETRY_AFTER_FAILURE_MS = 60_000;
/** The same for one that the version itself causes. */
const REFUSED_MS = 60 * 60_000;

const ESM_SH_ORIGIN = "https://esm.sh";
const NAMESPACE = "vf-react-renderer";
const ENTRY = `
export * as react from "react";
export * as reactDom from "react-dom";
export { renderToReadableStream } from "react-dom/server.edge";
`;
/** No such folder: a worker that tries a version may read nothing. */
const TRY_DIRECTORY = "/veryfront-react-renderer-check";

export interface ReactRendererOptions {
  readyOnly?: boolean;
  givesWay?: boolean;
}

/** The version cannot be supported, so trying again soon does not help. */
class UnusableVersionError extends Error {}

interface Failure {
  /** Set when the version itself is the reason. */
  readonly refusal?: string;
  /** Set when it only had to leave its place to others. It says nothing to a visitor. */
  readonly gaveWay: boolean;
  readonly until: number;
}

const ready = new LRUCache<string, PreparedReactRenderer>({
  maxEntries: MAX_KEPT_VERSIONS,
  maxSizeBytes: MAX_KEPT_BYTES,
  // An address is ASCII, so a character takes one byte.
  estimateSizeOf: ({ moduleUrl }) => moduleUrl.length,
});
const failures = new LRUCache<string, Failure>({ maxEntries: MAX_KEPT_FAILURES });
const preparing = new Map<string, Promise<PreparedReactRenderer>>();
let lastPreparation: Promise<unknown> = Promise.resolve();
let lastBundling: Promise<unknown> = Promise.resolve();
let fetchModule: RegistryFetch = fetchFromEsmSh;

export function isPreparableReactVersion(version: string): boolean {
  return PREPARABLE_VERSION.test(version);
}

function reactUrls(version: string): ReadonlyMap<string, string> {
  return new Map([
    ["react", buildReactUrl("react", version)],
    ["react-dom", buildReactUrl("react-dom", version, undefined, true)],
    ["react-dom/server.edge", buildReactUrl("react-dom", version, "/server.edge", true)],
  ]);
}

/** Bundle React from the registry, with nothing from anywhere else. */
async function bundleReact(version: string, signal: AbortSignal): Promise<string> {
  const { build } = await import("veryfront/extensions/bundler");
  const urls = reactUrls(version);
  let readBytes = 0;
  let refusal: string | undefined;
  const refuse = (reason: string) => {
    refusal ??= reason;
    return { errors: [{ text: reason }] };
  };
  const plugin: Plugin = {
    name: NAMESPACE,
    setup(pluginBuild): void {
      pluginBuild.onResolve({ filter: /.*/ }, ({ path, importer, namespace }) => {
        const isPath = /^(?:https?:\/\/|\/|\.\.?\/)/i.test(path);
        const isImported = namespace === NAMESPACE;
        const url = isPath && isImported ? new URL(path, importer).href : urls.get(path);
        if (url === undefined || new URL(url).origin !== ESM_SH_ORIGIN) {
          return refuse("it imports something else than React");
        }
        return { path: url, namespace: NAMESPACE };
      });
      pluginBuild.onLoad({ filter: /.*/, namespace: NAMESPACE }, async ({ path }) => {
        signal.throwIfAborted();
        const { status, text } = await fetchModule(path);
        if (status === 404) return refuse("the registry does not have it");
        // Trying again can help here.
        if (status < 200 || status >= 300) throw new Error(`The registry answered ${status}`);
        readBytes += new TextEncoder().encode(text).byteLength;
        if (readBytes > MAX_SOURCE_BYTES) return refuse(TOO_LARGE);
        return { contents: text, loader: "js" };
      });
    },
  };
  try {
    const result = await build({
      stdin: { contents: ENTRY, loader: "js", sourcefile: "react-renderer.js" },
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      logLevel: "silent",
      plugins: [plugin],
    });
    const code = result.outputFiles?.[0]?.text;
    if (code === undefined) throw new Error("the bundler produced no module");
    return code;
  } catch (error) {
    throw refusal === undefined ? error : new UnusableVersionError(refusal);
  }
}

/** A page that tells the versions of both packages. Nothing of a project is in it. */
function versionPageSource(): string {
  const published = (key: string) => `globalThis[Symbol.for(${JSON.stringify(key)})]`;
  return `const React = ${published(WORKER_RENDER_REACT_KEY)};
const ReactDOM = ${published(WORKER_RENDER_REACT_DOM_KEY)};
export default () => React.createElement("p", { id: React.useId(), title: ReactDOM.version }, React.version);
`;
}

const sha256 = (source: string) => createHash("sha256").update(source).digest("hex");

/**
 * Render a page of the framework's own in a worker that has no project. When a
 * visitor waits, it takes its place like their page will. Otherwise it takes
 * none from any project.
 */
async function tryRenderer(renderer: PreparedReactRenderer, givesWay: boolean): Promise<void> {
  const pool = getWorkerPool();
  const { version } = renderer;
  const workerId = `react-renderer-check:${version}`;
  const source = versionPageSource();
  const location = { path: "/", params: {}, query: {} };
  try {
    const response = await pool.execute(workerId, [TRY_DIRECTORY], {
      type: "render-ssr",
      id: crypto.randomUUID(),
      pageModulePath: `${TRY_DIRECTORY}/page.js`,
      layoutModulePaths: [],
      pageProps: {},
      layoutProps: [],
      delivery: "string",
      dependencyPinningCacheKey: "off",
      sourceIntegrationPolicy: { schemaVersion: 1, mode: "allowlist", integrations: {} },
      pageModule: { source, sha256: sha256(source) },
      layoutModules: [],
      pageRender: {
        router: { ...location, domain: "", pathname: "/", isPreview: false },
        pageContext: {},
      },
    }, { renderer, givesWay, signal: AbortSignal.timeout(TRY_TIMEOUT_MS) });
    const isRendered = response.type === "ssr-result" &&
      response.html.includes(` title="${version}"`) && response.html.includes(`>${version}</p>`);
    if (!isRendered) throw new UnusableVersionError("it did not render a page");
  } finally {
    pool.evictWorker(workerId);
  }
}

async function prepare(version: string, givesWay: boolean): Promise<PreparedReactRenderer> {
  const startedAt = performance.now();
  const durationMs = () => Math.round(performance.now() - startedAt);
  try {
    const tooLate = new AbortController();
    const bundling = bundleReact(version, tooLate.signal);
    // One that is too late ends by itself. Until then no other one starts.
    lastBundling = bundling.then(() => {}, () => {});
    const source = await withTimeoutThrow(
      bundling,
      PREPARE_TIMEOUT_MS,
      `Preparing React ${version}`,
      { onTimeout: () => tooLate.abort() },
    );
    const bytes = new TextEncoder().encode(source);
    const digest = sha256(source);
    const renderer = Object.freeze({
      version,
      sha256: digest,
      moduleUrl: `data:text/javascript;base64,${bytes.toBase64()}#sha256=${digest}`,
    });
    if (renderer.moduleUrl.length > MAX_REACT_MODULE_URL_CHARS) {
      throw new UnusableVersionError(TOO_LARGE);
    }
    await tryRenderer(renderer, givesWay);
    ready.set(version, renderer);
    failures.delete(version);
    logger.info("Prepared a React version", { version, durationMs: durationMs() });
    return renderer;
  } catch (error) {
    const refusal = error instanceof UnusableVersionError ? error.message : undefined;
    const keptMs = refusal === undefined ? RETRY_AFTER_FAILURE_MS : REFUSED_MS;
    const gaveWay = givesWay && error instanceof WorkerPoolLimitError;
    failures.set(version, { refusal, gaveWay, until: Date.now() + keptMs });
    logger.warn("Could not prepare a React version", {
      version,
      durationMs: durationMs(),
      reason: refusal ?? (error instanceof Error ? error.name : typeof error),
    });
    throw error;
  }
}

/** One at a time, for everyone who needs it and for none of them in particular. */
function startPreparation(version: string, givesWay: boolean): Promise<PreparedReactRenderer> {
  const known = preparing.get(version);
  if (known) return known;
  if (preparing.size >= MAX_WAITING_VERSIONS) throw notPreparedYet(version);
  const started = runWithoutRequestScopedFileCache(() =>
    runOutsideRequests(() =>
      lastPreparation
        .then(() => lastBundling)
        .then(() => prepare(version, givesWay))
        .finally(() => preparing.delete(version))
    )
  );
  preparing.set(version, started);
  lastPreparation = started.then(() => {}, () => {});
  return started;
}

async function joinOrStartPreparation(
  version: string,
  givesWay: boolean,
): Promise<PreparedReactRenderer> {
  const joins = preparing.has(version);
  try {
    return await startPreparation(version, givesWay);
  } catch (error) {
    // The one it joined had to leave its place, which a visitor's own one does not.
    if (givesWay || !joins || !failures.get(version)?.gaveWay) throw error;
    return await startPreparation(version, givesWay);
  }
}

function refusalOf(version: string, reason: string): Error {
  return isolatedRenderUnsupported(`React ${version}, which cannot be prepared: ${reason}`);
}

/** Tells a visitor to come back. */
export function notPreparedYet(version: string): RenderPipelineTimeoutError {
  return new RenderPipelineTimeoutError(`Preparing React ${version}`, PREPARE_TIMEOUT_MS);
}

/**
 * The renderer for a React version. Rejects with a refusal when the version
 * cannot be supported, and otherwise with a failure that says to try again.
 * `readyOnly` is for a caller that has another way to render the page, and
 * `givesWay` for one that no visitor waits for.
 */
export async function loadReactRenderer(
  version: string,
  { readyOnly = false, givesWay = false }: ReactRendererOptions = {},
): Promise<PreparedReactRenderer> {
  if (!isPreparableReactVersion(version)) throw refusalOf(version, "it is not a stable version 19");
  const renderer = ready.get(version);
  if (renderer) return renderer;
  const failure = failures.get(version);
  const isRecent = failure !== undefined && Date.now() < failure.until &&
    (givesWay || !failure.gaveWay);
  if (isRecent && failure.refusal !== undefined) throw refusalOf(version, failure.refusal);
  if (readyOnly) throw new ModuleNotBuiltError();
  if (isRecent) throw notPreparedYet(version);
  try {
    return await joinOrStartPreparation(version, givesWay);
  } catch (error) {
    throw error instanceof UnusableVersionError
      ? refusalOf(version, error.message)
      : notPreparedYet(version);
  }
}

/** Test seam: take React from somewhere else, and forget what was prepared. */
export function __resetReactRenderersForTests(fetch: RegistryFetch = fetchFromEsmSh): void {
  fetchModule = fetch;
  ready.clear();
  failures.clear();
}
