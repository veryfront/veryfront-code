/**
 * The framework modules a page rendered in its project worker can import.
 *
 * Each is bundled from framework source against the renderer's React. The
 * targets are those the host's page transform uses, so an import gives the
 * same components in both places. Every other framework import is refused.
 *
 * @module routing/api/module-loader/worker-render-framework-imports
 */

import denoConfig from "#deno-config" with { type: "json" };
import * as pathHelper from "#veryfront/compat/path";
import { isSafeFrameworkSourceKey } from "#veryfront/platform/compat/framework-source-resolver.ts";
import { getEnvironment } from "#veryfront/platform/environment.ts";
import { VERSION } from "#veryfront/utils/version-constant.ts";

const frameworkImports: Readonly<Record<string, string>> = denoConfig.imports;

/** Imports resolved through the framework's own import map. */
const MAPPED_SPECIFIERS = [
  "veryfront/head",
  "veryfront/router",
  "veryfront/context",
  "veryfront/react/head",
  "veryfront/react/router",
  "veryfront/react/context",
  "veryfront/fonts",
  "veryfront/react/fonts",
  "veryfront/markdown",
  "veryfront/mdx",
  "veryfront/ui",
  "veryfront/ui/adapter",
  "veryfront/ui/icons",
  "veryfront/components/ui",
  "veryfront/react/components/ui",
  "veryfront/chat",
  "veryfront/chat/ag-ui",
  "veryfront/chat/protocol",
  "veryfront/chat/types",
  "veryfront/components/chat",
  "veryfront/react/components/chat",
  "veryfront/agent/react",
  "veryfront/workflow/react",
  "veryfront/workflow/claude-code/react",
] as const;

function sourceKeyOf(target: string): string {
  return target.replace(/^\.\/src\//, "").replace(/\.(?:tsx|ts|jsx|js)$/, "");
}

/** Key of the module a page's `veryfront` import binds. */
const PAGE_ROOT_KEY = "#page-root";
const ENVIRONMENT_EXPORTS_KEY = "#environment-exports";

/** What a built module contains when it uses an export that reads the environment. */
const ENVIRONMENT_EXPORT_MARK = "vf-environment-export:";

/**
 * Generated modules. The page's module graph has its own copy of the framework,
 * which does not hold the request's environment, so the exports that read one
 * read the worker's, where `process.env` is the project's during a render.
 * Each stays in the built module only when the page uses it, however it was
 * imported; see `environmentExportOf`.
 */
const PAGE_ROOT_SOURCES: ReadonlyMap<string, string> = new Map([
  [
    PAGE_ROOT_KEY,
    `export * from "./index.client";
export { getEnv, defineConfigWithEnv } from "${ENVIRONMENT_EXPORTS_KEY}";`,
  ],
  [
    ENVIRONMENT_EXPORTS_KEY,
    `import process from "node:process";
import { defineConfigWithEnv as defineConfig } from "./index.client";
const read = (mark, key) =>
  typeof key === "string" && key !== mark ? process.env[key] : undefined;
export function getEnv(key) {
  return read("${ENVIRONMENT_EXPORT_MARK}getEnv", key);
}
export function defineConfigWithEnv(factory, envConfig) {
  if (envConfig !== undefined) return defineConfig(factory, envConfig);
  const mark = "${ENVIRONMENT_EXPORT_MARK}defineConfigWithEnv";
  const nodeEnv = read(mark, "NODE_ENV") ?? read(mark, "DENO_ENV") ?? "development";
  return defineConfig(factory, { nodeEnv });
}`,
  ],
]);

/** The `veryfront` export a built render module reads the environment with. */
export function environmentExportOf(code: string): string | undefined {
  const mark = code.indexOf(ENVIRONMENT_EXPORT_MARK);
  return mark === -1
    ? undefined
    : /^\w+/.exec(code.slice(mark + ENVIRONMENT_EXPORT_MARK.length))?.[0];
}

const RENDERED_FRAMEWORK_KEYS: ReadonlyMap<string, string> = new Map([
  ...MAPPED_SPECIFIERS.map((specifier): [string, string] => [
    specifier,
    sourceKeyOf(frameworkTarget(specifier)),
  ]),
  ["veryfront", PAGE_ROOT_KEY],
  // The host serves a page the hooks of this module, not its server half.
  ["veryfront/workflow", sourceKeyOf(frameworkTarget("veryfront/workflow/react"))],
]);

function frameworkTarget(specifier: string): string {
  const exported = (denoConfig.exports as Record<string, string>)[
    `./${specifier.slice("veryfront/".length)}`
  ];
  const target = frameworkImports[specifier] ?? exported;
  if (target === undefined) throw new TypeError(`Unknown framework module "${specifier}"`);
  return target;
}

/** The framework imports a worker-rendered page supports. */
export const RENDERED_FRAMEWORK_SPECIFIERS: ReadonlySet<string> = new Set(
  RENDERED_FRAMEWORK_KEYS.keys(),
);

/** The framework source a page's framework import binds, if it is supported. */
export function renderedFrameworkKey(specifier: string): string | undefined {
  return RENDERED_FRAMEWORK_KEYS.get(specifier);
}

/** Key of the framework's own configuration, which its source reads by alias. */
export const FRAMEWORK_CONFIG_KEY = "#deno-config";

/** What of its configuration the framework's page modules read, as on the host. */
export const FRAMEWORK_CONFIG_SOURCE: string = JSON.stringify({ version: VERSION });

const ENVIRONMENT_SOURCES = {
  development: `export const getEnvironment = () => "development";
export const isDevelopment = () => true;
export const isProduction = () => false;
export const isTest = () => false;
`,
  production: `export const getEnvironment = () => "production";
export const isDevelopment = () => false;
export const isProduction = () => true;
export const isTest = () => false;
`,
  test: `export const getEnvironment = () => "test";
export const isDevelopment = () => false;
export const isProduction = () => false;
export const isTest = () => true;
`,
};

/**
 * The source of a module that is not read from the framework: the page's root
 * import, and one whose answer depends on the server process. The worker cannot
 * read the server's environment, so it is given the server's answer; a
 * production page would otherwise render its development view.
 */
export function generatedFrameworkSource(key: string): string | undefined {
  if (key !== "platform/environment") return PAGE_ROOT_SOURCES.get(key);
  return ENVIRONMENT_SOURCES[getEnvironment()];
}

/** Resolve an import made by bundled framework source to a framework key. */
export function resolveFrameworkImport(specifier: string, importerKey: string): string | null {
  if (specifier === FRAMEWORK_CONFIG_KEY || PAGE_ROOT_SOURCES.has(specifier)) {
    return specifier;
  }
  let key: string;
  if (specifier.startsWith("#veryfront/")) {
    // Some names differ from the source layout, such as `#veryfront/compat/path`.
    key = frameworkImports[specifier] ?? specifier.slice("#veryfront/".length);
  } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
    key = pathHelper.normalize(pathHelper.join(pathHelper.dirname(importerKey), specifier));
  } else {
    return null;
  }
  key = sourceKeyOf(key);
  return isSafeFrameworkSourceKey(key) && !key.startsWith("../") ? key : null;
}
