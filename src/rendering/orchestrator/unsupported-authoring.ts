/**
 * Warns a developer about page and layout code that has no effect, or that
 * reaches the browser although it is written for the server.
 *
 * Each file is checked once per release and process. Without a release (Preview
 * and local development), a file is checked again when its source changes.
 * Checks never change or fail a render.
 *
 * @module rendering/orchestrator/unsupported-authoring
 */

import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import { resolve } from "#veryfront/extensions/contracts.ts";
import type { ASTNode, CodeParser } from "#veryfront/extensions/parser/index.ts";
import type { FileSystemAdapter } from "#veryfront/platform/adapters/base.ts";
import { extractExportNames } from "#veryfront/rendering/rsc/export-extractor.ts";
import { hasUseClientDirective, isAppRouterPath } from "#veryfront/rendering/rsc/page-island.ts";
import { rendererLogger as logger } from "#veryfront/utils";
import { fnv1aHash } from "#veryfront/utils/hash-utils.ts";
import { relative } from "#veryfront/compat/path/index.ts";

/** Bounds the memory: beyond this many checks, the oldest is forgotten. */
const MAX_CHECKED_FILES = 20_000;
/** Parsing blocks other work for several milliseconds at this size. */
const MAX_SOURCE_LENGTH = 20_000;
const checked = new Set<string>();
const METADATA_EXPORTS = ["metadata", "generateMetadata"];

type Warn = (message: string, context: Record<string, unknown>) => void;

export interface AuthoredFile {
  path: string;
  /** Read from the project when it is absent. */
  source?: string;
  /** The browser starts the page without this layout around it. */
  staysOnServer?: boolean;
  /** The route page, rather than one of its layouts. */
  isPage?: boolean;
}

export interface UnsupportedAuthoringInput {
  projectId: string;
  /** A new release is checked again. Previews have none. */
  releaseId?: string;
  projectDir: string;
  fs: FileSystemAdapter | undefined;
  files: readonly AuthoredFile[];
  isLocalProject?: boolean;
  serverComponents?: boolean;
  appDir?: string;
}

function elementName(node: ASTNode | undefined): string {
  if (node?.type === "JSXMemberExpression") return elementName(node.property as ASTNode);
  return typeof node?.name === "string" ? node.name : "";
}

/** Whether the code uses the layout's `children` or `props.children`. */
function usesChildren(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(usesChildren);
  if (typeof value !== "object" || value === null) return false;
  const node = value as Partial<ASTNode>;
  if (typeof node.type !== "string") return false;
  if (node.type === "Identifier") return node.name === "children";
  if (node.type === "MemberExpression" && node.computed !== true) {
    const object = node.object as ASTNode;
    return elementName(object) === "props"
      ? elementName(node.property as ASTNode) === "children"
      : usesChildren(object);
  }
  return Object.values(node).some(usesChildren);
}

/** A provider around `children`: consumers elsewhere in the layout may work. */
async function findProvider(source: string, filePath: string): Promise<string | undefined> {
  const parser = resolve<CodeParser>("CodeParser");
  let provider: string | undefined;
  parser.traverse(await parser.parse({ code: source, filePath }), {
    JSXElement({ node }) {
      const name = elementName((node.openingElement as ASTNode).name as ASTNode);
      if (name.endsWith("Provider") && usesChildren(node.children)) provider ??= name;
    },
  });
  return provider;
}

const INTERACTIVE_HOOKS = new Set([
  "useState",
  "useReducer",
  "useEffect",
  "useLayoutEffect",
  "useInsertionEffect",
  "useImperativeHandle",
  "useSyncExternalStore",
  "useTransition",
  "useDeferredValue",
  "useOptimistic",
  "useActionState",
]);

function isEventHandler(attribute: ASTNode): boolean {
  if (
    attribute.type !== "JSXAttribute" ||
    !/^on[A-Z]/.test(elementName(attribute.name as ASTNode))
  ) return false;
  const value = attribute.value as ASTNode | undefined;
  if (value?.type !== "JSXExpressionContainer") return false;
  const expression = value.expression as ASTNode;
  return expression.type !== "NullLiteral" && expression.type !== "BooleanLiteral" &&
    expression.type !== "JSXEmptyExpression" &&
    !(expression.type === "Identifier" && expression.name === "undefined");
}

