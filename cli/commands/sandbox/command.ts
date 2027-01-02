import { isAbsolute, relative, sep } from "node:path";
import { defineError } from "veryfront/errors";
import type { Sandbox } from "veryfront/sandbox";
import { defineSchema, lazySchema } from "veryfront/schemas";
import { createArgParser } from "#cli/shared/args";
import type { ApiClient } from "#cli/shared/config";

const SANDBOX_RUN_FAILED = defineError({
  slug: "sandbox-run-failed",
  category: "RUNTIME",
  status: 500,
  title: "Sandbox run failed",
});

export function sandboxError(detail: string) {
  return SANDBOX_RUN_FAILED.create({ detail });
}

const options = defineSchema((v) =>
  v.object({
    sandbox: v.string().uuid().optional(),
    timeout: v.number().int().positive().optional(),
  })
);
export const parseSandboxArgs = createArgParser(lazySchema(options), {
  timeout: { keys: ["timeout"], type: "number" },
  sandbox: { keys: ["sandbox"], type: "string" },
}, { rejectUnknown: true });

interface Target {
  id: string;
  endpoint: string;
  status: string;
  stopped_at?: string | null;
}

export async function selectSandbox(
  api: Pick<ApiClient, "get">,
  project: string | undefined,
  id?: string,
): Promise<Target> {
  if (id) {
    const target = await api.get<Target>(`/sandboxes/${encodeURIComponent(id)}`);
    if (target.stopped_at || target.status !== "running") {
      throw sandboxError(
        `Sandbox is ${target.stopped_at ? "stopped" : target.status}. Select a running sandbox.`,
      );
    }
    return target;
  }

  if (!project) throw sandboxError("Specify a sandbox or link a project.");
  const { data } = await api.get<{ data: Target[] }>("/sandboxes", {
    project_reference: project,
    displayed_status: "running",
    limit: "2",
  });
  const [target] = data;
  if (!target || target.stopped_at || target.status !== "running") {
    throw sandboxError(
      "No running sandbox found in this project. Select a running sandbox with --sandbox <id>.",
    );
  }
  if (data.length !== 1) {
    throw sandboxError("Multiple sandboxes are running. Select one with --sandbox <id>.");
  }
  return target;
}

export function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export async function runRemoteCommand(
  sandbox: Pick<Sandbox, "streamCommand">,
  checkout: { root: string; cwd: string; remote: string },
  argv: string[],
  write: (channel: "stdout" | "stderr", data: string) => void,
  timeoutSeconds?: number,
): Promise<number> {
  const path = relative(checkout.root, checkout.cwd);
  if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep)) {
    throw sandboxError("Run the command inside the Git checkout.");
  }
  const subfolder = path.split(sep).join("/");
  const exec = `exec -- ${argv.map(quote).join(" ")}`;
  const command = subfolder
    ? `CDPATH= cd ${quote(checkout.remote + "/" + subfolder)} 2>/dev/null || ` +
      `{ echo 'Cannot enter this folder in the sandbox. Make sure it contains a synced file.' >&2; exit 1; }; ${exec}`
    : `cd ${quote(checkout.remote)} && ${exec}`;
  const options = timeoutSeconds === undefined ? undefined : { timeoutSeconds };
  for await (const event of sandbox.streamCommand(command, options)) {
    if (event.type === "stdout" || event.type === "stderr") {
      write(event.type, event.data ?? "");
    } else if (event.type === "error") {
      throw sandboxError(event.data ?? "The sandbox could not run the command.");
    } else if (event.type === "exit") {
      if (event.workspaceWarning) write("stderr", event.workspaceWarning + "\n");
      const code = event.exitCode;
      if (code === undefined || !Number.isInteger(code) || code < 0 || code > 255) {
        throw sandboxError("The sandbox returned an invalid exit code.");
      }
      return code;
    }
  }
  throw sandboxError("The sandbox stream ended without an exit code.");
}
