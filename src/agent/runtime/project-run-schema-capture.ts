/**
 * Project-defined tasks and workflows capture schemas; fixed internal tasks do not.
 *
 * A tool run carries the tool's own declared schemas, not a run contract the
 * control plane pins, so it captures nothing either (veryfront-issue-inbox#6076).
 */
export function requiresProjectRunSchemaCapture(
  kind: "task" | "workflow" | "tool",
  target: string,
): boolean {
  if (kind === "tool") return false;
  return kind === "workflow" || ![
    "task:eval",
    "task:knowledge-ingest",
    "task:release-asset-build",
    "task:dependency-artifact-build",
    "task:style-artifact-build",
  ].includes(target);
}
