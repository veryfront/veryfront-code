/**
 * Warns a developer about page and layout code that has no effect.
 *
 * Each file is checked once per release and process, and only the log changes: a check
 * never delays, changes or fails a render.
 *
 * @module rendering/orchestrator/unsupported-authoring
 */

import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import { resolve } from "#veryfront/extensions/contracts.ts";
import type { ASTNode, CodeParser } from "#veryfront/extensions/parser/index.ts";
import type { FileSystemAdapter } from "#veryfront/platform/adapters/base.ts";
import { extractExportNames } from "#veryfront/rendering/rsc/export-extractor.ts";
import { hasUseClientDirective } from "#veryfront/rendering/rsc/page-island.ts";
import { rendererLogger as logger } from "#veryfront/utils";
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
}

export interface UnsupportedAuthoringInput {
  projectId: string;
  /** A new release is checked again. Previews have none. */
  releaseId?: string;
  projectDir: string;
  fs: FileSystemAdapter | undefined;
  files: readonly AuthoredFile[];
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

async function checkFile(
  file: AuthoredFile,
  checks: { metadata: boolean; provider: boolean },
  input: UnsupportedAuthoringInput,
  warn: Warn,
): Promise<void> {
  const source = file.source ?? await input.fs?.readFile(file.path);
  if (!source || source.length > MAX_SOURCE_LENGTH) return;

  const mayExportMetadata = checks.metadata && /\b(?:metadata|generateMetadata)\b/.test(source);
  const mayProvide = checks.provider && source.includes("Provider") &&
    !hasUseClientDirective(source, file.path);
  if (!mayExportMetadata && !mayProvide) return;

  await ensureDefaultParserContracts();
  const name = relative(input.projectDir, file.path);
  if (mayExportMetadata) {
    const exported = await extractExportNames(source, file.path);
    const unused = METADATA_EXPORTS.find((candidate) => exported.includes(candidate));
    if (unused) {
      warn(
        `The "${unused}" export in ${name} does not set head tags. Set the title and other head tags with Head from "veryfront/head".`,
        { file: name },
      );
    }
  }
  const provider = mayProvide ? await findProvider(source, file.path) : undefined;
  if (provider) {
    warn(
      `${provider} in ${name} may not reach client components in the browser, because this layout runs on the server only. If they use its context, move it to a component that starts with "use client" and wraps the components that need it.`,
      { file: name },
    );
  }
}

/** Whether this is the first time, and remember it. */
function isFirst(...key: string[]): boolean {
  const entry = JSON.stringify(key);
  if (checked.has(entry)) return false;
  if (checked.size >= MAX_CHECKED_FILES) checked.delete(checked.values().next().value!);
  checked.add(entry);
  return true;
}

/** Check each script file once per release. Never throws or rejects. */
export async function warnAboutUnsupportedAuthoring(
  input: UnsupportedAuthoringInput,
  warn: Warn = (message, context) => logger.warn(message, context),
): Promise<void> {
  const scope = [input.projectId, input.releaseId ?? ""];
  for (const file of input.files) {
    if (!/\.[jt]sx?$/.test(file.path)) continue;
    const checks = {
      metadata: isFirst("metadata", ...scope, file.path),
      provider: file.staysOnServer === true && isFirst("provider", ...scope, file.path),
    };
    if (!checks.metadata && !checks.provider) continue;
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
