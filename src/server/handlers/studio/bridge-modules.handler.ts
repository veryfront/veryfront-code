/**
 * Studio Bridge Handler
 *
 * Serves the studio bridge script. In compiled binaries, uses a pre-bundled
 * version generated at build time. In dev mode, bundles on-the-fly with esbuild.
 *
 * Route: /_veryfront/studio-bridge.js
 *
 * @module server/handlers/studio/bridge-modules
 */

import { BaseHandler } from "#veryfront/security";
import type {
  HandlerContext,
  HandlerMetadata,
  HandlerPriority,
  HandlerResult,
} from "../../handlers/types.ts";
import { HTTP_OK, PRIORITY_HIGH_DEV } from "#veryfront/utils/constants/index.ts";
import { STUDIO_BRIDGE_BUNDLE } from "#veryfront/studio/bridge/bridge-bundle.generated.ts";
import { computeHash, serverLogger } from "#veryfront/utils";
import { getOperatorStudioOrigin } from "#veryfront/security/http/studio-operator-origin.ts";
import { OPERATOR_STUDIO_ORIGIN_MARKER } from "#veryfront/security/http/studio-origin-policy.ts";

const logger = serverLogger.component("studio-bridge-handler");

/** Cached bundle output. */
let bundleCache: { js: string; etag: string } | null = null;

/** Resolve the bridge source directory from this module's location. */
const BRIDGE_DIR = new URL("../../../studio/bridge/", import.meta.url).pathname;

const FRAMEWORK_DIR = new URL("../../../", import.meta.url).pathname;

/**
 * Compute a content hash for ETag.
 */
async function computeEtag(content: string): Promise<string> {
  return (await computeHash(content)).slice(0, 32);
}

/**
 * Bundle the bridge coordinator (and all its imports) into a single JS file.
 * Uses pre-bundled output when available (compiled binary), falls back to
 * esbuild JIT bundling in dev mode.
 */
async function bundleBridge(): Promise<{ js: string; etag: string }> {
  if (bundleCache) return bundleCache;

  // Use pre-bundled output if available (compiled binary / CI builds)
  if (STUDIO_BRIDGE_BUNDLE) {
    const js = bindOperatorStudioOrigin(STUDIO_BRIDGE_BUNDLE);
    const etag = await computeEtag(js);
    bundleCache = { js, etag };
    return bundleCache;
  }

  // Dev mode: bundle on-the-fly with esbuild
  const entryPoint = `${BRIDGE_DIR}bridge-coordinator.ts`;
  const source = await Deno.readTextFile(entryPoint);

  const { build } = await import("veryfront/extensions/bundler");
  const { outputFiles } = await build({
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    readableFolders: [FRAMEWORK_DIR],
    stdin: {
      contents: source,
      loader: "ts",
      resolveDir: BRIDGE_DIR,
      sourcefile: entryPoint,
    },
  });

  const js = bindOperatorStudioOrigin(outputFiles?.[0]?.text ?? "");
  const etag = await computeEtag(js);
  bundleCache = { js, etag };
  return bundleCache;
}

function bindOperatorStudioOrigin(bundle: string): string {
  const marker = JSON.stringify(OPERATOR_STUDIO_ORIGIN_MARKER);
  if (bundle.split(marker).length !== 2) {
    throw new Error("Studio bridge operator-origin binding marker differs");
  }
  return bundle.replace(marker, JSON.stringify(getOperatorStudioOrigin() ?? ""));
}

export class StudioBridgeModulesHandler extends BaseHandler {
  metadata: HandlerMetadata = {
    name: "StudioBridgeModulesHandler",
    priority: PRIORITY_HIGH_DEV as HandlerPriority,
    patterns: [{ pattern: "/_veryfront/studio-bridge.js", exact: true }],
    enabled: () => true,
  };

  async handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    if (!this.shouldHandle(req, ctx)) {
      return this.continue();
    }

    const ifNoneMatch = req.headers.get("if-none-match");

    try {
      const { js, etag } = await bundleBridge();

      if (ifNoneMatch === `"${etag}"`) {
        return this.respond(
          new Response(null, {
            status: 304,
            headers: { ETag: `"${etag}"`, "Cache-Control": "no-cache" },
          }),
        );
      }

      return this.respond(
        new Response(js, {
          status: HTTP_OK,
          headers: {
            "Content-Type": "application/javascript; charset=utf-8",
            "Cache-Control": "no-cache",
            ETag: `"${etag}"`,
          },
        }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("Bundle error", { message });
      return this.respond(
        new Response(`// Bundle error: ${message}`, {
          status: 500,
          headers: { "Content-Type": "application/javascript; charset=utf-8" },
        }),
      );
    }
  }
}
