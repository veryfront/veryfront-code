import type { HistoricalToolOutputCompactionDiagnostic } from "./message-prep-types.ts";

/** @internal Record a historical tool output that was shortened or dropped. */
export function recordHistoricalToolOutputCompaction(
  diagnostics: HistoricalToolOutputCompactionDiagnostic[] | undefined,
  entry: Omit<HistoricalToolOutputCompactionDiagnostic, "source">,
): void {
  if (entry.retainedOutputChars >= entry.originalOutputChars) return;
  diagnostics?.push({ source: "provider", ...entry });
}
