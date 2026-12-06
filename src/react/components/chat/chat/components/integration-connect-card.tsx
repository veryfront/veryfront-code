/**
 * Integration Connect card
 * @module react/components/chat/components/integration-connect-card
 */

import * as React from "react";
import { cn } from "../../theme.ts";
import { Avatar } from "../../../ui/avatar.tsx";
import { Button } from "../../../ui/button.tsx";
import { CodeBlock } from "../../../ui/code-block.tsx";
import { MAX_INTEGRATION_NAME_LENGTH } from "#veryfront/integrations/limits.ts";

/** Props for {@link IntegrationConnectCard}. */
export interface IntegrationConnectCardProps {
  /** Integration id, such as `salesforce` or `google_calendar`. */
  integration: string;
  /** The tool result's message, such as "Authentication required for Salesforce." */
  message?: string;
  /** Project the connection belongs to; fills `--project` in the connect command. */
  projectReference?: string;
  /**
   * Who the connection belongs to. `project` adds `--scope project` to the command,
   * for a connection shared by the project; the CLI defaults to `user`.
   */
  scope?: "user" | "project";
  /** The app was connected but its connection expired. */
  reconnect?: boolean;
  /**
   * Start the connection in the host, such as an OAuth popup. Without it the card
   * shows the CLI command that connects the app.
   */
  onConnect?: () => void;
  /** Run the turn again once the app is connected. */
  onRetry?: () => void;
  className?: string;
  /** React 19: ref is a regular prop. */
  ref?: React.Ref<HTMLDivElement>;
}

/** "Authentication required for Salesforce." → "Salesforce"; otherwise the id in title case. */
function integrationDisplayName(integration: string, message: string | undefined): string {
  const named = message ? /\bfor (.+?)\.?$/.exec(message.trim())?.[1] : undefined;
  if (named && named.length <= 60) return named;
  return integration
    .split(/[_-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/** A project reference safe to place in a shell command unquoted: the CLI's identifier shape. */
const COMMAND_ARGUMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const INTEGRATION_ID = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * Whether `integration` is a canonical integration id (lowercase, up to the shared
 * connector-name limit), the only shape the connect command accepts.
 */
export function isConnectableIntegrationId(integration: string): boolean {
  return integration.length <= MAX_INTEGRATION_NAME_LENGTH && INTEGRATION_ID.test(integration);
}

/**
 * The command that connects the app from the project's folder, or `undefined` when
 * the integration or project is not a plain identifier. The values often come from
 * tool output, so anything that could change the pasted command is refused, not quoted.
 */
export function integrationConnectCommand(
  integration: string,
  projectReference?: string,
  scope?: "user" | "project",
): string | undefined {
  if (!isConnectableIntegrationId(integration)) return undefined;
  if (projectReference && !COMMAND_ARGUMENT.test(projectReference)) {
    return undefined;
  }
  const project = projectReference ? ` --project ${projectReference}` : "";
  const shared = scope === "project" ? " --scope project" : "";
  return `npx veryfront integration connect ${integration}${project}${shared}`;
}

/**
 * Card for a tool call that stopped because its app isn't connected: names the app,
 * offers Connect (host-provided) or the exact command, and runs the turn again.
 */
export function IntegrationConnectCard({
  integration,
  message,
  projectReference,
  scope,
  reconnect = false,
  onConnect,
  onRetry,
  className,
  ref,
}: IntegrationConnectCardProps): React.JSX.Element {
  const name = integrationDisplayName(integration, message);
  const command = onConnect
    ? undefined
    : integrationConnectCommand(integration, projectReference, scope);
  return (
    <div
      ref={ref}
      className={cn(
        "not-prose w-full space-y-3 rounded-[var(--radius-md)] border border-[var(--outline-border)] bg-transparent p-4",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-3">
        <span className="flex min-w-0 items-center gap-2">
          <Avatar name={name} tone="muted" className="size-8" />
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium text-[var(--foreground)]">
              {name}
            </span>
            <span className="block text-xs text-[var(--faint)]">
              {reconnect ? "Connection expired" : "Not connected"}
            </span>
          </span>
        </span>
        {onConnect
          ? (
            <Button size="sm" onClick={onConnect}>
              {reconnect ? "Reconnect" : "Connect"}
            </Button>
          )
          : null}
      </div>
      {command ? <CodeBlock code={command} language="bash" /> : null}
      {onRetry
        ? (
          <Button size="sm" variant="outline" onClick={onRetry}>
            Try again
          </Button>
        )
        : null}
    </div>
  );
}
IntegrationConnectCard.displayName = "IntegrationConnectCard";