/** Inspect syntax, so comments, strings and props on components do not warn. */
async function hasInteractivity(source: string, filePath: string): Promise<boolean> {
  const parser = resolve<CodeParser>("CodeParser");
  const ast = await parser.parse({ code: source, filePath });
  const hooks = new Set<string>();
  const namespaces = new Set<string>();
  parser.traverse(ast, {
    ImportDeclaration({ node }) {
      if ((node.source as ASTNode).value !== "react" || node.importKind === "type") return;
      for (const specifier of node.specifiers as ASTNode[]) {
        if (specifier.importKind === "type") continue;
        const local = elementName(specifier.local as ASTNode);
        if (specifier.type === "ImportSpecifier") {
          if (INTERACTIVE_HOOKS.has(elementName(specifier.imported as ASTNode))) hooks.add(local);
        } else namespaces.add(local);
      }
    },
  });
  let interactive = false;
  parser.traverse(ast, {
    CallExpression({ node }) {
      const callee = node.callee as ASTNode;
      if (callee.type === "Identifier" && hooks.has(elementName(callee))) interactive = true;
      if (
        callee.type === "MemberExpression" && callee.computed !== true &&
        namespaces.has(elementName(callee.object as ASTNode)) &&
        INTERACTIVE_HOOKS.has(elementName(callee.property as ASTNode))
      ) interactive = true;
    },
    JSXOpeningElement({ node }) {
      const tag = node.name as ASTNode;
      if (tag.type !== "JSXIdentifier" || !/^[a-z]/.test(elementName(tag))) return;
      if ((node.attributes as ASTNode[]).some(isEventHandler)) interactive = true;
    },
  });
  return interactive;
}

