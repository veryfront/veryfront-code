/**
 * Cross-project import refusal strategy.
 *
 * Priority: 4
 * Handles: myproject@1.0.0/@/path, myproject/@/path
 *
 * No server resolves these imports, so both targets fail the transform with
 * one error instead of emitting an address nothing answers.
 */

import type {
  ImportRewriteStrategy,
  ImportSpecifierInfo,
  RewriteContext,
  RewriteResult,
} from "../types.ts";
import {
  isCrossProjectImport,
  unsupportedCrossProjectImportError,
} from "#veryfront/transforms/shared/cross-project-import.ts";

export { isCrossProjectImport };

export class CrossProjectStrategy implements ImportRewriteStrategy {
  readonly name = "cross-project";
  readonly priority = 4;

  matches(specifier: string, _ctx: RewriteContext): boolean {
    return isCrossProjectImport(specifier);
  }

  rewrite(info: ImportSpecifierInfo, ctx: RewriteContext): RewriteResult {
    throw unsupportedCrossProjectImportError(info.specifier, ctx.filePath);
  }
}

export const crossProjectStrategy = new CrossProjectStrategy();
