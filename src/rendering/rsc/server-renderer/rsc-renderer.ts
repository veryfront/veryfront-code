import type * as React from "react";
import { serverLogger } from "#veryfront/utils";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import type { ClientComponentMeta, RSCPayload, RSCRendererOptions } from "../types.ts";
import { appendClientModuleVersion, buildClientModuleUrl } from "../client-module-strategy.ts";
import { type RSCComponentProps, setClientManifestScope } from "./component-detector.ts";
import { treeToHTML } from "./html-generator.ts";
import { renderTree } from "./tree-processor.ts";
import type { ReactServerRuntime } from "#veryfront/react/compat/ssr-adapter/server-loader.ts";

const logger = serverLogger.component("rsc");

export class RSCRenderer {
  private clientManifest: Map<string, ClientComponentMeta>;
  private mode: "development" | "production";
  private clientModuleStrategy: "fs" | "rsc-module";
  private reactVersion?: string;

  constructor(options: RSCRendererOptions & { clientBoundaryScope?: string }) {
    // Defaults to production. An omitted mode used to select development,
    // which puts the whole rendered tree into the RSC payload (see
    // `renderToPayload`) and selects the filesystem client module strategy.
    this.mode = options.mode ?? "production";
    this.clientModuleStrategy = options.clientModuleStrategy ??
      (this.mode === "development" ? "fs" : "rsc-module");
    this.reactVersion = options.reactVersion;
    this.clientManifest = this.resolveClientManifest(options.clientManifest);
    if (options.clientBoundaryScope) {
      setClientManifestScope(this.clientManifest, options.clientBoundaryScope);
    }
  }

  renderToPayload<Props extends RSCComponentProps = RSCComponentProps>(
    Component: React.ComponentType<Props> | React.ReactElement,
    props: Props = {} as Props,
    options: {
      reactVersion?: string;
      reactRuntime?: ReactServerRuntime;
      /** Project-relative identity of a resolved root module. */
      componentId?: string;
    } = {},
  ): Promise<RSCPayload> {
    return withSpan(
      "rsc.renderToPayload",
      async () => {
        const clientRefs = new Map<string, string>();

        try {
          // Bind only known client roots, without mutating a cached module export.
          // Server functions with the same name must keep rendering as server code.
          const root = typeof Component === "function" && options.componentId &&
              this.clientManifest.has(options.componentId)
            ? Object.assign(Component.bind(null), { __rsc_id: options.componentId })
            : Component;
          const tree = await renderTree(
            root,
            props,
            this.clientManifest,
            clientRefs,
            options.reactVersion ?? this.reactVersion,
            options.reactRuntime,
          );
          const html = await treeToHTML(tree, clientRefs, this.clientManifest);

          return {
            html,
            clientRefs: Object.fromEntries(clientRefs),
            tree: this.mode === "development" ? tree : undefined,
          };
        } catch (error) {
          logger.error("Render error:", error);
          throw error;
        }
      },
      { "rsc.mode": this.mode },
    );
  }

  private resolveClientManifest(
    manifest: Map<string, ClientComponentMeta>,
  ): Map<string, ClientComponentMeta> {
    const resolved = new Map<string, ClientComponentMeta>();
    for (const [id, meta] of manifest) {
      if (this.clientModuleStrategy === "fs") {
        resolved.set(id, {
          ...meta,
          path: appendClientModuleVersion(meta.path, meta.contentHash),
        });
        continue;
      }

      const rel = meta.rel;
      if (!rel) {
        resolved.set(id, {
          ...meta,
          path: appendClientModuleVersion(meta.path, meta.contentHash),
        });
        continue;
      }

      const moduleUrl = buildClientModuleUrl({
        strategy: "rsc-module",
        rel,
        version: meta.contentHash,
      });
      if (!moduleUrl) {
        throw new Error(`Client component ${id} has an invalid project-relative module path`);
      }

      resolved.set(id, { ...meta, path: moduleUrl });
    }

    return resolved;
  }
}
