import { defineSchema } from "veryfront/schemas";
import { createCloudOnboardingTransport } from "../shared/cloud-onboarding-transport.ts";

const startResponse = defineSchema((v) =>
  v.object({
    device_code: v.string().regex(/^[a-f0-9]{64}$/),
    user_code: v.string().regex(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/),
    verification_uri: v.string(),
    expires_in: v.number().int().min(1).max(900),
    interval: v.number().int().min(1).max(60),
  })
);
const pollResponse = defineSchema((v) =>
  v.object({
    status: v.enum(["pending", "approved", "denied", "expired"]),
    access_token: v.string().min(1).optional(),
  })
);

interface DeviceLoginOptions {
  transport?: typeof fetch;
  show?: (line: string) => void;
  wait?: (ms: number) => Promise<void>;
}

function deviceLoginUrl(apiUrl: string): URL {
  const endpoint = apiUrl.replace(/\/+$/, "") + "/auth/device";
  const url = new URL(endpoint);
  if (
    url.username || url.password || url.search || url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  ) {
    throw new Error("Device sign-in requires HTTPS or a local API.");
  }
  return url;
}

export async function requestDeviceLogin(
  apiUrl: string,
  options: DeviceLoginOptions = {},
): Promise<string> {
  const transport = options.transport ?? createCloudOnboardingTransport(apiUrl);
  const show = options.show ?? console.log;
  const wait = options.wait ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const url = deviceLoginUrl(apiUrl);
  const endpoint = url.href;
  async function post(code?: string): Promise<unknown> {
    const response = await transport(code ? endpoint + "/token" : endpoint, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      ...(code
        ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ device_code: code }),
        }
        : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Device sign-in failed (HTTP ${response.status}).`);
    }
    return await response.json();
  }
  const start = startResponse().safeParse(await post());
  if (!start.success || start.data.verification_uri !== url.href) {
    throw new Error("Invalid device sign-in response.");
  }
  const { user_code, device_code, expires_in, interval } = start.data;
  const deadline = Date.now() + expires_in * 1000;
  show(
    `Open ${url.href} in your browser and enter ${user_code} to approve this CLI. Do not share the code.`,
  );
  while (Date.now() < deadline) {
    await wait(interval * 1000);
    if (Date.now() >= deadline) break;
    const result = pollResponse().safeParse(await post(device_code));
    if (!result.success) throw new Error("Invalid device sign-in response.");
    const { status, access_token } = result.data;
    if (status === "pending") continue;
    if (status === "approved" && access_token) return access_token;
    if (status === "denied") throw new Error("Device sign-in denied.");
    if (status === "expired") break;
    throw new Error("Invalid device sign-in response.");
  }
  throw new Error("Device sign-in expired. Run veryfront login --no-browser again.");
}
