/**
 * Advisory JSON snapshot benchmarks over a remote tool catalog shape. Compare
 * results on the same machine and runtime; correctness tests deliberately
 * impose no wall-clock thresholds.
 *
 * Run: deno bench --allow-all src/schemas/json-value.bench.ts
 */
import { snapshotBoundedJsonValue } from "./json-value.ts";

function toolSchema(tool: number): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    project_id: { type: "string", description: "Project id or slug" },
  };
  for (let field = 0; field < 12; field++) {
    properties[`field_${field}`] = {
      type: "object",
      description: `Field ${field} of tool ${tool}`,
      properties: {
        mode: { type: "string", enum: ["read", "write", "admin"] },
        items: { type: "array", items: { type: "object", properties: { n: { type: "number" } } } },
      },
    };
  }
  return { type: "object", properties, required: ["project_id"] };
}

for (const tools of [100, 700]) {
  const schemas = Array.from({ length: tools }, (_, tool) => toolSchema(tool));
  Deno.bench({
    name: `${tools} tool input schemas`,
    group: "catalog schema snapshot",
    baseline: tools === 100,
    fn() {
      for (const schema of schemas) {
        if (!snapshotBoundedJsonValue(schema).success) throw new Error("fixture rejected");
      }
    },
  });
}
