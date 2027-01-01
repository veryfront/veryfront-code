/** Runs the split-mode proxy entry point as its own process, beside loopback peers. */
import { waitFor } from "#veryfront/testing/deno-compat.ts";
import { getFreePort } from "../../_helpers/utils.ts";

export interface ProxyProcess {
  port: number;
  /** Everything the proxy logged so far. */
  logs(): string;
  /** The parsed JSON log lines that mention `text`. Needs `LOG_FORMAT=json`. */
  logLines(text: string): Record<string, unknown>[];
  waitForLog(text: string): Promise<void>;
  signal(signal: Deno.Signal): void;
  /** The exit code, once the proxy exits by itself. */
  exitCode(): Promise<number>;
  exited: Promise<Deno.CommandStatus>;
  /** Kill the process if it still runs, and return the end of its stderr. */
  stop(): Promise<string>;
}

export function serveLoopback(handler: (request: Request) => Response | Promise<Response>) {
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, handler);
  return { server, port: (server.addr as Deno.NetAddr).port };
}

function collect(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  const output = { text: "", done: Promise.resolve() };
  output.done = (async () => {
    for await (const chunk of stream) output.text += decoder.decode(chunk, { stream: true });
    output.text += decoder.decode();
  })();
  return output;
}

function spawnProxy(entry: string, port: number, env: Record<string, string>): ProxyProcess {
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "--no-check", "-A", "--unstable-net", entry],
    env: { ...env, VERYFRONT_PROXY_URL: `http://127.0.0.1:${port}` },
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  let running = true;
  const exited = child.status.then(async (status) => {
    running = false;
    await Promise.all([stdout.done, stderr.done]);
    return status;
  });
  const logs = () => stdout.text + stderr.text;
  return {
    port,
    logs,
    logLines: (text) =>
      stdout.text.split("\n").filter((line) => line.startsWith("{") && line.includes(text))
        .map((line) => JSON.parse(line)),
    waitForLog: (text) =>
      waitFor(() => logs().includes(text), {
        timeout: 10_000,
        interval: 20,
        message: `The proxy did not log ${JSON.stringify(text)}`,
      }),
    signal: (signal) => child.kill(signal),
    async exitCode() {
      await waitFor(() => !running, {
        timeout: 15_000,
        interval: 20,
        message: "The proxy did not exit",
      });
      return (await exited).code;
    },
    exited,
    async stop() {
      if (running) child.kill("SIGKILL");
      await exited;
      return stderr.text.slice(-2000);
    },
  };
}

