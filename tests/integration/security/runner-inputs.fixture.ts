import { Buffer } from "node:buffer";
import { assert } from "#veryfront/testing/assert.ts";
import { withEnv, withTempDir } from "#veryfront/testing/deno-compat.ts";

const PREFIX = "vf-fixture-credential-";
export const fixtureCredential = () => PREFIX + crypto.randomUUID();

// Check what the launcher actually receives, after the project's environment
// scope has been applied. Record only a verdict. Leave stdin for the runner.
const launcher = `#!/bin/sh
set -eu
/usr/bin/awk 'BEGIN {
  result = "clean"
  for (key in ENVIRON) if (index(ENVIRON[key], "${PREFIX}")) result = "environment"
  for (i = 1; i < ARGC; i++) if (index(ARGV[i], "${PREFIX}")) result = "argument"
  print result
  exit
}' "$@" >> "$0.results"
exec "$@"
`;

/** Check the handshake and every host write, including bootstrap and binary data. */
function captureRunnerInputs() {
  const streams: Buffer[][] = [];
  const handshakes: Buffer[][] = [];
  const listen = Deno.listen;
  Deno.listen = new Proxy(listen, {
    apply(target, receiver, args) {
      const listener: Deno.Listener = Reflect.apply(target, receiver, args);
      if (listener.addr.transport !== "unix" || !listener.addr.path.endsWith("/control.sock")) {
        return listener;
      }
      const accept = listener.accept.bind(listener);
      listener.accept = async () => {
        const connection = await accept();
        const chunks: Buffer[] = [];
        const hello: Buffer[] = [];
        streams.push(chunks);
        handshakes.push(hello);
        // Before the host sends anything, the runner echoes its stdin token.
        const read = connection.read.bind(connection);
        connection.read = async (data) => {
          const count = await read(data);
          if (count && !chunks.length) hello.push(Buffer.from(data.subarray(0, count)));
          return count;
        };
        const write = connection.write.bind(connection);
        connection.write = async (data) => {
          const written = await write(data);
          chunks.push(Buffer.from(data.subarray(0, written)));
          return written;
        };
        return connection;
      };
      return listener;
    },
  });
  return {
    check(credentials: Record<string, string>, markers: string[], launches: string[]) {
      const messages = streams.map((chunks) => Buffer.concat(chunks));
      for (const marker of markers) {
        assert(
          messages.some((bytes) => bytes.includes(marker)),
          "Missing run from captured traffic",
        );
      }
      assert(launches.length === streams.length, "Missing runner launch inputs");
      assert(!launches.includes("environment"), "Credential in runner environment");
      assert(!launches.includes("argument"), "Credential in runner argument");
      assert(launches.every((verdict) => verdict === "clean"), "Unknown launcher result");
      for (const chunks of handshakes) {
        const hello = Buffer.concat(chunks);
        assert(hello.includes('"hello"') && hello.includes('"token"'), "Missing runner handshake");
        messages.push(hello);
      }
      for (const [name, value] of Object.entries(credentials)) {
        assert(value.startsWith(PREFIX), "Expected a launch canary");
        assert(
          !messages.some((bytes) => bytes.includes(value)),
          name + " credential reached runner",
        );
      }
    },
    restore() {
      Deno.listen = listen;
    },
  };
}

export async function checkProjectProcess(
  credentials: Record<string, string>,
  markers: string[],
  work: () => Promise<void>,
) {
  await withTempDir(async (dir) => {
    const path = dir + "/launcher";
    await Deno.writeTextFile(path, launcher, { mode: 0o700 });
    await withEnv({
      WORKER_ISOLATION_PROCESS: "1",
      WORKER_ISOLATION_PROCESS_LAUNCHER: path,
    }, async () => {
      const capture = captureRunnerInputs();
      try {
        await work();
        const launches = await Deno.readTextFile(path + ".results");
        capture.check(credentials, markers, launches.trim().split("\n"));
      } finally {
        capture.restore();
      }
    });
  });
}
