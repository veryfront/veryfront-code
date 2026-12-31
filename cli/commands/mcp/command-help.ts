import type { CommandHelp } from "../../help/types.ts";
import { DEFAULT_DEV_MCP_PORT, DEFAULT_DEV_PORT } from "../../shared/constants.ts";

export const mcpHelp: CommandHelp = {
  name: "mcp",
  category: "ai",
  description: "Start MCP server for coding agents",
  usage: "veryfront mcp [--port <port>]",
  options: [{
    flag: "--port <port>",
    description: `Bound dev server port (default ${DEFAULT_DEV_PORT})`,
  }],
  examples: [
    "veryfront mcp                                  # Start stdio MCP server",
    `veryfront dev                                  # HTTP MCP on --port + 2 (default ${DEFAULT_DEV_MCP_PORT})`,
  ],
  notes: [
    "Used by Claude Code, Cursor, and other AI coding assistants",
    "Two transport modes:",
    `  • HTTP: Auto-starts with 'veryfront dev' (--port + 2, default ${DEFAULT_DEV_MCP_PORT})`,
    "  • stdio: Run 'veryfront mcp' for stdin/stdout communication",
    "The CLI MCP server is development-only. Production start does not expose vf_* tools.",
    "",
    "Claude Code setup (~/.claude.json):",
    '  "mcpServers": { "veryfront": { "command": "veryfront", "args": ["mcp"] } }',
    "For HTTP, copy url and headers from the current user-config veryfront/mcp/<MCP_PORT>.json record.",
    "Reload HTTP connection settings after each dev server restart.",
    "",
    "For stdio on a custom or fallback dev port, use veryfront mcp --port <BOUND_PORT>.",
    "Shared tools include:",
    "  • vf_get_errors           - Real-time compile/runtime errors",
    "  • vf_scaffold             - Generate routes, components, and AI primitives",
    "  • vf_trigger_hmr          - Force browser refresh",
    "HTTP also offers vf_preview_route, vf_list_routes, vf_list_local_projects, vf_list_templates, vf_list_integrations and vf_create_project.",
  ],
};
