# CLI Module

Command-line interface for Veryfront: development server, builds, deployment, and MCP server for coding agents.

## Quick Start

```bash
deno task dev              # Single-project dev server (port 3000)
deno task start            # Multi-project TUI dashboard (port 8080) + MCP
deno task start:headless   # Headless mode (no TUI, for coding agents)
deno task cli --help       # Show all commands
```

Mode and process-model overview:

- `../docs/architecture/04-server-runtime.md`

## Structure

```
cli/
├── main.ts              # Entry point
├── router.ts            # Routes parsed args to commands
├── index.ts             # Public exports
│
├── shared/              # Types (schemas), constants, config, arg utilities
├── commands/            # Command implementations (40+ commands)
│
├── app/                 # TUI dashboard
├── auth/                # Login, token storage, OAuth
├── sync/                # Project discovery, ignore patterns (used by pull/push)
├── mcp/                 # MCP server, tools, and skills for coding agents
├── skills/              # Skill loader and type definitions
│
├── ui/                  # Colors, ANSI, box drawing
├── utils/               # General utilities
├── help/                # Command definitions, help formatting
└── discovery/           # User project file discovery (tools, agents)
```

Project, feature, integration, and ai-rules templates live at the repository root
under `../templates/`. The framework and
the API read the same generated manifest.

CLI integration-test support lives outside the shipped package under `tests/support/`.

## Commands

Run `veryfront <command> --help` for options:

| Command         | Description                          |
| --------------- | ------------------------------------ |
| `dev`           | Development server with HMR and TUI  |
| `build`         | Production build                     |
| `deploy`        | Deploy to Veryfront                  |
| `init`          | Create new project                   |
| `generate`      | Scaffold pages, APIs, components     |
| `doctor`        | Project diagnostics                  |
| `login`         | Authenticate                         |
| `logout`        | Clear authentication                 |
| `whoami`        | Show the current user or API key     |
| `pull` / `push` | Sync with remote                     |
| `uploads`       | List, pull, put, and delete uploads  |
| `files`         | List, get, put, and delete files     |
| `sandbox run`   | Run Git changes in a sandbox         |
| `knowledge`     | Ingest and export project knowledge  |
| `skills`        | Manage agent skills                  |
| `task`          | Run project tasks                    |
| `workflow`      | Manage and inspect workflows         |
| `mcp`           | Start MCP server for coding agents   |
| `start`         | Multi-project TUI dashboard          |
| `serve`         | Production HTTP server               |
| `worker`        | Start workflow worker process        |
| `routes`        | List project routes                  |
| `schema`        | Generate or inspect schemas          |
| `extension`     | Manage extensions                    |
| `config`        | View or modify project configuration |
| `studio`        | Open Studio UI                       |

Use `veryfront knowledge export --output knowledge.tar` to download readable knowledge from main as an OKF tar archive. Use `--project <slug>` to select a project. The CLI creates missing parent directories and replaces the file only after a complete download. With `--json`, the CLI prints the result to stdout. The API accepts up to 10,000 files, 8 MiB per file and 1 GiB of source text.

Use one or more `uploads/...` paths for remote project-upload references in `veryfront knowledge ingest`; use `./uploads/...` or `/workspace/uploads/...` to force a local sandbox path.
`veryfront knowledge ingest` parses PDF, Office, EPUB, HTML, and RTF sources through the Kreuzberg document extension. The standalone binary includes it. The `veryfront` npm package does not: install `@veryfront/ext-document-kreuzberg` at the same version as `veryfront` with your project's package manager, or the same way as a global `veryfront`. For npx, see [CLI knowledge ingestion](../docs/guides/cli-knowledge-ingestion.md). Plain text, Markdown, JSON, CSV, TSV, and common code files are converted directly by the CLI.

## Run a command in a sandbox

Sign in with `veryfront login`. In a Git checkout linked to a project, run `veryfront sandbox run -- pnpm test`. The CLI selects the only running sandbox. If none is running, it looks for a single resumable sandbox. To choose a sandbox, use `veryfront sandbox run --sandbox <id> -- pnpm test`.

