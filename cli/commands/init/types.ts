import type { IntegrationName } from "../../../templates/types.ts";

export type InitTemplate =
  | "ai-agent"
  | "docs-agent"
  | "multi-agent-system"
  | "agentic-workflow"
  | "coding-agent"
  | "saas-starter"
  | "minimal";

export type EnvValues = Record<string, string>;

export type InitRuntime = "node" | "bun" | "deno";

export interface InitOptions {
  name?: string;
  /** Parent directory for a named project. Defaults to the current directory. */
  parentDir?: string;
  /**
   * A bundled starter, a curated template slug from the Veryfront template
   * catalog, or a public GitHub repository as `<owner>/<repo>`.
   */
  template?: InitTemplate | (string & Record<never, never>);
  cloud?: boolean;
  skipInstall?: boolean;
  skipEnvPrompt?: boolean;
  integrations?: IntegrationName[];
  env?: EnvValues;
  /** Suppress output messages */
  quiet?: boolean;
  /** Include runtime package metadata such as package.json and deno.json. */
  includePackageMetadata?: boolean;
  /** Deploy to cloud after scaffolding */
  deploy?: boolean;
  /** Overwrite existing files and directories */
  force?: boolean;
  /** Runtime for the scaffolded project. Defaults to "node". */
  runtime?: InitRuntime;
  /** Initialize Git for programmatic calls; the CLI wizard controls this interactively. */
  initGit?: boolean;
}
