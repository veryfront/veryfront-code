import { defineSchema, lazySchema } from "veryfront/schemas";
import type { InferSchema } from "veryfront/extensions/schema";
import { CommonArgs, createArgParser } from "#cli/shared/args";
import { createFileSystem, getStdinReader, type StdinReader } from "veryfront/internal/platform";
import { INVALID_ARGUMENT } from "veryfront/errors";
import {
  type ConnectionStatus,
  type IntegrationClient,
  MAX_INTEGRATION_CALL_REQUEST_BYTES,
} from "veryfront/integrations";
import { MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH } from "../../../src/integrations/limits.ts";
import { parseIntegrationToolIdentity } from "../../../src/integrations/source-policy.ts";
import { INTEGRATION_SUBCOMMANDS } from "./subcommands.ts";

export { INTEGRATION_SUBCOMMANDS };

const schema = defineSchema((v) =>
  v.object({
    subcommand: v.enum(INTEGRATION_SUBCOMMANDS),
    target: v.string().min(1).optional(),
    projectReference: v.string().min(1).optional(),
    projectDir: v.string().optional(),
    scope: v.enum(["user", "project"]).default("user"),
    connectionId: v.string().uuid().optional(),
    expectedConnectionGenerationId: v.string().uuid().optional(),
    argumentsJson: v.string().optional(),
    argumentsFile: v.string().optional(),
    search: v.string().optional(),
    status: v.string().regex(
      /^(connected|expired|disconnected)(,(connected|expired|disconnected))*$/,
      "--status must be a comma-separated list of connected, expired or disconnected.",
    ).optional(),
    category: v.string().regex(
      /^[a-z0-9-]+$/,
      "--category accepts only lowercase letters, digits and hyphens.",
    ).optional(),
    kind: v.enum(["read", "write"]).optional(),
    toolName: v.string().min(1).optional(),
    noBrowser: v.boolean().default(false),
    redirectUri: v.string().optional(),
    timeout: v.number().int().min(1).max(3600).default(300),
  })
);
export type IntegrationCommandOptions = InferSchema<ReturnType<typeof schema>>;
export const parseIntegrationArgs = createArgParser(lazySchema(schema), {
  subcommand: { keys: [], type: "string", positional: 0 },
  target: { keys: [], type: "string", positional: 1 },
  projectReference: CommonArgs.projectSlug,
  projectDir: CommonArgs.projectDir,
  scope: { keys: ["scope"], type: "string" },
  connectionId: { keys: ["connection"], type: "string" },
  expectedConnectionGenerationId: { keys: ["expected-generation"], type: "string" },
  argumentsJson: { keys: ["args"], type: "string" },
  argumentsFile: { keys: ["args-file"], type: "string" },
  search: { keys: ["search"], type: "string" },
  status: { keys: ["status"], type: "string" },
  category: { keys: ["category"], type: "string" },
  kind: { keys: ["kind"], type: "string" },
  toolName: { keys: ["tool"], type: "string" },
  noBrowser: { keys: ["no-browser"], type: "boolean" },
  redirectUri: { keys: ["redirect-uri"], type: "string" },
  timeout: { keys: ["timeout"], type: "number" },
}, { rejectUnknown: true });
/** The JSON the CLI prints for a connection status: both ID spellings, only when connected. */
export function connectionStatusOutput(
  { connectionId, connectionGenerationId, ...status }: ConnectionStatus,
): Record<string, unknown> {
  return connectionId && connectionGenerationId
    ? {
      ...status,
      connectionId,
      connectionGenerationId,
      connection_id: connectionId,
      connection_generation_id: connectionGenerationId,
    }
    : { ...status };
}
export async function collectIntegrationRows<T>(rows: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const row of rows) result.push(row);
  return result;
}
export function requireIntegrationTarget(options: IntegrationCommandOptions): string {
  if (!options.target) {
    throw INVALID_ARGUMENT.create({ detail: "An integration or canonical tool name is required." });
  }
  const valid = options.subcommand === "call"
    ? options.target.length <= MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH &&
      parseIntegrationToolIdentity(options.target) !== null
    : /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(options.target);
  if (!valid) {
    throw INVALID_ARGUMENT.create({
      detail: options.subcommand === "call"
        ? "Tool name must use canonical integration__tool_id format."
        : "Integration name must be a canonical identifier.",
    });
  }
  return options.target;
}