If the sandbox stopped when idle, the CLI prints its name or ID to stderr and starts it with its existing files. The CLI waits up to 5 minutes and 30 seconds for the sandbox to become ready before syncing. If startup fails, the CLI reports the reason and exits. It cannot restore a deleted workspace.

The CLI sends changed regular files from the Git root, including uncommitted changes and untracked files. Git ignore rules apply even to tracked files. Symbolic links and submodule contents stay local. Each checkout has a separate remote folder. The CLI caches hashes outside the checkout and removes previously synced files from the sandbox when you delete or ignore them locally.

The command runs in the same relative folder as in your local checkout. For example, if you run `veryfront sandbox run -- pwd` from `packages/foo`, the path ends in `/repo/packages/foo`. If that folder is missing in the sandbox, the CLI stops. Run from a folder that contains a synced file or from the Git root.

To request a timeout, pass a positive whole number of seconds before `--`, for example `veryfront sandbox run --timeout 45 -- pnpm test`. The API currently defaults to 30 seconds and rejects values above 55 seconds. A streamed command can run longer than the requested timeout. Your terminal receives stdout, stderr and the exit code. Use `veryfront sandbox run -- sh -c 'pwd && ls'` for shell expressions. Remote changes stay in the sandbox. If a local file replaces a directory that still contains remote-only files, move those files before running the command again.

## Adding a New Command

Each command lives in `commands/<name>/` with this structure:

```
commands/my-command/
  command.ts       # Schema (defineSchema), createArgParser, and implementation
  command-help.ts  # Help text definition (CommandHelp object)
  handler.ts       # Thin handler: parse args → validate → call command
  handler.test.ts  # Handler tests
  command.test.ts  # Command implementation tests
  index.ts         # Barrel re-exports
```

**Reference implementation:** `commands/deploy/` follows this pattern cleanly.

### Steps

1. **`command.ts`** - Define a schema for args with `defineSchema`, use `createArgParser` from `shared/args.ts`, implement the command function:

   ```typescript
   import { defineSchema } from "veryfront/schemas";
   import type { InferSchema } from "veryfront/extensions/schema";
   import { CommonArgs, createArgParser } from "../../shared/args.ts";

   export const getMyCommandArgsSchema = defineSchema((v) =>
     v.object({
       force: v.boolean().default(false),
     })
   );
   export const MyCommandArgsSchema = getMyCommandArgsSchema();

   export type MyCommandOptions = InferSchema<ReturnType<typeof getMyCommandArgsSchema>>;

   export const parseMyCommandArgs = createArgParser(MyCommandArgsSchema, {
     force: CommonArgs.force,
   });

   export async function myCommand(options: MyCommandOptions): Promise<void> {
     // implementation
   }
   ```

2. **`handler.ts`** - Keep it thin (< 20 lines). Parse, validate, delegate:

   ```typescript
   import { myCommand, parseMyCommandArgs } from "./command.ts";
   import type { ParsedArgs } from "../../shared/types.ts";

   export async function handleMyCommand(args: ParsedArgs): Promise<void> {
     const result = parseMyCommandArgs(args);
     if (!result.success) {
       throw new Error(`Invalid arguments: ${result.error.message}`);
     }
     await myCommand(result.data);
   }
   ```

3. **`command-help.ts`** - Define help text using `CommandHelp` type
4. **`index.ts`** - Barrel re-exports for command, handler, and types
5. **`router.ts`** - Add handler import and switch case
6. **`help/command-definitions.ts`** - Register the help definition
7. **`commands/index.ts`** - Add exports

### Conventions

- Handlers parse `ParsedArgs` → typed options. Commands receive typed options only.
- Use `CommonArgs` for shared flags (`force`, `dryRun`, etc.)
- Colocate tests: `handler.test.ts` and `command.test.ts` alongside implementation
- `index.ts` is always a barrel file, never contains implementation

## Testing

```bash
deno test --no-check --allow-all --parallel cli/
```

## Related

- **STYLE_GUIDE.md** - CLI output conventions
- **mcp/skills/** - MCP skill definitions
- **../src/observability/** - Error collection used by MCP tools
