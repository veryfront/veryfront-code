import { readFileSync } from "node:fs";
import process from "node:process";
import {
  initializeExecutorRuntimeContracts,
  startExecutorRuntimeEntrypoint,
} from "#veryfront/agent/hosted/executor-runtime-entrypoint.ts";

await initializeExecutorRuntimeContracts();
const mode = process.argv[3] === "project-runs"
  ? "project-runs"
  : process.argv[3] === "http"
  ? "http"
  : process.argv[3] === "project-tools"
  ? "project-tools"
  : "runtime";

// Synthetic allocation key arrives on a private pipe; no broker environment or
// HTTP data is inherited by this executor process.
const executor = await startExecutorRuntimeEntrypoint({
  mode,
  readKey: () => Promise.resolve(new Uint8Array(readFileSync(0))),
  readArtifact: () =>
    Promise.resolve({
      manifest: {
        version: 1,
        root: "project",
        owner: process.argv[4] === "captured-project"
          ? { scopeKind: "project", projectId: "11111111-1111-4111-8111-111111111111" }
          : mode === "http"
          ? { scopeKind: "project", projectId: "synthetic-project" }
          : { scopeKind: "global", serviceName: "veryfront-agent" },
        source: {
          type: "release",
          releaseId: process.argv[4] === "captured-project"
            ? "33333333-3333-4333-8333-333333333333"
            : "synthetic-release",
        },
      },
      projectDir: process.argv[2]!,
    }),
});
process.stdout.write(
  `${JSON.stringify({ ready: true, pid: process.pid, port: executor.address.port })}\n`,
);
try {
  const channel = await executor.ready;
  await channel.closed;
} finally {
  await executor.close();
}
