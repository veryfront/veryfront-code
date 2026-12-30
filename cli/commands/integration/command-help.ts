import type { CommandHelp } from "../../help/types.ts";
import { INTEGRATION_SUBCOMMANDS } from "./subcommands.ts";

export const integrationHelp: CommandHelp = {
  name: "integration",
  category: "deploy",
  description: "Connect or disconnect integrations and inspect or call tools",
  usage: `veryfront integration <${INTEGRATION_SUBCOMMANDS.join("|")}> [name] [options]`,
  subcommands: INTEGRATION_SUBCOMMANDS,
  options: [
    {
      flag: "-p, --project <ref>",
      description: "Project UUID or slug (default: linked/configured project)",
    },
    {
      flag: "-d, --dir <path>",
      description: "Project directory; local modules are never executed",
    },
    {
      flag: "--scope <user|project>",
      description:
        "Filter connections by scope (default: both). Connect, disconnect and status default to user.",
    },
    {
      flag: "--tool <integration__tool_id>",
      description: "Inspect selected-tool readiness with status; metadata only, no provider call",
    },
    {
      flag: "--connection <uuid>",
      description: "Exact visible connection for call, status, or disconnect",
    },
    {
      flag: "--expected-generation <uuid>",
      description:
        "Require the observed connection generation for call or status --tool; requires --connection and API support",
    },
    { flag: "--args <json>", description: "Native JSON object arguments for one tool call" },
    {
      flag: "--args-file <path>",
      description:
        "Read a JSON object from a UTF-8 file or - for stdin. Use only with call, without --args.",
    },
    {
      flag: "--status <connected|expired|disconnected>",
      description: "Connections only: connected, expired or disconnected, comma-separated",
    },
    { flag: "--search <text>", description: "Search the catalog, connections or tool names" },
    { flag: "--category <name>", description: "Filter list results by one catalog category" },
    {
      flag: "--kind <read|write>",
      description:
        "Filter tools by catalog classification; exclude unclassified tools (tools only)",
    },
    {
      flag: "--no-browser",
      description: "Return a headless OAuth handoff with --json; requires --redirect-uri",
    },
    {
      flag: "--redirect-uri <uri>",
      description: "Explicit OAuth return URI, required with --no-browser",
    },
    {
      flag: "--timeout <seconds>",
      description: "Local interactive callback wait (default: 300, maximum: 3600)",
    },
    { flag: "-j, --json", description: "Machine-readable envelope; does not disable the browser" },
  ],
  examples: [
    "veryfront integration list --project my-app",
    "veryfront integration list --category communication",
    "veryfront integration get github --project my-app --json",
    "veryfront integration connect github",
    "veryfront integration connections github --json",
    'veryfront integration connections github --search "Platform team"',
    "veryfront integration connections github --status expired,disconnected",
    "veryfront integration connections github --scope project",
    "veryfront integration disconnect github --connection 11111111-1111-4111-8111-111111111111",
    "veryfront integration tools github",
    "veryfront integration tools github --kind write",
    "veryfront integration tools github --search issue",
    "veryfront integration status github",
    "veryfront integration status github --project my-app --tool github__get_current_user --json",
    "veryfront integration call github__get_current_user --args '{}' --json",
    "veryfront integration call github__get_current_user --args-file args.json --json",
    "veryfront integration connect github --no-browser --redirect-uri veryfront:callback --json",
  ],
  notes: [
    "Connect prints the integration, scope, outcome and next command. OAuth --no-browser requires --json before a handoff is created.",
    "Get prints a summary with setup step titles, environment variable names, project and user connection counts when available, and tool count. Connection-based integrations also show the connect command. Use --json for full catalog details.",
    "List and tools print one line per result. List and get show each available category in parentheses after the integration name.",
    "Each tool row shows the catalog summary when available and lists required argument names for call --args. Use --json for the full input schema.",
    "When list, tools or connections has no matching rows, the readable line names every active filter and its value (--search, --category, --kind, --status or --scope). JSON output is unchanged.",
    "When --category matches no integrations, readable output also lists the available categories from the full catalog.",
    "Tools marked [write] change data. [unknown] means classification is unavailable. Use --json for the complete structured response.",
    "Requires an existing platform login or trusted API credential; this command does not launch a second platform login.",
    "Calls run once. No automatic tool replay or execution after connect.",
    "Connections print one line per ID, scope, status and connection_generation_id, followed by the display name when available. Lists with expired connections end with one connect command per expired scope. Use --json for the complete connection rows and data.next_step connect commands for an unfiltered empty list or expired scopes.",
    "Disconnect requires an explicit --connection ID from connections and removes that connection in the selected scope. Use --json for the result envelope.",
    "Successful call results use readable text by default. Use --json for the full result envelope.",
    "Status without --tool shows connectivity for the requested scope and one line per connection. Use --json for the full result.",
    "Status with --tool shows the selection, account, local eligibility, blockers and pending checks. It does not contact the provider.",
    "Status and connection inventory describe observed connectivity, not provider permissions or executable readiness.",
    "Non-OAuth integrations return catalog setup requirements for the existing project environment workflow.",
    "expires_at is the one-time browser handoff deadline, not the duration of provider consent. Headless URLs are sensitive and cannot use --output.",
  ],
};