export function requireDisconnectConnectionId(options: IntegrationCommandOptions): string {
  if (!options.connectionId) {
    throw INVALID_ARGUMENT.create({ detail: "Disconnect requires --connection <uuid>." });
  }
  return options.connectionId;
}

/** Only include a resolved project slug in copyable commands, never a local path. */
export function projectFlag(slug: string | undefined): string {
  return slug && /^[a-z0-9][a-z0-9-]*$/.test(slug) ? ` --project ${slug}` : "";
}

export function connectCommand(
  client: IntegrationClient,
  target: string,
  scope: "user" | "project" = "user",
): string {
  const selection = projectFlag(client.project?.slug);
  return `veryfront integration connect ${target}${selection}${
    scope === "project" ? " --scope project" : ""
  }`;
}

/**
 * Explain an empty tool list for an integration the project has not connected.
 *
 * The project tool list holds only the tools of connected integrations, so an
 * unconnected one answers with no tools although the catalog defines them.
 * Additive fields keep `tools` meaning "callable now" for existing consumers.
 * The explanation is advisory: if either lookup fails, the command returns the
 * empty list as before instead of failing. A project-credentials connector is
 * set up with environment variables, not `connect`, so it gets no hint.
 */
async function describeUnconnectedTools(
  client: IntegrationClient,
  options: IntegrationCommandOptions,
  target: string,
): Promise<Record<string, unknown>> {
  const search = options.search;
  const connections = await collectIntegrationRows(client.listConnections(target));
  if (connections.some((row) => row.status === "connected")) return {};

  const details = await client.getIntegration(target);
  if (details.credential_requirement?.mode !== "oauth_connection") return {};
  const needle = search?.toLowerCase();
  const catalogTools = (Array.isArray(details.tools) ? details.tools : []).filter((tool) => {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) return false;
    if (options.kind && tool.requires_write !== (options.kind === "write")) return false;
    if (!needle) return true;
    const { id, name } = tool as Record<string, unknown>;
    return [id, name].some((value) =>
      typeof value === "string" && value.toLowerCase().includes(needle)
    );
  });
  return {
    connected: false,
    catalog_tools: catalogTools,
    next_step: `Connect ${target} first: run ${
      connectCommand(client, target)
    }, then run this command again.`,
  };
}

async function readStdinArguments(reader: StdinReader): Promise<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      if (!value) continue;
      bytes += value.byteLength;
      if (bytes > MAX_INTEGRATION_CALL_REQUEST_BYTES) {
        throw new RangeError("Stdin exceeds the byte limit");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function readArgumentFile(path: string, stdin: typeof getStdinReader): Promise<string> {
  try {
    if (path === "-") return await readStdinArguments(stdin());
    const fs = createFileSystem();
    if (!fs.readFileBytesWithinLimit) throw new Error("Bounded reads are unavailable");
    const bytes = await fs.readFileBytesWithinLimit(path, MAX_INTEGRATION_CALL_REQUEST_BYTES);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw INVALID_ARGUMENT.create({
      detail: error instanceof RangeError
        ? "--args-file exceeds the integration call byte limit."
        : "Cannot read --args-file. Supply a UTF-8 file or use - for stdin.",
    });
  }
}

export async function readIntegrationCallArguments(
  options: IntegrationCommandOptions,
  stdin = getStdinReader,
): Promise<Record<string, unknown>> {
  if (options.argumentsFile !== undefined && options.argumentsJson !== undefined) {
    throw INVALID_ARGUMENT.create({ detail: "Use either --args or --args-file." });
  }
  const { argumentsFile } = options;
  const flag = argumentsFile === undefined ? "--args" : "--args-file";
  const text = argumentsFile === undefined
    ? options.argumentsJson ?? "{}"
    : await readArgumentFile(argumentsFile, stdin);
  if (
    argumentsFile === undefined &&
    new TextEncoder().encode(text).byteLength > MAX_INTEGRATION_CALL_REQUEST_BYTES
  ) {
    throw INVALID_ARGUMENT.create({ detail: "--args exceeds the integration call byte limit." });
  }
  let args: unknown;
  try {
    args = JSON.parse(text);
  } catch {
    throw INVALID_ARGUMENT.create({ detail: `${flag} must contain a valid JSON object.` });
  }
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw INVALID_ARGUMENT.create({ detail: `${flag} must contain a JSON object.` });
  }
  return args as Record<string, unknown>;
}

