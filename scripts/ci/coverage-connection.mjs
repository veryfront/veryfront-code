// The artifact actions collapse network errors to a code. Observe the original
// syscall before that happens. Never retry a write that might have reached GitHub.
import { subscribe } from "node:diagnostics_channel";
import { appendFileSync } from "node:fs";

const service = "/twirp/github.actions.results.api.v1.ArtifactService/";
let requests = 0;
let connectTimeout = false;

subscribe("http.client.request.created", () => {
  requests++;
});

const isConnectTimeout = (error) =>
  error?.code === "ETIMEDOUT" && error.syscall === "connect";

subscribe("http.client.request.error", ({ request, error }) => {
  const attempts = error instanceof AggregateError ? error.errors : [error];
  if (
    request.method === "POST" &&
    (request.path === service + "CreateArtifact" ||
      request.path === service + "ListArtifacts") &&
    attempts.length > 0 && attempts.every(isConnectTimeout)
  ) {
    connectTimeout = true;
  }
});

// Require a single attempt so a previous response or an internal retry can
// never authorize another upload. Emit no URL, headers or error details.
process.on("exit", (code) => {
  if (
    code !== 0 && requests === 1 && connectTimeout && process.env.GITHUB_OUTPUT
  ) {
    appendFileSync(process.env.GITHUB_OUTPUT, "connect_timeout=true\n");
  }
});
