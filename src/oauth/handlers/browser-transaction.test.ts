import { assertEquals, assertMatch, assertNotEquals } from "#std/assert";
import {
  createOAuthBrowserTransaction,
  readOAuthBrowserTransaction,
} from "./browser-transaction.ts";

const HTTPS = new URL("https://app.example.test");
const HTTP = new URL("http://localhost:3000");
const STATE = "0123456789abcdef0123456789abcdef";

Deno.test("OAuth transaction cookies round-trip on HTTPS and loopback HTTP", async () => {
  for (const appUrl of [HTTPS, HTTP]) {
    const transaction = await createOAuthBrowserTransaction(STATE, appUrl);
    const cookie = transaction.setCookie.split(";", 1)[0]!;
    const restored = await readOAuthBrowserTransaction(STATE, appUrl, `session=example; ${cookie}`);
    assertEquals(restored?.stateKey, transaction.stateKey);
    assertMatch(
      transaction.setCookie,
      /; Path=\/; HttpOnly(; Secure)?; SameSite=Lax; Max-Age=600$/,
    );
    assertEquals(cookie.startsWith("__Host-"), appUrl === HTTPS);
    assertEquals(transaction.setCookie.includes("; Secure;"), appUrl === HTTPS);
    assertEquals(
      restored?.clearCookie,
      transaction.setCookie.replace(/=[^;]+;/, "=;").replace("Max-Age=600", "Max-Age=0"),
    );
  }
});

Deno.test("OAuth transaction cookies have unique keys and strict cookie parsing", async () => {
  const first = await createOAuthBrowserTransaction(STATE, HTTPS);
  const second = await createOAuthBrowserTransaction(STATE, HTTPS);
  assertNotEquals(first.stateKey, second.stateKey);
  assertNotEquals(first.setCookie, second.setCookie);
  const cookie = first.setCookie.split(";", 1)[0]!;
  assertEquals(await readOAuthBrowserTransaction(STATE, HTTPS, null), null);
  assertEquals(await readOAuthBrowserTransaction(STATE, HTTPS, `${cookie}; ${cookie}`), null);
  assertEquals(
    await readOAuthBrowserTransaction(STATE, HTTPS, cookie.replace(/=.*/, "=invalid")),
    null,
  );
  assertEquals(await readOAuthBrowserTransaction("another-state", HTTPS, cookie), null);
  assertEquals(await readOAuthBrowserTransaction(STATE, HTTP, cookie), null);
});
