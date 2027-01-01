import type { getStdinReader } from "veryfront/internal/platform";
import type { ParsedArgs } from "#cli/shared/types";
import { suggestCommand } from "../../shared/suggest.ts";
import { parseArgsOrThrow } from "#cli/shared/args";
import { resolveManagementConfigNoModule } from "#cli/shared/config";
import { projectApiReference } from "#cli/shared/project-resolution";
import { getEnvironmentConfig } from "veryfront/config";
import {
  type ConnectionDeletion,
  type ConnectionStatus,
  createIntegrationClient,
  IntegrationApiError,
  type IntegrationCatalogEntry,
  type IntegrationClient,
  type IntegrationClientConnection,
  type IntegrationClientTool,
  type IntegrationDetails,
  type IntegrationSelectedReadiness,
} from "veryfront/integrations";
import { createIntegrationErrorContext } from "veryfront/internal/integrations/diagnostics";
import { MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH } from "../../../src/integrations/limits.ts";
import { parseIntegrationToolIdentity } from "../../../src/integrations/source-policy.ts";
import {
  defineError,
  INVALID_ARGUMENT,
  sanitizeTerminalDiagnosticText,
} from "veryfront/internal/errors";
import { exitProcess, registerTerminationSignals } from "#cli/utils";
import { trustOperatorConfiguredVeryfrontApiOrigins } from "#cli/outbound-fetch";
import {
  createSuccessEnvelope,
  getOutputPath,
  isJsonMode,
  outputJson,
} from "../../shared/json-output.ts";
import {
  connectCommand,
  INTEGRATION_SUBCOMMANDS,
  parseIntegrationArgs,
  projectFlag,
  readIntegrationCallArguments,
  requireDisconnectConnectionId,
  requireIntegrationTarget,
  runIntegrationOperation,
} from "./command.ts";
import { connectIntegration, type IntegrationConnectDependencies } from "./connect.ts";
import { formatIntegrationCallErrorOutput, formatIntegrationCallOutput } from "./call-output.ts";

const INTEGRATION_INTERRUPTED = defineError({
  slug: "integration-operation-interrupted",
  category: "RUNTIME",
  status: 499,
  title: "Integration operation interrupted",
  exitCode: 130,
});

export interface IntegrationCommandDependencies extends IntegrationConnectDependencies {
  getStdinReader?: typeof getStdinReader;
  resolveConfig?: typeof resolveManagementConfigNoModule;
  createClient?: typeof createIntegrationClient;
  registerSignals?: typeof registerTerminationSignals;
  exit?: (code: number) => void;
}

function catalogToolName(target: string, id: string): string {
  return id.startsWith(`${target}__`) ? id : `${target}__${id}`;
}

function toolListingMarker(requiresWrite: unknown): string | undefined {
  if (requiresWrite === true) return " [write]";
  if (requiresWrite === false) return "";
  return undefined;
}

function catalogSummary(description: unknown): string {
  return typeof description === "string" ? line(description) : "";
}

interface ToolListingMetadata {
  markers: Map<string, string>;
  summaries: Map<string, string>;
}

async function toolListingMetadata(
  client: Awaited<ReturnType<typeof createIntegrationClient>>,
  target: string,
): Promise<ToolListingMetadata> {
  const markers = new Map<string, string>();
  const summaries = new Map<string, string>();
  let catalog: IntegrationDetails;
  try {
    catalog = await client.getIntegration(target);
  } catch (error) {
    // Registered MCP servers are discoverable without a catalog entry.
    if (error instanceof IntegrationApiError && error.httpStatus === 404) {
      return { markers, summaries };
    }
    throw error;
  }
  for (const tool of Array.isArray(catalog.tools) ? catalog.tools : []) {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) continue;
    if (typeof tool.id !== "string") continue;
    const name = catalogToolName(target, tool.id);
    const marker = toolListingMarker(tool.requires_write);
    if (marker !== undefined) markers.set(name, marker);
    const summary = catalogSummary(tool.description);
    if (summary) summaries.set(name, summary);
  }
  return { markers, summaries };
}

