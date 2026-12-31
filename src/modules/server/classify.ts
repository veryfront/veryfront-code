/**
 * Module Request Classification
 *
 * Classifies incoming module request URLs into a discriminated union, moving
 * the four URL-pattern regexes out of `serveModule` and providing a single
 * pure function that callers can switch on.
 *
 * @module modules/server/classify
 */

/** Prefix for dev-module URLs; exported for path stripping in module-server. */
export const DEV_MODULE_PREFIX = /^\/(?:_vf_modules|_veryfront\/modules)\//;
const SNIPPET_MODULE_PREFIX = /^\/_vf_modules\/_snippets\/([a-f0-9]{1,128})\.js$/;
const RESERVED_SNIPPET_NAMESPACE = "/_vf_modules/_snippets";
// No handler serves this namespace; refusing it keeps project files from answering it.
const RESERVED_CROSS_PROJECT_NAMESPACE = "/_vf_modules/_cross";

function isInNamespace(pathname: string, namespace: string): boolean {
  return pathname === namespace || pathname.startsWith(`${namespace}/`);
}

/** URL does not start with any module prefix — not a module request. */
export interface NotModuleKind {
  kind: "not-module";
}

/** A request entered a framework-owned namespace but did not match its grammar. */
export interface InvalidModuleKind {
  kind: "invalid-module";
  namespace: "cross-project" | "snippet";
}

/** A compiled snippet module identified by its content hash. */
export interface SnippetKind {
  kind: "snippet";
  /** Hex hash of the snippet source. */
  hash: string;
}

/** A regular project dev-module (including framework modules). */
export interface DevModuleKind {
  kind: "dev-module";
}

/**
 * Discriminated union of all recognised module URL shapes.
 *
 * Switch on `kind` to dispatch to the appropriate handler.
 */
export type ModuleRequestKind =
  | NotModuleKind
  | InvalidModuleKind
  | SnippetKind
  | DevModuleKind;

/**
 * Classify a module request URL into one of the known module kinds.
 *
 * This is a pure function — it performs no I/O and has no side-effects.
 *
 * @param url - The parsed request URL.
 * @returns A `ModuleRequestKind` discriminated union.
 */
export function classifyModuleRequest(url: URL): ModuleRequestKind {
  const { pathname } = url;

  if (!DEV_MODULE_PREFIX.test(pathname)) {
    return { kind: "not-module" };
  }

  const snippetMatch = pathname.match(SNIPPET_MODULE_PREFIX);
  if (snippetMatch) {
    return { kind: "snippet", hash: snippetMatch[1] ?? "" };
  }

  if (isInNamespace(pathname, RESERVED_SNIPPET_NAMESPACE)) {
    return { kind: "invalid-module", namespace: "snippet" };
  }
  if (isInNamespace(pathname, RESERVED_CROSS_PROJECT_NAMESPACE)) {
    return { kind: "invalid-module", namespace: "cross-project" };
  }

  return { kind: "dev-module" };
}
