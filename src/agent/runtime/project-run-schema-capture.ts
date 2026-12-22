/** Project-defined tasks and workflows capture schemas; fixed internal tasks do not. */
export function requiresProjectRunSchemaCapture(
  kind: "task" | "workflow",
  target: string,
): boolean {
  return kind === "workflow" || ![
    "task:eval",
    "task:knowledge-ingest",
    "task:release-asset-build",
    "task:dependency-artifact-build",
    "task:style-artifact-build",
  ].includes(target);
}