function outputConnections(
  connections: IntegrationClientConnection[],
  command?: string,
  { status, search, scope }: { status?: string; search?: string; scope?: string } = {},
  commandForScope?: (scope: IntegrationClientConnection["scope"]) => string,
): void {
  const filters = [
    ["search", search],
    ["status", status],
    ["scope", scope],
  ].flatMap(([flag, value]) => value === undefined ? [] : [`--${flag} ${line(value)}`]);
  if (connections.length === 0 && filters.length) {
    console.log(`No connections match ${filters.join(" ")}.`);
    return;
  }
  if (connections.length === 0 && command) {
    console.log(`No connections found. Run ${command} to connect.`);
    return;
  }
  for (const connection of connections) {
    const name = typeof connection.display_name === "string"
      ? `  ${line(connection.display_name)}`
      : "";
    console.log(
      `${connection.id}  ${connection.scope}  ${connection.status}  ${connection.connection_generation_id}${name}`,
    );
  }
  if (commandForScope) {
    const expiredScopes = new Set(
      connections.filter((connection) => connection.status === "expired").map((row) => row.scope),
    );
    for (const scope of expiredScopes) {
      console.log(`Run ${commandForScope(scope)} to reconnect expired connections.`);
    }
  }
}

function line(value: string): string {
  return value.replace(/[\p{Cc}\s]+/gu, " ").trim();
}

function requiredArgumentsHint(schema: unknown): string {
  if (!schema || typeof schema !== "object" || !("required" in schema)) return "";
  if (!Array.isArray(schema.required)) return "";
  const names = schema.required.filter((key) => typeof key === "string").map(line).filter(Boolean);
  return names.length ? ` (requires ${names.join(", ")})` : "";
}

function formatListingRow(name: string, description: string, suffix: string): string {
  return (description ? `${name} - ${description}` : name) + suffix;
}

function catalogListingRows(target: string, tools: Record<string, unknown>[]): string[] {
  return tools.flatMap((tool) => {
    let name = typeof tool.name === "string" ? tool.name : "";
    if (typeof tool.id === "string" && tool.id.trim()) name = catalogToolName(target, tool.id);
    const displayName = line(name);
    if (!displayName) return [];
    const description = catalogSummary(tool.description);
    const marker = toolListingMarker(tool.requires_write) ?? " [unknown]";
    return [
      formatListingRow(displayName, description, requiredArgumentsHint(tool.input_schema) + marker),
    ];
  });
}

function outputSetupSteps(guide: IntegrationDetails["setup_guide"] | undefined): void {
  if (guide && typeof guide === "object" && !Array.isArray(guide) && Array.isArray(guide.steps)) {
    if (guide.steps.length) console.log("Setup:");
    for (const [index, step] of guide.steps.entries()) {
      if (
        step && typeof step === "object" && !Array.isArray(step) && typeof step.title === "string"
      ) {
        console.log(`${index + 1}. ${line(step.title)}`);
      }
    }
  }
}

function outputIntegrationDetails(details: IntegrationDetails, client: IntegrationClient): void {
  const name = line(details.name);
  const category = typeof details.category === "string" ? line(details.category) : "";
  const summaryName = name + (category ? ` (${category})` : "");
  const description = typeof details.description === "string" ? line(details.description) : "";
  console.log(description ? `${summaryName} - ${description}` : summaryName);
  outputSetupSteps(details.setup_guide);
  if (Array.isArray(details.env_vars)) {
    const names = details.env_vars.flatMap((variable) =>
      variable && typeof variable === "object" && !Array.isArray(variable) &&
        typeof variable.name === "string"
        ? [line(variable.name)]
        : []
    ).filter(Boolean);
    if (names.length) console.log(`Environment variables: ${names.join(", ")}`);
  }
  for (
    const [label, counts] of [
      ["Project connections", details.project_connections],
      ["Your connections", details.project_user_connections],
    ] as const
  ) {
    if (!counts || typeof counts !== "object" || Array.isArray(counts)) continue;
    if (
      typeof counts.connected !== "number" || typeof counts.expired !== "number" ||
      typeof counts.disconnected !== "number"
    ) continue;
    console.log(
      `${label}: ${counts.connected} connected, ${counts.expired} expired, ${counts.disconnected} disconnected`,
    );
  }
  const count = Array.isArray(details.tools) ? details.tools.length : 0;
  const project = projectFlag(client.project?.slug);
  console.log(`Tools: ${count}. Run veryfront integration tools ${name}${project} to list tools.`);
  if (details.credential_requirement?.mode === "oauth_connection") {
    console.log(`Connect: ${connectCommand(client, name)}`);
  }
}

