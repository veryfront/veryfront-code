import type { LocalReactPeerSnapshot } from "#veryfront/platform/compat/react-paths.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { defineSchema, lazySchema } from "#veryfront/schemas/index.ts";
import type { InferSchema } from "#veryfront/extensions/schema/index.ts";

export const getColorSchemeSchema = defineSchema((v) => v.enum(["light", "dark"]));

export const getEnvironmentSchema = defineSchema((v) => v.enum(["preview", "production"]));

export const getPageTypeSchema = defineSchema((v) =>
  v.enum(["mdx", "md", "tsx", "jsx", "ts", "js"])
);
export const getClientModuleStrategySchema = defineSchema((v) => v.enum(["fs", "rsc-module"]));

export const getHTMLGenerationOptionsSchema = defineSchema((v) =>
  v.object({
    mode: v.enum(["development", "production"]),
    // Internal server capability; excluded by the separate hydration schema.
    reactPeers: v.custom<LocalReactPeerSnapshot>((value) => {
      if (value === null || typeof value !== "object") return false;
      return ["roots", "paths", "versions"].every((key) => {
        const map = Reflect.get(value, key);
        return map !== null && typeof map === "object" &&
          Object.values(map).every((entry) => typeof entry === "string");
      });
    }).optional(),
    // Opaque server-side capability. The separate hydration schema excludes it.
    adapter: v.custom<RuntimeAdapter>((value) => {
      if (value === null || typeof value !== "object") return false;
      return typeof Reflect.get(value, "id") === "string" &&
        typeof Reflect.get(value, "name") === "string" &&
        typeof Reflect.get(value, "serve") === "function" &&
        ["capabilities", "fs", "env", "server"].every((key) => {
          const field = Reflect.get(value, key);
          return field !== null && typeof field === "object";
        });
    }).optional(),
    // deno-lint-ignore no-explicit-any -- VeryfrontConfig is complex, use any
    config: v.any(), // VeryfrontConfig is complex, use any
    importMap: v.record(v.string(), v.string()).optional(),
    nestedLayouts: v
      .array(
        v.object({
          kind: v.string(),
          path: v.string().optional(),
          componentPath: v.string().optional(),
        }),
      )
      .optional(),
    appPath: v.string().optional(),
    errorPath: v.string().optional(),
    appRouterRoot: v.string().optional(),
    isolatedClientPage: v.boolean().optional(),
    clientBoundaries: v.boolean().optional(),
    pagePath: v.string().optional(),
    pageType: getPageTypeSchema().optional(),
    nonce: v.string().optional(),
    projectDir: v.string().optional(),
    moduleServerOrigin: v.string().optional(),
    globalCSS: v.string().optional(),
    frontmatter: v.record(v.string(), v.unknown()).optional(),
    layoutProps: v.record(v.string(), v.record(v.string(), v.unknown())).optional(),
    studioEmbed: v.boolean().optional(),
    projectId: v.string().optional(),
    projectSlug: v.string().optional(),
    releaseId: v.string().optional(),
    // Release-aware callers must select the runtime from the release build.
    prodHydrationModulePath: v.string().optional(),
    pageId: v.string().optional(),
    sourceHash: v.string().optional(),
    colorScheme: getColorSchemeSchema().optional(),
    colorSchemeFromParam: v.boolean().optional(),
    colorSchemeFromHeader: v.boolean().optional(),
    environment: getEnvironmentSchema().optional(),
    headings: v
      .array(
        v.object({
          id: v.string(),
          text: v.string(),
          level: v.number().int().positive(),
        }),
      )
      .optional(),
    projectClasses: v.custom<Set<string>>((val) => val instanceof Set).optional(),
    isLocalProject: v.boolean().optional(),
    noHmr: v.boolean().optional(),
    forceProductionScripts: v.boolean().optional(),
    dependencyPinningCacheKey: v.string().optional(),
    dependencyPinningDependencies: v.record(v.string(), v.string()).optional(),
    dependencyPinningConfiguredVersions: v.object({
      react: v.object({ declaration: v.string(), effective: v.string() }).optional(),
      veryfront: v.object({ declaration: v.string(), effective: v.string() }).optional(),
    }).optional(),
  })
);

export const getHydrationDataSchema = defineSchema((v) =>
  v.object({
    slug: v.string(),
    props: v.record(v.string(), v.unknown()),
    params: v.record(v.string(), v.union([v.string(), v.array(v.string())])),
    layouts: v.array(
      v.object({
        kind: v.string(),
        path: v.string().optional(),
      }),
    ),
    appPath: v.string().optional(),
    errorPath: v.string().optional(),
    appRouterRoot: v.string().optional(),
    isolatedClientPage: v.boolean().optional(),
    clientBoundaries: v.boolean().optional(),
    layoutProps: v.record(v.string(), v.record(v.string(), v.unknown())).optional(),
    pagePath: v.string().optional(),
    clientModuleStrategy: getClientModuleStrategySchema().optional(),
    dependencyPinningCacheKey: v.string().optional(),
  })
);

// Inferred types
export type HTMLGenerationOptions = InferSchema<ReturnType<typeof getHTMLGenerationOptionsSchema>>;
export type HydrationData = InferSchema<ReturnType<typeof getHydrationDataSchema>>;

// Backward compat aliases
export const colorSchemeSchema = lazySchema(getColorSchemeSchema);
export const environmentSchema = lazySchema(getEnvironmentSchema);
export const pageTypeSchema = lazySchema(getPageTypeSchema);
export const clientModuleStrategySchema = lazySchema(getClientModuleStrategySchema);
export const HTMLGenerationOptionsSchema = lazySchema(getHTMLGenerationOptionsSchema);
export const HydrationDataSchema = lazySchema(getHydrationDataSchema);
