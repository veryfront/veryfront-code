/**
 * Generates src/integrations/_data.ts and summary metadata from connector.json + SVG files.
 * Validates every connector against the Zod schema at build time.
 *
 * Usage:
 *   deno run -A scripts/build/generate-integrations-module.ts [--check]
 */

import { createZodAdapter } from "../../extensions/ext-schema-zod/src/adapter.ts";
import { register, tryResolve } from "../../src/extensions/contracts.ts";
import type { SchemaValidator } from "../../src/extensions/schema/index.ts";
import { IntegrationConfigSchema } from "../../src/integrations/schema.ts";
import type { IntegrationConfig } from "../../src/integrations/schema.ts";
import { formatGeneratedModuleEntries } from "./integrations-module-format.ts";

if (!tryResolve<SchemaValidator>("SchemaValidator")) {
  register<SchemaValidator>("SchemaValidator", createZodAdapter());
}

const integrationsDir = "./templates/integrations";
const dataPath = "./src/integrations/_data.ts";
const summaryPath = "./src/integrations/_tool_summaries.ts";

const connectors: IntegrationConfig[] = [];
const icons: [string, string][] = [];
const historicalToolSummaries: [
  string,
  NonNullable<
    NonNullable<IntegrationConfig["tools"][number]["endpoint"]>["response"]
  >["historicalSummary"],
][] = [];
const errors: string[] = [];

function getNamespacedToolId(connectorName: string, toolId: string): string {
  const prefix = `${connectorName}__`;
  return toolId.startsWith(prefix) ? toolId : `${prefix}${toolId}`;
}

function normalizeConnectorToolIds(
  connector: IntegrationConfig,
): IntegrationConfig {
  return {
    ...connector,
    tools: connector.tools.map((tool) =>
      tool.id ? { ...tool, id: getNamespacedToolId(connector.name, tool.id) } : tool
    ),
  };
}

for await (const entry of Deno.readDir(integrationsDir)) {
  if (!entry.isDirectory || entry.name === "_base") continue;

  const dirPath = `${integrationsDir}/${entry.name}`;

  try {
    const raw = await Deno.readTextFile(`${dirPath}/connector.json`);
    const json = JSON.parse(raw);

    if (json.internal) continue;

    // Strip fields not needed in the runtime module
    if (json.auth) {
      const { callbackPath: _, ...rest } = json.auth;
      json.auth = rest;
    }
    delete json.internal;
    delete json.version;
    // Keep setup guides in the runtime catalog — they power the
    // missing-credentials UX in chat (how a user obtains each key).
    const setupGuide = json.setupGuide ?? json.SETUP_GUIDE;
    // Markdown-string guides (legacy authoring style) are wrapped as a single
    // step so they still reach the missing-credentials UX.
    if (typeof setupGuide === "object" && setupGuide !== null) {
      // Drop explicit nulls (legacy authoring) so optional fields validate.
      json.setupGuide = {
        ...setupGuide,
        steps: (setupGuide.steps ?? []).map((step: Record<string, unknown>) =>
          Object.fromEntries(
            Object.entries(step).filter(([, value]) => value !== null && value !== undefined),
          )
        ),
      };
    } else if (typeof setupGuide === "string" && setupGuide.length > 0) {
      // Markdown-string guides (legacy authoring style) become a single step.
      json.setupGuide = {
        steps: [{ title: "Setup guide", description: setupGuide }],
      };
    } else {
      json.setupGuide = undefined;
    }
    delete json.SETUP_GUIDE;

    const result = IntegrationConfigSchema.safeParse(json);

    if (!result.success) {
      errors.push(
        `${entry.name}: ${
          result.error.issues.map((i) => `${i.path.join(".")} — ${i.message}`)
            .join(", ")
        }`,
      );
      continue;
    }

    const connector = normalizeConnectorToolIds(result.data);

    connectors.push(connector);
    for (const tool of connector.tools) {
      const historicalSummary = tool.endpoint?.response?.historicalSummary;
      if (!tool.id || !historicalSummary) continue;
      historicalToolSummaries.push([
        getNamespacedToolId(connector.name, tool.id),
        historicalSummary,
      ]);
    }

    if (connector.icon) {
      try {
        const svg = await Deno.readTextFile(`${dirPath}/${connector.icon}`);
        icons.push([connector.name, svg]);
      } catch {
        errors.push(
          `${entry.name}: icon "${connector.icon}" declared but file not found`,
        );
      }
    }
  } catch { /* no connector.json */ }
}

if (errors.length > 0) {
  console.error("❌ Validation errors:");
  for (const e of errors) console.error(`  ${e}`);
  Deno.exit(1);
}

connectors.sort((a, b) => a.name.localeCompare(b.name));
icons.sort((a, b) => a[0].localeCompare(b[0]));
historicalToolSummaries.sort((a, b) => a[0].localeCompare(b[0]));

const connectorLines = formatGeneratedModuleEntries(
  connectors.map((c) => `  ${JSON.stringify(c)}`),
);

const iconLines = formatGeneratedModuleEntries(
  icons.map(([name, svg]) => `  ${JSON.stringify(name)}: ${JSON.stringify(svg)}`),
);

const historicalToolSummaryLines = formatGeneratedModuleEntries(
  historicalToolSummaries.map(([toolName, summary]) =>
    `  ${JSON.stringify(toolName)}: ${JSON.stringify(summary)}`
  ),
);

const dataSource = `// Auto-generated — do not edit
import type { IntegrationConfig } from "./schema.ts";

export const connectors: IntegrationConfig[] = [
${connectorLines}
];

export const icons: Record<string, string> = {
${iconLines}
};
`;

const summarySource = `// Auto-generated — do not edit
import type { IntegrationEndpointHistoricalSummary } from "./schema.ts";

export const historicalToolSummaries: Record<string, IntegrationEndpointHistoricalSummary> = {
${historicalToolSummaryLines}
};
`;

// Format in memory so --check never rewrites the committed modules.
async function formatSource(source: string): Promise<string> {
  const child = new Deno.Command(Deno.execPath(), {
    args: ["fmt", "--ext=ts", "-"],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(source));
  await writer.close();
  const result = await child.output();
  if (!result.success) {
    throw new Error("Failed to format generated integration modules");
  }
  return new TextDecoder().decode(result.stdout);
}

const outputs = [
  [dataPath, await formatSource(dataSource)],
  [summaryPath, await formatSource(summarySource)],
];
if (Deno.args.includes("--check")) {
  const stale: string[] = [];
  for (const [path, source] of outputs) {
    const existing = await Deno.readTextFile(path).catch((error) => {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    });
    if (existing !== source) stale.push(path);
  }
  if (stale.length > 0) {
    console.error(
      `${stale.join(", ")} is stale. Run deno run -A scripts/build/generate-integrations-module.ts.`,
    );
    Deno.exit(1);
  }
  console.log("Generated integration modules are current.");
} else {
  for (const [path, source] of outputs) await Deno.writeTextFile(path, source);
  console.log(
    `Generated ${dataPath} (${connectors.length} connectors, ${icons.length} icons)`,
  );
  console.log(
    `Generated ${summaryPath} (${historicalToolSummaries.length} summary contracts)`,
  );
}