async function waitForReadiness(port: number, signal: AbortSignal): Promise<boolean> {
  while (!signal.aborted) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/_proxy/ready`, { signal });
      const body = await response.json();
      if (response.ok && body.service === "veryfront-proxy" && body.status === "ready") {
        return !signal.aborted;
      }
    } catch {
      // The port may still be unbound or answering for a different server.
    }
    if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/** Start the proxy and wait until it is ready, moving to another port when one is taken. */
export async function startProxyProcess(
  env: Record<string, string>,
  { nextPort = getFreePort, entry = "src/proxy/main.ts" }: {
    nextPort?: () => Promise<number>;
    /** `cli/proxy-main.ts` also activates the extensions a deployed proxy has. */
    entry?: string;
  } = {},
): Promise<ProxyProcess> {
  const deadline = AbortSignal.timeout(60_000);
  for (let attempt = 1;; attempt++) {
    const proxy = spawnProxy(entry, await nextPort(), env);
    const exited = new AbortController();
    void proxy.exited.then(() => exited.abort());

    // A competing listener can accept the probe without ever answering it.
    const signal = AbortSignal.any([deadline, exited.signal]);
    if (await waitForReadiness(proxy.port, signal)) return proxy;

    const tail = await proxy.stop();
    const collision = /AddrInUse|EADDRINUSE|address already in use/i.test(tail);
    if (collision && attempt < 3 && !deadline.aborted) continue;
    const reason = deadline.aborted ? "timed out" : `exited with code ${(await proxy.exited).code}`;
    throw new Error(
      `Proxy on port ${proxy.port} ${reason} before readiness (attempt ${attempt}):\n${tail}`,
    );
  }
}

/** Accept a connection as an HTTP forward proxy: answer, or drop it unanswered. */
export function startForwardProxy() {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const seen: string[] = [];
  const done = (async () => {
    for await (const connection of listener) {
      const buffer = new Uint8Array(16_384);
      const length = await connection.read(buffer);
      const target = new TextDecoder().decode(buffer.subarray(0, length ?? 0)).split(" ")[1] ?? "";
      seen.push(target);
      if (!target.includes("resetting")) {
        await connection.write(new TextEncoder().encode(
          "HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\ndedicated",
        ));
      }
      connection.close();
    }
  })();
  return {
    port: (listener.addr as Deno.NetAddr).port,
    seen,
    async close() {
      listener.close();
      await done;
    },
  };
}

/** Send a request byte for byte, so the target and Host header can be malformed. */
export async function sendRaw(
  port: number,
  lines: string[],
): Promise<{ status: number; head: string; body: string }> {
  const connection = await Deno.connect({ hostname: "127.0.0.1", port });
  await connection.write(new TextEncoder().encode(`${lines.join("\r\n")}\r\n\r\n`));
  const answer = await new Response(connection.readable).text();
  const end = answer.indexOf("\r\n\r\n");
  const head = answer.slice(0, end).toLowerCase();
  const body = answer.slice(end + 4);
  return {
    status: Number(answer.split(" ")[1]),
    head,
    body: head.includes("transfer-encoding: chunked") ? decodeChunked(body) ?? "" : body,
  };
}

export interface UpstreamRequest {
  method: string;
  path: string;
  body: string;
  /** Whether the proxy closed the connection. */
  dropped: boolean;
}

/** Decode a complete `Transfer-Encoding: chunked` ASCII body, or return null while it is partial. */
function decodeChunked(encoded: string): string | null {
  let body = "";
  for (let at = 0;;) {
    const sizeEnd = encoded.indexOf("\r\n", at);
    if (sizeEnd < 0) return null;
    const size = Number.parseInt(encoded.slice(at, sizeEnd), 16);
    const next = sizeEnd + 2 + size + 2;
    if (encoded.length < next) return null;
    if (size === 0) return body;
    body += encoded.slice(sizeEnd + 2, sizeEnd + 2 + size);
    at = next;
  }
}

/** An answer, or `null` to close the connection without one. */
export type UpstreamAnswer = { contentType?: string; body: string } | null;

/**
 * A renderer that can lose a connection, which `Deno.serve` cannot. `answer`
 * runs once the whole request arrived.
 */
export function startUpstream(
  answer: (request: UpstreamRequest) => UpstreamAnswer | Promise<UpstreamAnswer>,
) {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const requests: UpstreamRequest[] = [];
  const connections = new Set<Promise<void>>();

  const serve = async (connection: Deno.Conn): Promise<void> => {
    const decoder = new TextDecoder();
    const buffer = new Uint8Array(16_384);
    let received = "";
    const read = async (): Promise<boolean> => {
      const length = await connection.read(buffer).catch(() => null);
      if (length === null) return false;
      received += decoder.decode(buffer.subarray(0, length), { stream: true });
      return true;
    };
    try {
      let headEnd = -1;
      while ((headEnd = received.indexOf("\r\n\r\n")) < 0) if (!await read()) return;
      const head = received.slice(0, headEnd);
      const length = Number(/^content-length: *(\d+)/im.exec(head)?.[1] ?? 0);
      const chunked = /^transfer-encoding: *chunked/im.test(head);
      const readBody = (): string | null => {
        const sent = received.slice(headEnd + 4);
        if (chunked) return decodeChunked(sent);
        return sent.length < length ? null : sent;
      };
      let body: string | null;
      while ((body = readBody()) === null) if (!await read()) return;

      const [method, path] = head.split(" ") as [string, string];
      const request = {
        method,
        path,
        body,
        dropped: false,
      };
      // Nothing more is sent on this connection, so the next read is its end.
      const dropped = read().then(() => {
        request.dropped = true;
        return null;
      });
      requests.push(request);
      const result = await Promise.race([answer(request), dropped]);
      if (!result) return;
      await connection.write(new TextEncoder().encode(
        `HTTP/1.1 200 OK\r\nContent-Type: ${result.contentType ?? "text/plain"}\r\n` +
          `Content-Length: ${result.body.length}\r\nConnection: close\r\n\r\n${result.body}`,
      ));
    } finally {
      connection.close();
    }
  };
  const accepting = (async () => {
    for await (const connection of listener) {
      const serving = serve(connection).finally(() => connections.delete(serving));
      connections.add(serving);
    }
  })();

  return {
    port: (listener.addr as Deno.NetAddr).port,
    requests,
    to: (path: string) => requests.filter((request) => request.path === path),
    async close() {
      listener.close();
      await accepting;
      await Promise.all(connections);
    },
  };
}

/** Enough of a Redis server for publish/subscribe between real clients. */
export function startRedis() {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const encoder = new TextEncoder();
  const subscribers = new Map<string, Set<Deno.Conn>>();
  const open = new Set<Deno.Conn>();
  const connections: Promise<void>[] = [];
  const bulk = (value: string) => `$${encoder.encode(value).length}\r\n${value}\r\n`;

  const reply = async (connection: Deno.Conn, [name, ...args]: string[]): Promise<string> => {
    const [channel = "", message = ""] = args;
    switch (name?.toUpperCase()) {
      case "SUBSCRIBE":
        subscribers.set(channel, (subscribers.get(channel) ?? new Set()).add(connection));
        return `*3\r\n${bulk("subscribe")}${bulk(channel)}:1\r\n`;
      case "UNSUBSCRIBE":
        subscribers.get(channel)?.delete(connection);
        return `*3\r\n${bulk("unsubscribe")}${bulk(channel)}:0\r\n`;
      case "PUBLISH": {
        const receivers = [...subscribers.get(channel) ?? []];
        const push = `*3\r\n${bulk("message")}${bulk(channel)}${bulk(message)}`;
        await Promise.all(receivers.map((receiver) => receiver.write(encoder.encode(push))));
        return `:${receivers.length}\r\n`;
      }
      case "PING":
        return "+PONG\r\n";
      default:
        return "+OK\r\n";
    }
  };
  const serve = async (connection: Deno.Conn): Promise<void> => {
    open.add(connection);
    const decoder = new TextDecoder();
    const buffer = new Uint8Array(65_536);
    let pending = "";
    try {
      for (;;) {
        const length = await connection.read(buffer).catch(() => null);
        if (length === null) return;
        pending += decoder.decode(buffer.subarray(0, length), { stream: true });
        for (;;) {
          const lines = pending.split("\r\n");
          const count = Number(lines[0]?.slice(1));
          if (!count || lines.length < count * 2 + 2) break;
          const command = lines.slice(2, count * 2 + 1).filter((_, index) => index % 2 === 0);
          pending = lines.slice(count * 2 + 1).join("\r\n");
          await connection.write(encoder.encode(await reply(connection, command)));
        }
      }
    } finally {
      for (const channel of subscribers.values()) channel.delete(connection);
      if (open.delete(connection)) connection.close();
    }
  };
  const accepting = (async () => {
    for await (const connection of listener) connections.push(serve(connection));
  })();
  return {
    url: `redis://127.0.0.1:${(listener.addr as Deno.NetAddr).port}`,
    async close() {
      listener.close();
      await accepting;
      for (const connection of open) {
        open.delete(connection);
        connection.close();
      }
      await Promise.all(connections);
    },
  };
}
