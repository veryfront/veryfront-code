import type { Sandbox } from "veryfront/sandbox";
import { defineSchema, lazySchema } from "veryfront/schemas";
import { createArgParser } from "#cli/shared/args";
import type { ApiClient } from "#cli/shared/config";

const options = defineSchema((v) => v.object({ sandbox: v.string().uuid().optional() }));
export const parseSandboxArgs = createArgParser(lazySchema(options), {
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
  project: string,
  id?: string,
): Promise<Target> {
  if (id) {
    const target = await api.get<Target>(`/sandboxes/${encodeURIComponent(id)}`);
    if (target.stopped_at || target.status !== "running") {
      throw new Error(
        `Sandbox is ${target.stopped_at ? "stopped" : target.status}. Select a running sandbox.`,
      );
    }
    return target;
  }

  const { data } = await api.get<{ data: Target[] }>("/sandboxes", {
    project_reference: project,
    displayed_status: "running",
    limit: "2",
  });
  const [target] = data;
  if (!target || target.stopped_at || target.status !== "running") {
    throw new Error(
      "No running sandbox found in this project. Select a running sandbox with --sandbox <id>.",
    );
  }
  if (data.length !== 1) {
    throw new Error("Multiple sandboxes are running. Select one with --sandbox <id>.");
  }
  return target;
}

export function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export async function runRemoteCommand(
  sandbox: Pick<Sandbox, "streamCommand">,
  directory: string,
  argv: string[],
  write: (channel: "stdout" | "stderr", data: string) => void,
): Promise<number> {
  const command = `cd ${quote(directory)} && exec -- ${argv.map(quote).join(" ")}`;
  for await (const event of sandbox.streamCommand(command)) {
    if (event.type === "stdout" || event.type === "stderr") {
      write(event.type, event.data ?? "");
    } else if (event.type === "error") {
      throw new Error(event.data || "The sandbox could not run the command.");
    } else if (event.type === "exit") {
      const code = event.exitCode;
      if (code === undefined || !Number.isInteger(code) || code < 0 || code > 255) {
        throw new Error("The sandbox returned an invalid exit code.");
      }
      return code;
    }
  }
  throw new Error("The sandbox stream ended without an exit code.");
}
