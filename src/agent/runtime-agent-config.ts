import type { AgentConfig, ResolvedAgentConfig } from "./types.ts";

/**
 * Agent settings the runtime reads that `AgentConfig` doesn't declare.
 *
 * `avatar_url` and `visibility` are names agents used before 0.1.1296, and deployed projects
 * still set them. The `bootstrap` names are what the `eager` settings are normalized to, and
 * are also accepted from deployed projects.
 */
export interface UndeclaredAgentSettings {
  /** `avatarUrl` */
  avatar_url?: string;
  /** Ignored when publishing: the account publication controls who can use an agent. */
  visibility?: "account" | "project";
  /** `eagerTools` */
  bootstrapTools?: string[];
  /** `optionalEagerTools` */
  optionalBootstrapTools?: string[];
  /** `eagerSkills` */
  bootstrapSkill?: string;
}

/** An agent config as the runtime reads it. */
export type RuntimeAgentConfig = AgentConfig & UndeclaredAgentSettings;

/** A resolved agent config as the runtime reads it. */
export type RuntimeResolvedAgentConfig = ResolvedAgentConfig & UndeclaredAgentSettings;

/** Read the avatar URL under its current or its earlier name. */
export function readAgentAvatarUrl(
  config: AgentConfig & Pick<UndeclaredAgentSettings, "avatar_url">,
): string | undefined {
  return config.avatarUrl ?? config.avatar_url;
}
