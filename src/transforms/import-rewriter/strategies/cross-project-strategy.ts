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
import { isFrameworkSourcePath } from "#veryfront/platform/compat/framework-source-resolver.ts";
import { recordProjectImportDiagnostic } from "#veryfront/transforms/shared/source-diagnostics.ts";

export { isCrossProjectImport };

export class CrossProjectStrategy implements ImportRewriteStrategy {
  readonly name = "cross-project";
  readonly priority = 4;

  matches(specifier: string, _ctx: RewriteContext): boolean {
    return isCrossProjectImport(specifier);
  }

  rewrite(info: ImportSpecifierInfo, ctx: RewriteContext): RewriteResult {
    const error = unsupportedCrossProjectImportError(info.specifier);
    if (!isFrameworkSourcePath(ctx.filePath)) {
      recordProjectImportDiagnostic(error, ctx.filePath, ctx.projectDir);
    }
    throw error;
  }
}

export const crossProjectStrategy = new CrossProjectStrategy();
