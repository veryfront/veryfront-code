/**
 * Warns a developer about page and layout code that has no effect.
 *
 * Each file is checked once per process, and only the log changes: a check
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

/** Bounds the memory: files after this many go unchecked. */
const MAX_CHECKED_FILES = 20_000;
/** Parsing a larger file would hold up other requests. */
const MAX_SOURCE_LENGTH = 100_000;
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
  projectDir: string;
  fs: FileSystemAdapter | undefined;
  files: readonly AuthoredFile[];
}

function elementName(node: ASTNode | undefined): string {
  if (node?.type === "JSXMemberExpression") return elementName(node.property as ASTNode);
  return typeof node?.name === "string" ? node.name : "";
}

async function findProvider(source: string, filePath: string): Promise<string | undefined> {
  const parser = resolve<CodeParser>("CodeParser");
  let provider: string | undefined;
  parser.traverse(await parser.parse({ code: source, filePath }), {
    JSXOpeningElement({ node }) {
      const name = elementName(node.name as ASTNode);
      if (name.endsWith("Provider")) provider ??= name;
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
        `The "${unused}" export in ${name} has no effect. Set the title and other head tags with Head from "veryfront/head".`,
        { file: name },
      );
    }
  }
  const provider = mayProvide ? await findProvider(source, file.path) : undefined;
  if (provider) {
    warn(
      `${provider} in ${name} does not reach client components in the browser, because this layout runs on the server only. Move it to a component that starts with "use client" and wraps the components that need it.`,
      { file: name },
    );
  }
}

/** Whether this is the first time, and remember it. */
function isFirst(...key: string[]): boolean {
  const entry = JSON.stringify(key);
  if (checked.has(entry) || checked.size >= MAX_CHECKED_FILES) return false;
  checked.add(entry);
  return true;
}

/** Check each script file once. Never throws or rejects. */
export async function warnAboutUnsupportedAuthoring(
  input: UnsupportedAuthoringInput,
  warn: Warn = (message, context) => logger.warn(message, context),
): Promise<void> {
  for (const file of input.files) {
    if (!/\.[jt]sx?$/.test(file.path)) continue;
    const checks = {
      metadata: isFirst("metadata", input.projectId, file.path),
      provider: file.staysOnServer === true && isFirst("provider", input.projectId, file.path),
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
