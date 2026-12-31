import nativeFs from "node:fs/promises";
import { type EnvironmentConfig, getEnvironmentConfig } from "veryfront/config";
import { createFileSystem } from "veryfront/internal/platform";
import { dirname, join } from "veryfront/internal/platform/path";
import { CONFIG_DIR_NAME } from "../shared/constants.ts";

/** The current HTTP connection record for a development port. */
export function getMcpConnectionFile(
  port: number,
  env: EnvironmentConfig = getEnvironmentConfig(),
): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("MCP connection port must be between 1 and 65535.");
  }
  const base = env.xdgConfigHome ?? (env.homeDir ? join(env.homeDir, ".config") : undefined);
  if (!base) throw new Error("Could not determine configuration directory.");
  return join(base, CONFIG_DIR_NAME, "mcp", `${port}.json`);
}

/** Save connection options for local HTTP clients. */
export async function saveMcpConnection(
  port: number,
  headers: Record<string, string>,
  env?: EnvironmentConfig,
): Promise<void> {
  const path = getMcpConnectionFile(port, env);
  const directory = dirname(path);
  const fs = createFileSystem();
  await nativeFs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.chmod(dirname(directory), 0o700);
  await fs.chmod(directory, 0o700);
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  let created = false;
  try {
    await nativeFs.writeFile(
      temporary,
      JSON.stringify({ url: `http://localhost:${port}/mcp`, headers }),
      { flag: "wx", mode: 0o600 },
    );
    created = true;
    await nativeFs.rename(temporary, path);
  } catch (error) {
    if (created || (error as { code?: string }).code !== "EEXIST") {
      try {
        await nativeFs.unlink(temporary);
      } catch (cleanupError) {
        if ((cleanupError as { code?: string }).code !== "ENOENT") {
          throw new Error("Could not save the MCP connection record.");
        }
      }
    }
    throw error;
  }
}

/** Remove this listener's record without removing a replacement listener's record. */
export async function removeMcpConnection(
  port: number,
  headers: Record<string, string>,
  env?: EnvironmentConfig,
): Promise<void> {
  const authorization = new Headers(headers).get("authorization");
  if (!authorization) return;
  const path = getMcpConnectionFile(port, env);
  try {
    const record = JSON.parse(await nativeFs.readFile(path, "utf8"));
    if (new Headers(record.headers).get("authorization") === authorization) {
      await nativeFs.unlink(path);
    }
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT" && !(error instanceof SyntaxError)) {
      throw error;
    }
  }
}