function isAsyncFunction(node: ASTNode | undefined): boolean {
  return node?.async === true &&
    (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression");
}

/** Whether the default export is an async function: a component only a server can render. */
async function isAsyncPage(source: string, filePath: string): Promise<boolean> {
  const parser = resolve<CodeParser>("CodeParser");
  const asyncNames = new Set<string>();
  let exported: ASTNode | undefined;
  parser.traverse(await parser.parse({ code: source, filePath }), {
    FunctionDeclaration({ node }) {
      if (isAsyncFunction(node)) asyncNames.add(elementName(node.id as ASTNode));
    },
    VariableDeclarator({ node }) {
      if (isAsyncFunction(node.init as ASTNode)) asyncNames.add(elementName(node.id as ASTNode));
    },
    ExportDefaultDeclaration({ node }) {
      exported = node.declaration as ASTNode;
    },
    ExportNamedDeclaration({ node }) {
      if (node.source) return;
      for (const specifier of node.specifiers as ASTNode[]) {
        if (elementName(specifier.exported as ASTNode) === "default") {
          exported = specifier.local as ASTNode;
        }
      }
    },
  });
  return isAsyncFunction(exported) ||
    (exported?.type === "Identifier" && asyncNames.has(elementName(exported)));
}

async function checkFile(
  file: AuthoredFile,
  checks: { metadata: boolean; provider: boolean; interactivity: boolean; serverCode: boolean },
  input: UnsupportedAuthoringInput,
  warn: Warn,
): Promise<void> {
  const source = file.source ?? await readUnlessFailed(file.path, input);
  if (!source || source.length > MAX_SOURCE_LENGTH) return;

  const key = [input.projectId, input.releaseId ?? "", file.path];
  /** Without a release, parse each version of the source once. */
  const isNewSource = (kind: string) =>
    Boolean(input.releaseId) || isFirst(`${kind}-source`, ...key, fnv1aHash(source));
  /** Without a release, the file counts as reported only once it has a warning. */
  const isFirstWarning = (kind: string) => Boolean(input.releaseId) || isFirst(kind, ...key);

  const mayExportMetadata = checks.metadata &&
    /\b(?:metadata|generateMetadata)\b/.test(source) && isNewSource("metadata");
  const mayProvide = checks.provider && source.includes("Provider") &&
    !hasUseClientDirective(source, file.path) && isNewSource("provider");
  const mayInteract = checks.interactivity && !hasUseClientDirective(source, file.path) &&
    isFirst(
      "interactivity",
      input.projectId,
      input.releaseId ?? "",
      file.path,
      input.releaseId ? "" : fnv1aHash(source),
    );
  const mayExposeServerCode = checks.serverCode && /\basync\b/.test(source) &&
    !hasUseClientDirective(source, file.path) && isNewSource("server-code");
  if (!mayExportMetadata && !mayProvide && !mayInteract && !mayExposeServerCode) return;

  await ensureDefaultParserContracts();
  const name = relative(input.projectDir, file.path);
  if (mayExportMetadata) {
    const exported = await extractExportNames(source, file.path);
    const unused = METADATA_EXPORTS.find((candidate) => exported.includes(candidate));
    if (unused && isFirstWarning("metadata")) {
      warn(
        `The "${unused}" export in ${name} does not set head tags. Set the title and other head tags with Head from "veryfront/head".`,
        { file: name },
      );
    }
  }
  if (mayInteract && await hasInteractivity(source, file.path)) {
    warn(
      `Interactivity in ${name} does not run in the browser. Add "use client" at the start of this page. To use smaller client components instead, enable experimental.rsc.`,
      { file: name },
    );
  }

  if (
    mayExposeServerCode && await isAsyncPage(source, file.path) && isFirstWarning("server-code")
  ) {
    warn(
      `The code of ${name} and of the files it imports can be read in the browser, because server components are off. Keep secrets and private logic out of it. Load private data in getServerData, or enable experimental.rsc to keep the page on the server.`,
      { file: name },
    );
  }

  const provider = mayProvide ? await findProvider(source, file.path) : undefined;
  if (provider && isFirstWarning("provider")) {
    warn(
      `${provider} in ${name} may not reach client components in the browser, because this layout runs on the server only. If they use its context, move it to a component that starts with "use client" and wraps the components that need it.`,
      { file: name },
    );
  }
}

/** Read a project file, but don't try again after a failure. */
async function readUnlessFailed(
  path: string,
  input: UnsupportedAuthoringInput,
): Promise<string | undefined> {
  const key = ["unreadable", input.projectId, input.releaseId ?? "", path];
  if (isKnown(...key)) return undefined;
  try {
    return await input.fs?.readFile(path);
  } catch (error) {
    isFirst(...key);
    throw error;
  }
}

function isKnown(...key: string[]): boolean {
  return checked.has(JSON.stringify(key));
}

/** Whether this is the first time, and remember it. */
function isFirst(...key: string[]): boolean {
  const entry = JSON.stringify(key);
  if (checked.has(entry)) return false;
  if (checked.size >= MAX_CHECKED_FILES) checked.delete(checked.values().next().value!);
  checked.add(entry);
  return true;
}

/** Check each script file once per release, or once per edit without one. Never throws or rejects. */
export async function warnAboutUnsupportedAuthoring(
  input: UnsupportedAuthoringInput,
  warn: Warn = (message, context) => logger.warn(message, context),
): Promise<void> {
  const scope = [input.projectId, input.releaseId ?? ""];
  // The source of a release never changes, so its files are done after one check.
  const isPending = (...key: string[]) => input.releaseId ? isFirst(...key) : !isKnown(...key);
  for (const file of input.files) {
    if (!/\.[jt]sx?$/.test(file.path)) continue;
    const isBrowserAppPage = file.isPage === true && !input.serverComponents &&
      isAppRouterPath(file.path, input.projectDir, input.appDir ?? "app");
    const checks = {
      interactivity: isBrowserAppPage && !input.isLocalProject,
      serverCode: isBrowserAppPage && isPending("server-code", ...scope, file.path),
      metadata: isPending("metadata", ...scope, file.path),
      provider: file.staysOnServer === true && isPending("provider", ...scope, file.path),
    };
    if (!Object.values(checks).some(Boolean)) continue;
    try {
      await checkFile(file, checks, input, warn);
    } catch (error) {
      // The message can hold a full path, so only the kind of error is logged.
      logger.debug("Page authoring check failed", {
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}

/** Test seam: forget every checked file. */
export function __resetUnsupportedAuthoringForTests(): void {
  checked.clear();
}