interface StatusOutput {
  status: Pick<ConnectionStatus, "integration" | "scope" | "connected">;
  connections: IntegrationClientConnection[];
  selected_connection?: IntegrationClientConnection;
  next_step?: string;
}

function outputStatus(result: StatusOutput): void {
  const { integration, scope, connected } = result.status;
  console.log(`${integration} (${scope}): ${connected ? "connected" : "not connected"}`);
  outputConnections(result.connections);
  if (result.selected_connection) {
    console.log(`Selected connection: ${result.selected_connection.id}`);
  }
  if (result.next_step) console.log(result.next_step);
}

function outputToolStatus(readiness: IntegrationSelectedReadiness): void {
  const { selection, account, local_eligibility: eligibility } = readiness;
  console.log(`${line(selection.tool_name)}: ${line(selection.state)}`);
  if (selection.connection_id) {
    const scope = selection.scope ? ` (${line(selection.scope)})` : "";
    console.log(`Connection: ${line(selection.connection_id)}${scope}`);
  } else if (selection.scope) {
    console.log(`Scope: ${line(selection.scope)}`);
  }
  if (account.display_name) console.log(`Account: ${line(account.display_name)}`);
  console.log(`Local eligibility: ${line(eligibility.state)}`);
  for (const blocker of eligibility.blockers) console.log(`Blocker: ${line(blocker)}`);
  for (const check of eligibility.pending_checks) console.log(`Pending check: ${line(check)}`);
  console.log("Provider not checked.");
}

function unexpectedPositionals(subcommand: string, extras: ParsedArgs["_"]): string {
  if (isJsonMode()) return "Unexpected positional arguments. See veryfront integration --help.";
  const names = extras.map((value) =>
    JSON.stringify(sanitizeTerminalDiagnosticText(String(value)))
  );
  const count = subcommand === "list" ? "no" : "one";
  const target = subcommand === "call" ? "canonical tool name" : "integration name";
  // Guidance comes first: the CLI boundary redacts and truncates the detail, which only
  // cuts the end, so user-supplied values go last.
  return `veryfront integration ${subcommand} takes ${count} ${target}. ` +
    `See veryfront integration --help. Unexpected positional arguments: ${names.join(", ")}.`;
}