export async function runIntegrationOperation(
  options: IntegrationCommandOptions,
  client: IntegrationClient,
  callArguments?: Record<string, unknown>,
): Promise<unknown> {
  if (options.subcommand === "list") {
    return {
      integrations: await collectIntegrationRows(
        client.listIntegrations({ search: options.search, category: options.category }),
      ),
    };
  }
  const target = requireIntegrationTarget(options);
  switch (options.subcommand) {
    case "get":
      return client.getIntegration(target);
    case "disconnect":
      return client.deleteConnection(target, requireDisconnectConnectionId(options), options.scope);
    case "connections":
      return {
        connections: await collectIntegrationRows(client.listConnections(target, {
          ...(options.status !== undefined ? { status: options.status } : {}),
          ...(options.search !== undefined ? { search: options.search } : {}),
        })),
      };
    case "tools": {
      const tools = await collectIntegrationRows(
        client.listTools(target, { name: options.search }),
      );
      if (tools.length > 0) return { tools };
      let unconnected: Record<string, unknown> = {};
      try {
        unconnected = await describeUnconnectedTools(client, options, target);
      } catch {
        // Advisory only: keep the result the command returned before.
      }
      return { tools, ...unconnected };
    }
    case "status": {
      if (options.toolName) {
        return {
          selected_readiness: await client.checkReadiness(options.toolName, {
            ...(options.connectionId ? { connectionId: options.connectionId } : {}),
            ...(options.expectedConnectionGenerationId
              ? { expectedConnectionGenerationId: options.expectedConnectionGenerationId }
              : {}),
          }),
        };
      }
      const status = await client.getConnectionStatus(target, options.scope);
      const connections = await collectIntegrationRows(client.listConnections(target));
      const selected = options.connectionId
        ? connections.find((row) => row.id === options.connectionId && row.scope === options.scope)
        : undefined;
      if (options.connectionId && !selected) {
        const otherScopeConnection = connections.find((row) => row.id === options.connectionId);
        throw INVALID_ARGUMENT.create({
          detail: otherScopeConnection
            ? `Connection ${options.connectionId} is in ${otherScopeConnection.scope} scope; add --scope ${otherScopeConnection.scope}.`
            : "The selected connection is not visible in the requested scope.",
        });
      }
      let nextStep: string | undefined;
      if (
        !status.connected &&
        !connections.some((row) => row.scope === options.scope && row.status === "connected")
      ) {
        try {
          const details = await client.getIntegration(target);
          if (details.credential_requirement?.mode === "oauth_connection") {
            nextStep = `Connect ${target} first: run ${
              connectCommand(client, target, options.scope)
            }, then run this command again.`;
          }
        } catch {
          // Advisory only: keep a successful status result when metadata is unavailable.
        }
      }
      return {
        status: connectionStatusOutput(status),
        connections,
        ...(selected ? { selected_connection: selected } : {}),
        ...(nextStep ? { next_step: nextStep } : {}),
      };
    }
    case "call": {
      const args = callArguments ?? await readIntegrationCallArguments(options);
      return client.runTool(target, args, {
        connectionId: options.connectionId,
        ...(options.expectedConnectionGenerationId !== undefined
          ? { expectedConnectionGenerationId: options.expectedConnectionGenerationId }
          : {}),
      });
    }
    default:
      throw INVALID_ARGUMENT.create({ detail: "Connect requires the bounded handoff adapter." });
  }
}
