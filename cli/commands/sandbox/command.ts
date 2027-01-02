import { isAbsolute, relative, sep } from "node:path";
import { stderr } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { sanitizeLogText } from "veryfront/internal/utils/logger";
import { defineError, VeryfrontError } from "veryfront/errors";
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
  name?: string | null;
  stopped_at?: string | null;
  workspace_storage?: string;
  failure_reason?: string;
}

type SandboxApi = Pick<ApiClient, "get" | "post">;

async function projectSandbox(api: SandboxApi, project: string | undefined, signal: AbortSignal) {
  if (!project) throw sandboxError("Specify a sandbox or link a project.");
  const list = async (status: string) => {
    const { data } = await api.get<{ data: Target[] }>("/sandboxes", {
      project_reference: project,
      displayed_status: status,
      limit: "2",
    }, { signal });
    if (data.length > 1) {
      throw sandboxError("Multiple sandboxes match. Select one with --sandbox <id>.");
    }
    return data[0];
  };
  const target = await list("running") ?? await list("suspended,resuming,suspending");
  if (!target) {
    throw sandboxError("No running or resumable sandbox found. Select one with --sandbox <id>.");
  }
  return target;
}

function checkTarget(target: Target, id: string, starting = false) {
  if (target.id !== id) throw sandboxError("The API returned a different sandbox.");
  if (target.stopped_at) {
    throw sandboxError("This sandbox is stopped and only its history remains.");
  }
  if (target.status === "running" || (starting && target.status === "provisioning")) return;
  if (target.status === "error") {
    const reason = target.failure_reason?.replaceAll("_", " ") ?? "runtime error";
    throw sandboxError(`Sandbox failed to start: ${sanitizeLogText(reason)}.`);
  }
  if (["suspending", "suspended", "resuming"].includes(target.status)) {
    if (target.workspace_storage === "persistent") return;
    throw sandboxError("This stopped sandbox has no persistent workspace to resume.");
  }
  throw sandboxError(`Sandbox is ${sanitizeLogText(target.status)}. Select a running sandbox.`);
}

async function startSandbox(
  api: SandboxApi,
  target: Target,
  signal: AbortSignal,
  intervalMs: number,
): Promise<Target> {
  const { id } = target;
  const path = `/sandboxes/${encodeURIComponent(id)}`;
  const request = { signal, retryPolicy: "none" } as const;
  let requested = target.status === "resuming";
  while (target.status !== "running") {
    if (target.status === "suspended" && !requested) {
      requested = true;
      target = await api.post<Target>(path + "/resume", undefined, request);
    } else {
      await delay(intervalMs, undefined, { signal });
      target = await api.get<Target>(path, undefined, request);
    }
    checkTarget(target, id, true);
  }
  return target;
}

// Allow the operator's five-minute startup deadline and a final status read.
const START_TIMEOUT_MS = 330_000;

export async function selectSandbox(
  api: SandboxApi,
  project: string | undefined,
  id?: string,
  {
    write = (line: string) => stderr.write(line),
    intervalMs = 2_000,
    timeoutMs = START_TIMEOUT_MS,
  }: {
    write?: (line: string) => void;
    intervalMs?: number;
    timeoutMs?: number;
  } = {},
): Promise<Target> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const target = id
      ? await api.get<Target>(`/sandboxes/${encodeURIComponent(id)}`, undefined, { signal })
      : await projectSandbox(api, project, signal);
    checkTarget(target, id?.toLowerCase() ?? target.id);
    if (target.status === "running") return target;

    const name = sanitizeLogText(target.name ?? "").trim();
    const label = name ? `${name} (${target.id})` : target.id;
    write(`Starting sandbox ${label}...\n`);
    return await startSandbox(api, target, signal, intervalMs);
  } catch (error) {
    if (signal.aborted) throw sandboxError("Timed out waiting for the sandbox to become ready.");
    if (error instanceof VeryfrontError) throw error;
    throw sandboxError(
      error instanceof Error ? sanitizeLogText(error.message) : "Cannot reach the sandbox API.",
    );
  }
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