export async function handleIntegrationCommand(
  args: ParsedArgs,
  dependencies: IntegrationCommandDependencies = {},
): Promise<void> {
  // A local command: trust the shell-exported Veryfront API origin, such as a
  // staging API that resolves to a private address.
  trustOperatorConfiguredVeryfrontApiOrigins();
  const subcommand = args._[1];
  if (!INTEGRATION_SUBCOMMANDS.some((command) => command === subcommand)) {
    const suggestion = typeof subcommand === "string"
      ? suggestCommand(subcommand, [...INTEGRATION_SUBCOMMANDS])[0]
      : undefined;
    throw INVALID_ARGUMENT.create({
      detail: `${subcommand === undefined ? "Missing" : "Unknown"} integration subcommand. ` +
        `Valid subcommands: ${INTEGRATION_SUBCOMMANDS.join(", ")}. ` +
        (suggestion ? `Did you mean ${suggestion}? ` : "") +
        "See veryfront integration --help.",
    });
  }
  if (args.kind !== undefined && args.kind !== "read" && args.kind !== "write") {
    throw INVALID_ARGUMENT.create({ detail: "--kind must be read or write." });
  }
  const options = parseArgsOrThrow(parseIntegrationArgs, "integration", args);
  const extras = args._.slice(options.subcommand === "list" ? 2 : 3);
  if (extras.length) {
    throw INVALID_ARGUMENT.create({
      detail: unexpectedPositionals(options.subcommand, extras),
    });
  }
  if (options.subcommand !== "list") requireIntegrationTarget(options);
  if (options.subcommand === "connect" && options.noBrowser && getOutputPath()) {
    throw INVALID_ARGUMENT.create({
      detail:
        "Headless connection handoffs cannot use --output; the ephemeral URL is returned only to the invoking terminal.",
    });
  }
  const allowed = (present: boolean, commands: string[], flag: string) => {
    if (present && !commands.includes(options.subcommand)) {
      throw INVALID_ARGUMENT.create({
        detail: `${flag} is not supported by this integration operation. ` +
          `Supported subcommands: ${commands.join(", ")}.`,
      });
    }
  };
  allowed(options.connectionId !== undefined, ["call", "status", "disconnect"], "--connection");
  allowed(options.toolName !== undefined, ["status"], "--tool");
  allowed(
    options.expectedConnectionGenerationId !== undefined,
    options.toolName ? ["call", "status"] : ["call"],
    "--expected-generation",
  );
  if (options.toolName) {
    const identity = options.toolName.length <= MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH
      ? parseIntegrationToolIdentity(options.toolName)
      : null;
    if (!identity || identity.integration !== options.target) {
      throw INVALID_ARGUMENT.create({
        detail: "--tool must use the selected integration namespace.",
      });
    }
    if (args.scope !== undefined) {
      throw INVALID_ARGUMENT.create({
        detail:
          "Use --connection to select an account with --tool; scope comes from the selected connection.",
      });
    }
  }
  if (options.expectedConnectionGenerationId !== undefined && options.connectionId === undefined) {
    throw INVALID_ARGUMENT.create({ detail: "--expected-generation requires --connection." });
  }
  allowed(options.argumentsJson !== undefined, ["call"], "--args");
  allowed(options.argumentsFile !== undefined, ["call"], "--args-file");
  allowed(options.search !== undefined, ["list", "connections", "tools"], "--search");
  allowed(options.status !== undefined, ["connections"], "--status");
  allowed(options.category !== undefined, ["list"], "--category");
  allowed(options.kind !== undefined, ["tools"], "--kind");
  allowed(options.noBrowser || options.redirectUri !== undefined || args.timeout !== undefined, [
    "connect",
  ], "Connect options");
  allowed(args.scope !== undefined, ["connect", "connections", "status", "disconnect"], "--scope");
  if (options.subcommand === "disconnect") requireDisconnectConnectionId(options);
  // Validate local input before resolving credentials or contacting the project API.
  const callArguments = options.subcommand === "call"
    ? await readIntegrationCallArguments(options, dependencies.getStdinReader)
    : undefined;
  const controller = new AbortController();
  let userInterrupted = false;
  const dispose = (dependencies.registerSignals ?? registerTerminationSignals)((signal) => {
    if (signal === "SIGINT") userInterrupted = true;
    controller.abort(new DOMException("Integration operation cancelled", "AbortError"));
  });
  try {
    const env = getEnvironmentConfig();
    const config = await (dependencies.resolveConfig ?? resolveManagementConfigNoModule)(
      options.projectDir,
      { ...env, ...(options.projectReference ? { projectSlug: options.projectReference } : {}) },
    );
    const client = await (dependencies.createClient ?? createIntegrationClient)({
      apiUrl: config.apiUrl,
      authToken: config.apiToken,
      projectReference: options.projectReference ?? projectApiReference(config),
      signal: controller.signal,
    });
    let result = options.subcommand === "connect"
      ? await connectIntegration(client, options, dependencies, controller.signal)
      : await runIntegrationOperation(options, client, callArguments);
    controller.signal.throwIfAborted();
    if (
      result && typeof result === "object" && "status" in result && result.status === "tool_error"
    ) {
      const identity = options.subcommand === "call" && options.target
        ? parseIntegrationToolIdentity(options.target)
        : null;
      const nextStep = identity && "condition" in result && result.condition &&
          typeof result.condition === "object" && "slug" in result.condition &&
          result.condition.slug === "provider-not-connected"
        ? connectCommand(client, identity.integration)
        : undefined;
      const envelope = {
        success: false as const,
        command: "integration",
        error: {
          code: "INTEGRATION_TOOL_ERROR",
          slug: "integration-tool-error",
          message: "The integration tool returned an error.",
        },
        data: result,
        ...(nextStep ? { next_step: nextStep } : {}),
      };
      if (isJsonMode()) await outputJson(envelope);
      else console.log(formatIntegrationCallErrorOutput(result, envelope.error.message, nextStep));
      (dependencies.exit ?? exitProcess)(1);
      return;
    }
    if (options.subcommand === "connections") {
      const { connections } = result as { connections: IntegrationClientConnection[] };
      // Only an explicit --scope filters the inventory. Other operations default to user.
      const rows = args.scope === undefined
        ? connections
        : connections.filter((row) => row.scope === options.scope);
      if (isJsonMode()) {
        const target = requireIntegrationTarget(options);
        const expiredScopes = new Set(
          rows.filter((row) => row.status === "expired").map((row) => row.scope),
        );
        let nextStep: string | undefined;
        if (expiredScopes.size) {
          nextStep = [...expiredScopes].map((scope) => connectCommand(client, target, scope)).join(
            "\n",
          );
        } else if (
          rows.length === 0 && options.search === undefined && options.status === undefined &&
          args.scope === undefined
        ) {
          nextStep = connectCommand(client, target, options.scope);
        }
        await outputJson(createSuccessEnvelope("integration", {
          connections: rows,
          ...(nextStep ? { next_step: nextStep } : {}),
        }));
      } else {
        outputConnections(
          rows,
          connectCommand(client, requireIntegrationTarget(options), options.scope),
          { ...options, scope: args.scope === undefined ? undefined : options.scope },
          (scope) => connectCommand(client, requireIntegrationTarget(options), scope),
        );
      }
      return;
    }
    const toolListing = options.subcommand === "tools"
      ? result as { tools: IntegrationClientTool[] }
      : undefined;
    const metadata = toolListing?.tools.length && (options.kind || !isJsonMode())
      ? await toolListingMetadata(client, requireIntegrationTarget(options))
      : undefined;
    let unclassifiedCount = 0;
    if (toolListing && options.kind && metadata) {
      const { markers } = metadata;
      const selectedMarker = options.kind === "write" ? " [write]" : "";
      unclassifiedCount = toolListing.tools.filter((tool) => !markers.has(tool.name)).length;
      result = {
        ...toolListing,
        tools: toolListing.tools.filter((tool) => markers.get(tool.name) === selectedMarker),
        ...(unclassifiedCount > 0 ? { excluded_unclassified: unclassifiedCount } : {}),
      };
    }
    if (isJsonMode()) await outputJson(createSuccessEnvelope("integration", result));
    else if (options.subcommand === "disconnect") {
      const { id, status, providerRevoked } = result as ConnectionDeletion;
      const warning = providerRevoked
        ? ""
        : "  Provider revocation unconfirmed. Check access in your provider account.";
      console.log(
        `${requireIntegrationTarget(options)}  ${id}  ${options.scope}  ${status}${warning}`,
      );
    } else if (options.subcommand === "connect") {
      const target = requireIntegrationTarget(options);
      const status = (result as { status: string }).status;
      const messages: Record<string, string> = {
        connection_observed: "connected",
        setup_required: "setup required",
        unsupported_auth: "connection method not supported",
      };
      console.log(
        `${target} (${options.scope}): ${messages[status] ?? "connection not confirmed"}`,
      );
      const project = projectFlag(client.project?.slug);
      const next = status === "setup_required" || status === "unsupported_auth"
        ? `get ${target}${project}`
        : `status ${target}${project} --scope ${options.scope}`;
      console.log(`Next: veryfront integration ${next}`);
    } else if (options.subcommand === "status" && options.toolName) {
      const { selected_readiness } = result as { selected_readiness: IntegrationSelectedReadiness };
      outputToolStatus(selected_readiness);
    } else if (options.subcommand === "status") {
      outputStatus(result as StatusOutput);
    } else if (options.subcommand === "list" || options.subcommand === "tools") {
      const listing = result as {
        integrations?: IntegrationCatalogEntry[];
        tools?: IntegrationClientTool[];
        next_step?: string;
        connected?: boolean;
        catalog_tools?: Record<string, unknown>[];
      };
      const rows = options.subcommand === "list" ? listing.integrations! : listing.tools!;
      const catalogRows = options.subcommand === "tools" && listing.connected === false
        ? catalogListingRows(requireIntegrationTarget(options), listing.catalog_tools ?? [])
        : [];
      if (rows.length === 0 && catalogRows.length === 0) {
        const noun = options.subcommand === "list" ? "integrations" : "tools";
        const filters = [
          ["search", options.search],
          ["category", options.category],
          ["kind", options.kind],
        ].flatMap(([flag, value]) => value === undefined ? [] : [`--${flag} ${line(value)}`]);
        console.log(
          filters.length ? `No ${noun} match ${filters.join(" ")}.` : `No ${noun} found.`,
        );
        if (options.subcommand === "list" && options.category !== undefined) {
          try {
            const categories = new Set<string>();
            for await (const integration of client.listIntegrations()) {
              const category = typeof integration.category === "string"
                ? line(integration.category)
                : "";
              if (category) categories.add(category);
            }
            if (categories.size) {
              console.log(
                `Available categories: ${
                  [...categories].sort((a, b) => a.localeCompare(b)).join(", ")
                }.`,
              );
            }
          } catch {
            // Advisory only: keep the successful empty listing result.
            controller.signal.throwIfAborted();
          }
        }
      }
      for (const row of rows) {
        const category = options.subcommand === "list" && typeof row.category === "string"
          ? line(row.category)
          : "";
        const name = line(row.name) + (category ? ` (${category})` : "");
        const marker = metadata ? metadata.markers.get(row.name) ?? " [unknown]" : "";
        const hint = options.subcommand === "tools" ? requiredArgumentsHint(row.inputSchema) : "";
        const description = metadata?.summaries.get(row.name) ?? line(row.description);
        console.log(formatListingRow(name, description, hint + marker));
      }
      if (unclassifiedCount > 0) {
        const noun = unclassifiedCount === 1 ? "tool" : "tools";
        console.log(
          `Excluded ${unclassifiedCount} ${noun} with unknown read/write classification.`,
        );
      }
      for (const row of catalogRows) console.log(row);
      if (listing.next_step) console.log(listing.next_step);
    } else if (options.subcommand === "get") {
      outputIntegrationDetails(result as IntegrationDetails, client);
    } else if (options.subcommand === "call") console.log(formatIntegrationCallOutput(result));
    else console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    if (!userInterrupted) throw error;
    // Keep only validated outcome facts. Native Problem/consent data and causes
    // must not enter CLI diagnostics when a user cancels the operation.
    throw INTEGRATION_INTERRUPTED.create({
      context: createIntegrationErrorContext({
        interrupted: true,
        outcomeUnknown: error instanceof IntegrationApiError && error.outcomeUnknown,
      }),
    });
  } finally {
    dispose();
  }
}
