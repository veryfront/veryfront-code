/** Local verified-TLS acknowledgement fixture; synthetic credentials only, not API authorization qualification. */
import { createServer } from "node:https";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
export async function createProjectRunApiHttpsFixture(
  input: {
    canonicalRunId: string;
    eventToken: string;
    invocationToken: string;
    executionMarker?: string;
  },
) {
  const directory = mkdtempSync(join(tmpdir(), "vf-run-api-tls-"));
  const certificate = join(directory, "certificate.pem"),
    key = join(directory, "key.pem"),
    config = join(directory, "openssl.cnf");
  writeFileSync(
    config,
    "[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=localhost\n[v3]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\nextendedKeyUsage=serverAuth\n",
    { mode: 0o600 },
  );
  try {
    execFileSync("/usr/bin/openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      key,
      "-out",
      certificate,
      "-config",
      config,
    ], { timeout: 10000, stdio: "pipe" });
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  const acknowledgements: { schema: boolean; events: number; taskExecuted: boolean }[] = [];
  let cursor = 0;
  const server = createServer(
    { cert: readFileSync(certificate), key: readFileSync(key) },
    async (req, res) => {
      req.setTimeout(5000, () => req.destroy());
      if (
        req.method !== "POST" || req.url !== `/runs/${input.canonicalRunId}/events` ||
        !(req.headers.authorization === `Bearer ${input.eventToken}` ||
          (req.headers.authorization === `Bearer ${input.invocationToken}` &&
            req.headers["x-veryfront-run-event-token"] === input.eventToken))
      ) {
        res.writeHead(401).end();
        return;
      }
      try {
        let body = "";
        for await (const chunk of req) {
          body += String(chunk);
          if (body.length > 2 * 1024 * 1024) throw new Error("Fixture body too large");
        }
        const payload = JSON.parse(body);
        const events = Array.isArray(payload.events) ? payload.events.length : 0;
        acknowledgements.push({
          schema: !!payload.schema_snapshot,
          events,
          taskExecuted: input.executionMarker ? existsSync(input.executionMarker) : false,
        });
        cursor += events;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            run_id: input.canonicalRunId,
            latest_event_id: cursor,
            appended_count: events,
            ...(payload.schema_snapshot
              ? { schema_snapshot_ack: { version: 1, outcome: "stored" } }
              : {}),
          }),
        );
      } catch {
        if (!res.headersSent) res.writeHead(400);
        res.end();
      }
    },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture listener");
    return {
      origin: `https://127.0.0.1:${address.port}`,
      certificate,
      acknowledgements,
      async close() {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => error ? reject(error) : resolve())
        );
        rmSync(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    server.closeAllConnections();
    server.close();
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
