import { makeTempDir } from "#veryfront/testing/deno-compat";
import nativeFs from "node:fs/promises";
import { dirname } from "veryfront/internal/platform/path";
import { stub } from "#std/testing/mock";
import { MCPDevServer } from "../../../../cli/mcp/server.ts";
import {
  _resetEnvironmentConfig,
  _setEnvironmentConfigForTesting,
  createTestEnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  getMcpConnectionFile,
  removeMcpConnection,
  saveMcpConnection,
} from "../../../../cli/mcp/connection-file.ts";

async function withDirectory(fn: (directory: string) => Promise<void>): Promise<void> {
  const directory = await makeTempDir();
  try {
    await fn(directory);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}

describe("MCP connection records", () => {
  it("publishes connection settings before readiness and removes them on stop", async () => {
    await withDirectory(async (directory) => {
      const env = createTestEnvironmentConfig({ xdgConfigHome: directory });
      _setEnvironmentConfigForTesting(env);
      let server: MCPDevServer | undefined;
      try {
        let resolve!: (port: number) => void;
        const ready = new Promise<number>((done) => {
          resolve = done;
        });
        server = new MCPDevServer({
          httpPort: 0,
          persistHttpConnection: true,
          onHttpListen: ({ port }) => resolve(port),
        });
        server.start();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const port = await Promise.race([
          ready,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Listener readiness timeout")), 5000);
          }),
        ]).finally(() => clearTimeout(timer));
        const path = getMcpConnectionFile(port, env);
        const record = JSON.parse(await Deno.readTextFile(path));
        assertEquals(record.headers, server.getHttpHeaders());
        const response = await fetch(record.url, {
          method: "POST",
          headers: { ...record.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
        });
        assertEquals(response.status, 200);
        await response.body?.cancel();
        await server.stop();
        await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
      } finally {
        await server?.stop();
        _resetEnvironmentConfig();
      }
    });
  });

  it("round trips client options with the configured file modes", async () => {
    await withDirectory(async (directory) => {
      const env = createTestEnvironmentConfig({ xdgConfigHome: directory });
      const headers = { Authorization: "Bearer fixture-connection" };
      const write = nativeFs.writeFile;
      const paths = new Set<string>();
      using _write = stub(nativeFs, "writeFile", (path, data, options) => {
        if (String(path).startsWith(`${directory}/`)) {
          paths.add(String(path));
          assertEquals(Number((options as { mode?: number })?.mode), 0o600);
          assertEquals((options as { flag?: string })?.flag, "wx");
        }
        return write(path, data, options);
      });
      await saveMcpConnection(3002, headers, env);
      const path = getMcpConnectionFile(3002, env);
      assertEquals(JSON.parse(await Deno.readTextFile(path)), {
        url: "http://localhost:3002/mcp",
        headers,
      });
      assertEquals(paths.size, 1);
      assertEquals(paths.has(path), false);
      assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
      assertEquals((await Deno.stat(dirname(path))).mode! & 0o777, 0o700);
      await removeMcpConnection(3002, { authorization: "Bearer fixture-connection" }, env);
      await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
    });
  });

  it("keeps replacement records and accepts repeated cleanup", async () => {
    await withDirectory(async (directory) => {
      const env = createTestEnvironmentConfig({ xdgConfigHome: directory });
      const old = { Authorization: "Bearer fixture-old" };
      const current = { Authorization: "Bearer fixture-current" };
      await saveMcpConnection(3002, old, env);
      await saveMcpConnection(3002, current, env);
      await removeMcpConnection(3002, old, env);
      const path = getMcpConnectionFile(3002, env);
      assertEquals(JSON.parse(await Deno.readTextFile(path)).headers, current);
      await removeMcpConnection(3002, current, env);
      await removeMcpConnection(3002, current, env);
    });
  });

  it("clears temporary files after an unsuccessful replacement", async () => {
    await withDirectory(async (directory) => {
      const env = createTestEnvironmentConfig({ xdgConfigHome: directory });
      const headers = { Authorization: "Bearer fixture-current" };
      await saveMcpConnection(3002, headers, env);
      const rename = nativeFs.rename;
      using _rename = stub(
        nativeFs,
        "rename",
        (from, to) =>
          String(to).startsWith(`${directory}/`)
            ? Promise.reject(new Error("replacement failed"))
            : rename(from, to),
      );
      await assertRejects(() => saveMcpConnection(3002, headers, env), Error, "replacement failed");
      const path = getMcpConnectionFile(3002, env);
      const entries = [];
      for await (const entry of Deno.readDir(dirname(path))) {
        entries.push(entry.name);
      }
      assertEquals(entries, ["3002.json"]);
    });
  });
});
