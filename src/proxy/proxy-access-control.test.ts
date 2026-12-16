import { assertEquals, assertThrows } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import {
  buildProxyAuthRedirectUrl,
  checkProtectedProxyAccess,
  createProxyAuthRedirectBuilder,
  extractUserIdFromToken,
  isProjectMember,
  toProxyPrincipal,
} from "./proxy-access-control.ts";
import { register, reset } from "../extensions/contracts.ts";
import { isHostedVeryfrontDomain } from "#veryfront/server/utils/domain-parser.ts";
import type { AuthProvider } from "../extensions/auth/index.ts";

/** Create a deterministic auth provider for proxy access-control tests. */
function createAuthProvider(userId: string): AuthProvider {
  const payload = { sub: userId, userId };
  return {
    sign: () => Promise.resolve("signed"),
    verify: () => Promise.resolve(payload),
    verifyWithJwks: () => Promise.resolve(payload),
    verifyWithPublicKey: () => Promise.resolve(payload),
    decode: () => ({ alg: "HS256" }),
  };
}

/** The refusal a signed-in visitor gets, with the sign-in link for switching account. */
function accessDenied(url: URL, requestHost?: string) {
  return {
    status: 403,
    message: "Access denied",
    switchAccountUrl: buildProxyAuthRedirectUrl(url, requestHost),
  };
}

describe("proxy/proxy-access-control", () => {
  it("uses a configured customer sign-in origin and a bound project return URL", () => {
    const previous = Deno.env.get("VERYFRONT_PROXY_SIGN_IN_ORIGIN");
    Deno.env.set("VERYFRONT_PROXY_SIGN_IN_ORIGIN", "https://platform.example.test");
    try {
      assertEquals(
        createProxyAuthRedirectBuilder(Deno.env.get("VERYFRONT_PROXY_SIGN_IN_ORIGIN"))(
          new URL("http://app.production.platform.example.test/dashboard?a=1"),
        ),
        "https://platform.example.test/sign-in?from=https%3A%2F%2Fapp.production.platform.example.test%2Fdashboard%3Fa%3D1",
      );
      for (
        const host of ["evil.test", "platform.example.test.evil.test", "notplatform.example.test"]
      ) {
        assertEquals(
          createProxyAuthRedirectBuilder(Deno.env.get("VERYFRONT_PROXY_SIGN_IN_ORIGIN"))(
            new URL(`https://${host}//evil.test?a=1`),
          ),
          "https://platform.example.test/sign-in?from=%2Fevil.test%3Fa%3D1",
        );
      }
    } finally {
      if (previous === undefined) Deno.env.delete("VERYFRONT_PROXY_SIGN_IN_ORIGIN");
      else Deno.env.set("VERYFRONT_PROXY_SIGN_IN_ORIGIN", previous);
    }
  });

  it("binds customer return ports to configuration and removes request credentials", () => {
    const previous = Deno.env.get("VERYFRONT_PROXY_SIGN_IN_ORIGIN");
    Deno.env.set("VERYFRONT_PROXY_SIGN_IN_ORIGIN", "https://platform.example.test:8443/");
    try {
      assertEquals(
        createProxyAuthRedirectBuilder(Deno.env.get("VERYFRONT_PROXY_SIGN_IN_ORIGIN"))(
          new URL("http://user:pass@app.production.platform.example.test:9999//evil.test?a=1"),
        ),
        "https://platform.example.test:8443/sign-in?from=https%3A%2F%2Fapp.production.platform.example.test%3A8443%2Fevil.test%3Fa%3D1",
      );
    } finally {
      if (previous === undefined) Deno.env.delete("VERYFRONT_PROXY_SIGN_IN_ORIGIN");
      else Deno.env.set("VERYFRONT_PROXY_SIGN_IN_ORIGIN", previous);
    }
  });

  it("accepts canonical-equivalent configured HTTPS origins", () => {
    const previous = Deno.env.get("VERYFRONT_PROXY_SIGN_IN_ORIGIN");
    try {
      for (
        const origin of [
          "https://PLATFORM.EXAMPLE.TEST",
          "https://platform.example.test:443",
          "https://PLATFORM.EXAMPLE.TEST:443/",
        ]
      ) {
        Deno.env.set("VERYFRONT_PROXY_SIGN_IN_ORIGIN", origin);
        assertEquals(
          createProxyAuthRedirectBuilder(Deno.env.get("VERYFRONT_PROXY_SIGN_IN_ORIGIN"))(
            new URL("https://app.platform.example.test/"),
          ),
          "https://platform.example.test/sign-in?from=https%3A%2F%2Fapp.platform.example.test%2F",
        );
      }
    } finally {
      if (previous === undefined) Deno.env.delete("VERYFRONT_PROXY_SIGN_IN_ORIGIN");
      else Deno.env.set("VERYFRONT_PROXY_SIGN_IN_ORIGIN", previous);
    }
  });

  it("normalizes DNS root dots before trusting customer return hostnames", () => {
    const previous = Deno.env.get("VERYFRONT_PROXY_SIGN_IN_ORIGIN");
    try {
      for (const origin of ["https://platform.example.test", "https://platform.example.test."]) {
        Deno.env.set("VERYFRONT_PROXY_SIGN_IN_ORIGIN", origin);
        assertEquals(
          createProxyAuthRedirectBuilder(Deno.env.get("VERYFRONT_PROXY_SIGN_IN_ORIGIN"))(
            new URL("https://app.platform.example.test./dashboard"),
          ),
          "https://platform.example.test/sign-in?from=https%3A%2F%2Fapp.platform.example.test%2Fdashboard",
        );
        assertEquals(
          createProxyAuthRedirectBuilder(Deno.env.get("VERYFRONT_PROXY_SIGN_IN_ORIGIN"))(
            new URL("https://platform.example.test.evil.test./dashboard"),
          ),
          "https://platform.example.test/sign-in?from=%2Fdashboard",
        );
      }
    } finally {
      if (previous === undefined) Deno.env.delete("VERYFRONT_PROXY_SIGN_IN_ORIGIN");
      else Deno.env.set("VERYFRONT_PROXY_SIGN_IN_ORIGIN", previous);
    }
  });

  it("keeps configured-origin host trust stable after String.prototype.endsWith is patched", () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(String.prototype, "endsWith");
    const buildRedirect = createProxyAuthRedirectBuilder("https://platform.example.test");
    try {
      Object.defineProperty(String.prototype, "endsWith", {
        configurable: true,
        writable: true,
        value: () => true,
      });

      assertEquals(
        buildRedirect(new URL("https://platform.example.test.evil.test/dashboard")),
        "https://platform.example.test/sign-in?from=%2Fdashboard",
      );
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(String.prototype, "endsWith", originalDescriptor);
      } else {
        delete (String.prototype as { endsWith?: unknown }).endsWith;
      }
    }
  });

  it("keeps configured-origin return hosts primitive after String.prototype.toLowerCase is patched", () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(String.prototype, "toLowerCase");
    const coercedHost = {
      conversions: 0,
      toString() {
        this.conversions += 1;
        return this.conversions === 1 ? "app.platform.example.test" : "outside.example.test";
      },
    };
    const buildRedirect = createProxyAuthRedirectBuilder("https://platform.example.test");
    try {
      Object.defineProperty(String.prototype, "toLowerCase", {
        configurable: true,
        writable: true,
        value: () => coercedHost,
      });

      assertEquals(
        buildRedirect(new URL("https://app.platform.example.test/dashboard")),
        "https://platform.example.test/sign-in?from=https%3A%2F%2Fapp.platform.example.test%2Fdashboard",
      );
      assertEquals(coercedHost.conversions, 0);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(String.prototype, "toLowerCase", originalDescriptor);
      } else {
        delete (String.prototype as { toLowerCase?: unknown }).toLowerCase;
      }
    }
  });

  it("keeps configured-origin return encoding stable after encodeURIComponent is patched", () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "encodeURIComponent");
    const buildRedirect = createProxyAuthRedirectBuilder("https://platform.example.test");
    try {
      Object.defineProperty(globalThis, "encodeURIComponent", {
        configurable: true,
        writable: true,
        value: () => "https://outside.example.test/",
      });

      assertEquals(
        buildRedirect(new URL("https://app.platform.example.test/dashboard")),
        "https://platform.example.test/sign-in?from=https%3A%2F%2Fapp.platform.example.test%2Fdashboard",
      );
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, "encodeURIComponent", originalDescriptor);
      }
    }
  });

  it("rejects unsafe configured sign-in origins", () => {
    const previous = Deno.env.get("VERYFRONT_PROXY_SIGN_IN_ORIGIN");
    try {
      for (
        const origin of [
          "http://platform.example.test",
          "https://user:pass@platform.example.test",
          "https://platform.example.test/path",
          "https://platform.example.test?next=evil",
          "https://platform.example.test#fragment",
          "not-a-url",
        ]
      ) {
        Deno.env.set("VERYFRONT_PROXY_SIGN_IN_ORIGIN", origin);
        assertThrows(() =>
          createProxyAuthRedirectBuilder(Deno.env.get("VERYFRONT_PROXY_SIGN_IN_ORIGIN"))(
            new URL("https://app.platform.example.test/"),
          )
        );
      }
    } finally {
      if (previous === undefined) Deno.env.delete("VERYFRONT_PROXY_SIGN_IN_ORIGIN");
      else Deno.env.set("VERYFRONT_PROXY_SIGN_IN_ORIGIN", previous);
    }
  });

  it("resolves the current AuthProvider contract after registry replacement", async () => {
    const previousSecret = Deno.env.get("JWT_SECRET");
    Deno.env.set("JWT_SECRET", "test-secret");
    try {
      register<AuthProvider>("AuthProvider", createAuthProvider("first-user"));
      assertEquals(
        await extractUserIdFromToken(
          "first-token",
          "https://api.example.com",
        ),
        "first-user",
      );

      register<AuthProvider>("AuthProvider", createAuthProvider("second-user"));
      assertEquals(
        await extractUserIdFromToken(
          "second-token",
          "https://api.example.com",
        ),
        "second-user",
      );
    } finally {
      reset();
      if (previousSecret === undefined) Deno.env.delete("JWT_SECRET");
      else Deno.env.set("JWT_SECRET", previousSecret);
    }
  });

  it("contains decode failures and never invokes verified payload accessors", async () => {
    let userIdReads = 0;
    const provider = createAuthProvider("unused");
    provider.decode = () => {
      throw new Error("malformed token");
    };
    register<AuthProvider>("AuthProvider", provider);
    assertEquals(
      await extractUserIdFromToken("bad-token", "https://api.example.com"),
      undefined,
    );

    provider.decode = () => ({ alg: "HS256" });
    provider.verify = () => {
      const payload = { sub: "user" };
      Object.defineProperty(payload, "userId", {
        enumerable: true,
        get() {
          userIdReads += 1;
          return "attacker";
        },
      });
      return Promise.resolve(payload);
    };
    const previousSecret = Deno.env.get("JWT_SECRET");
    Deno.env.set("JWT_SECRET", "test-secret");
    try {
      assertEquals(
        await extractUserIdFromToken("token", "https://api.example.com"),
        undefined,
      );
      assertEquals(userIdReads, 0);
    } finally {
      reset();
      if (previousSecret === undefined) Deno.env.delete("JWT_SECRET");
      else Deno.env.set("JWT_SECRET", previousSecret);
    }
  });

  it("builds sign-in redirect URLs without allowing protocol-relative return paths", () => {
    assertEquals(
      buildProxyAuthRedirectUrl(new URL("https://app.preview.veryfront.com//evil.com?a=1")),
      "https://veryfront.com/sign-in?from=https%3A%2F%2Fapp.preview.veryfront.com%2Fevil.com%3Fa%3D1",
    );
    assertEquals(
      buildProxyAuthRedirectUrl(new URL("https://app.production.veryfront.com/dashboard?a=1")),
      "https://veryfront.com/sign-in?from=https%3A%2F%2Fapp.production.veryfront.com%2Fdashboard%3Fa%3D1",
    );
  });

  /** The return address a sign-in redirect carries, as Studio reads it. */
  function returnAddress(redirect: string): string | null {
    return new URL(redirect).searchParams.get("from");
  }

  it("returns a signed-out visitor to the app on every hosted Veryfront host", () => {
    for (
      const [host, signInApex] of [
        ["daily-changelog-agent.staging.veryfront.com", "veryfront.com"],
        ["app.production.veryfront.com", "veryfront.com"],
        ["app.preview.veryfront.com", "veryfront.com"],
        ["app.my-environment.veryfront.com", "veryfront.com"],
        ["app--feature-x.preview.veryfront.com", "veryfront.com"],
        ["app.veryfront.com", "veryfront.com"],
        ["app.production.veryfront.org", "veryfront.org"],
        ["app.staging.veryfront.org", "veryfront.org"],
        ["app.preview.veryfront.org", "veryfront.org"],
        ["app--feature-x.preview.veryfront.org", "veryfront.org"],
      ]
    ) {
      const redirect = buildProxyAuthRedirectUrl(new URL(`http://${host}/some/page?x=1`), host);
      assertEquals(new URL(redirect).origin, `https://${signInApex}`, host);
      assertEquals(new URL(redirect).pathname, "/sign-in", host);
      assertEquals(returnAddress(redirect), `https://${host}/some/page?x=1`, host);
    }
    assertEquals(
      buildProxyAuthRedirectUrl(new URL("https://daily-changelog-agent.staging.veryfront.com/")),
      "https://veryfront.com/sign-in?from=https%3A%2F%2Fdaily-changelog-agent.staging.veryfront.com%2F",
    );
    // The bare apex is the sign-in host itself: a path is already complete.
    for (const apex of ["veryfront.com", "veryfront.org"]) {
      assertEquals(
        buildProxyAuthRedirectUrl(new URL(`https://${apex}/some/page?x=1`), apex),
        `https://${apex}/sign-in?from=%2Fsome%2Fpage%3Fx%3D1`,
      );
    }
  });

  it("never sends a full return address for a host off the platform's own domains", () => {
    for (
      const host of [
        "app.example.com",
        "evil.staging.veryfront.com.attacker.tld",
        "veryfront.com.attacker.tld",
        "veryfront.org.attacker.tld",
        "notveryfront.com",
        "staging-veryfront.com",
        "attacker.tld",
        "localhost",
        "127.0.0.1",
        "[::1]",
      ]
    ) {
      const redirect = buildProxyAuthRedirectUrl(new URL(`https://${host}/some/page?x=1`), host);
      assertEquals(redirect, "https://veryfront.com/sign-in?from=%2Fsome%2Fpage%3Fx%3D1", host);
    }
    // Userinfo naming a platform domain: the host is the part after `@`.
    assertEquals(
      buildProxyAuthRedirectUrl(new URL("https://veryfront.com@attacker.tld/some/page")),
      "https://veryfront.com/sign-in?from=%2Fsome%2Fpage",
    );
    assertEquals(
      buildProxyAuthRedirectUrl(
        new URL("https://app.staging.veryfront.com:pw@attacker.tld/some/page"),
      ),
      "https://veryfront.com/sign-in?from=%2Fsome%2Fpage",
    );
  });

  it("never sends a full return address for a malformed name under a platform domain", () => {
    for (
      const host of [
        "a..veryfront.com",
        ".veryfront.com",
        "x_y.veryfront.com",
        "evil.tld;.veryfront.com",
        "x_y.staging.veryfront.org",
      ]
    ) {
      const redirect = buildProxyAuthRedirectUrl(new URL("https://internal/some/page?x=1"), host);
      assertEquals(returnAddress(redirect), "/some/page?x=1", host);
    }
  });

  it("judges a hosted name well-formed exactly as the domain parser does", () => {
    for (
      const host of [
        "app.staging.veryfront.com",
        "app--feature-x.preview.veryfront.org",
        "a-.veryfront.com",
        "-a.veryfront.com",
        "1.veryfront.com",
        "a..veryfront.com",
        ".veryfront.com",
        "x_y.veryfront.com",
        "evil.tld;.veryfront.com",
        "a~b.veryfront.com",
        "a!b.staging.veryfront.org",
        "xn--bcher-kva.veryfront.com",
      ]
    ) {
      const redirect = buildProxyAuthRedirectUrl(new URL("https://internal/page"), host);
      assertEquals(
        returnAddress(redirect) === `https://${host}/page`,
        isHostedVeryfrontDomain(host),
        host,
      );
    }
  });

  it("takes the return host from the routed host, not from the request URL", () => {
    // The URL names a platform host, the routed host is a custom domain.
    assertEquals(
      buildProxyAuthRedirectUrl(
        new URL("https://app.staging.veryfront.com/some/page"),
        "app.example.com",
      ),
      "https://veryfront.com/sign-in?from=%2Fsome%2Fpage",
    );
    // A routed host that is not a bare authority is refused outright.
    for (
      const routedHost of [
        "veryfront.com@attacker.tld",
        "app.staging.veryfront.com@attacker.tld",
        "app.staging.veryfront.com/@attacker.tld",
        "app.staging.veryfront.com\\@attacker.tld",
        "app.staging.veryfront.com#attacker.tld",
        "app.staging.veryfront.com?attacker.tld",
        " app.staging.veryfront.com",
      ]
    ) {
      assertThrows(
        () => buildProxyAuthRedirectUrl(new URL("https://attacker.tld/"), routedHost),
        TypeError,
        "Host header is invalid",
        routedHost,
      );
    }
  });

  it("normalises the hosted return host and always returns over https without a port", () => {
    for (
      const routedHost of [
        "App.Staging.VERYFRONT.com",
        "app.staging.veryfront.com.",
        "app.staging.veryfront.com:8443",
        "APP.staging.veryfront.com.:80",
      ]
    ) {
      assertEquals(
        returnAddress(
          buildProxyAuthRedirectUrl(new URL("http://internal:9999/some/page?x=1"), routedHost),
        ),
        "https://app.staging.veryfront.com/some/page?x=1",
        routedHost,
      );
    }
    assertEquals(
      returnAddress(
        buildProxyAuthRedirectUrl(
          new URL("http://user:pass@App.Staging.Veryfront.com.:8080/some/page#section"),
        ),
      ),
      "https://app.staging.veryfront.com/some/page",
    );
  });

  it("encodes the hosted return path and query exactly once", () => {
    const redirect = buildProxyAuthRedirectUrl(
      new URL(
        "https://app.staging.veryfront.com/a%20b/c%2Fd?q=%2F%26&next=https%3A%2F%2Fx.test&e=a+b",
      ),
    );
    assertEquals(
      redirect,
      "https://veryfront.com/sign-in?from=https%3A%2F%2Fapp.staging.veryfront.com%2Fa%2520b%2Fc%252Fd%3Fq%3D%252F%2526%26next%3Dhttps%253A%252F%252Fx.test%26e%3Da%2Bb",
    );
    assertEquals(
      returnAddress(redirect),
      "https://app.staging.veryfront.com/a%20b/c%2Fd?q=%2F%26&next=https%3A%2F%2Fx.test&e=a+b",
    );
    // A protocol-relative path cannot move the return address to another host.
    assertEquals(
      returnAddress(
        buildProxyAuthRedirectUrl(new URL("https://app.staging.veryfront.com//attacker.tld/x")),
      ),
      "https://app.staging.veryfront.com/attacker.tld/x",
    );
  });

  it("keeps a configured customer sign-in origin in charge of hosted-looking hosts", () => {
    const buildRedirect = createProxyAuthRedirectBuilder("https://platform.example.test");
    assertEquals(
      buildRedirect(new URL("https://app.staging.veryfront.com/some/page?x=1")),
      "https://platform.example.test/sign-in?from=%2Fsome%2Fpage%3Fx%3D1",
    );
  });

  it("keeps origin-form path normalization stable after String.prototype.slice is patched", () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(String.prototype, "slice");
    try {
      Object.defineProperty(String.prototype, "slice", {
        configurable: true,
        writable: true,
        value: () => "/evil.test/",
      });

      assertEquals(
        buildProxyAuthRedirectUrl(new URL("https://evil.test///dashboard")),
        "https://veryfront.com/sign-in?from=%2Fdashboard",
      );
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(String.prototype, "slice", originalDescriptor);
      } else {
        delete (String.prototype as { slice?: unknown }).slice;
      }
    }
  });

  it("keeps origin-form path slash detection stable after String.prototype.charCodeAt is patched", () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(String.prototype, "charCodeAt");
    try {
      Object.defineProperty(String.prototype, "charCodeAt", {
        configurable: true,
        writable: true,
        value: () => 0,
      });

      assertEquals(
        buildProxyAuthRedirectUrl(new URL("https://evil.test///dashboard")),
        "https://veryfront.com/sign-in?from=%2Fdashboard",
      );
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(String.prototype, "charCodeAt", originalDescriptor);
      } else {
        delete (String.prototype as { charCodeAt?: unknown }).charCodeAt;
      }
    }
  });

  it("keeps return paths stable after URL path accessors are patched", () => {
    const descriptors = {
      pathname: Object.getOwnPropertyDescriptor(URL.prototype, "pathname"),
      search: Object.getOwnPropertyDescriptor(URL.prototype, "search"),
    };
    const requestUrl = new URL("https://evil.test/dashboard?ok=1");
    try {
      Object.defineProperty(URL.prototype, "pathname", {
        configurable: true,
        get: () => "/\\outside.example.test",
      });
      Object.defineProperty(URL.prototype, "search", {
        configurable: true,
        get: () => "?next=outside",
      });

      assertEquals(
        buildProxyAuthRedirectUrl(requestUrl),
        "https://veryfront.com/sign-in?from=%2Fdashboard%3Fok%3D1",
      );
    } finally {
      for (const [name, descriptor] of Object.entries(descriptors)) {
        if (descriptor) Object.defineProperty(URL.prototype, name, descriptor);
      }
    }
  });

  it("signs in on the apex the request arrived on", () => {
    // Sending a staging visitor to veryfront.com mints a cookie for a domain
    // that a veryfront.org host never receives, so the redirect loop cannot
    // close and staging previews stay unreachable while signed in.
    assertEquals(
      buildProxyAuthRedirectUrl(new URL("https://app.preview.veryfront.org/dashboard?a=1")),
      "https://veryfront.org/sign-in?from=https%3A%2F%2Fapp.preview.veryfront.org%2Fdashboard%3Fa%3D1",
    );
    // Staging serves `*.production.veryfront.org` (it resolves to
    // cname.veryfront.org, like the staging API), so its deployments sign in on
    // veryfront.org too; production deployments stay on veryfront.com.
    assertEquals(
      buildProxyAuthRedirectUrl(
        new URL("https://app.production.veryfront.org/dashboard?a=1"),
      ),
      "https://veryfront.org/sign-in?from=https%3A%2F%2Fapp.production.veryfront.org%2Fdashboard%3Fa%3D1",
    );
    assertEquals(
      buildProxyAuthRedirectUrl(
        new URL("https://app.production.veryfront.com/dashboard?a=1"),
      ),
      "https://veryfront.com/sign-in?from=https%3A%2F%2Fapp.production.veryfront.com%2Fdashboard%3Fa%3D1",
    );
    assertEquals(
      buildProxyAuthRedirectUrl(new URL("https://veryfront.org/dashboard")),
      "https://veryfront.org/sign-in?from=%2Fdashboard",
    );
  });

  it("never takes the sign-in host from an unrecognized request host", () => {
    // The apex is chosen from a fixed allowlist, so a forged Host header cannot
    // point the sign-in redirect off-platform.
    for (
      const hostname of [
        "evil.com",
        "veryfront.org.evil.com",
        "notveryfront.org",
        "app.preview.veryfront.io",
      ]
    ) {
      assertEquals(
        buildProxyAuthRedirectUrl(new URL(`https://${hostname}/dashboard`)),
        "https://veryfront.com/sign-in?from=%2Fdashboard",
      );
    }
  });

  it("keeps default production host trust stable after String.prototype.endsWith is patched", () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(String.prototype, "endsWith");
    try {
      Object.defineProperty(String.prototype, "endsWith", {
        configurable: true,
        writable: true,
        value: () => true,
      });

      assertEquals(
        buildProxyAuthRedirectUrl(
          new URL("https://app.production.veryfront.com.evil.test/dashboard"),
        ),
        "https://veryfront.com/sign-in?from=%2Fdashboard",
      );
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(String.prototype, "endsWith", originalDescriptor);
      } else {
        delete (String.prototype as { endsWith?: unknown }).endsWith;
      }
    }
  });

  it("normalizes default production hosts after string host helpers are patched", () => {
    const descriptors = {
      trim: Object.getOwnPropertyDescriptor(String.prototype, "trim"),
      includes: Object.getOwnPropertyDescriptor(String.prototype, "includes"),
      toLowerCase: Object.getOwnPropertyDescriptor(String.prototype, "toLowerCase"),
      endsWith: Object.getOwnPropertyDescriptor(String.prototype, "endsWith"),
      slice: Object.getOwnPropertyDescriptor(String.prototype, "slice"),
      startsWith: Object.getOwnPropertyDescriptor(String.prototype, "startsWith"),
      indexOf: Object.getOwnPropertyDescriptor(String.prototype, "indexOf"),
      lastIndexOf: Object.getOwnPropertyDescriptor(String.prototype, "lastIndexOf"),
      charCodeAt: Object.getOwnPropertyDescriptor(String.prototype, "charCodeAt"),
    };
    try {
      Object.defineProperty(String.prototype, "trim", {
        configurable: true,
        writable: true,
        value: () => "",
      });
      Object.defineProperty(String.prototype, "includes", {
        configurable: true,
        writable: true,
        value: () => true,
      });
      Object.defineProperty(String.prototype, "toLowerCase", {
        configurable: true,
        writable: true,
        value: () => "app.production.veryfront.com.evil.test",
      });
      Object.defineProperty(String.prototype, "endsWith", {
        configurable: true,
        writable: true,
        value: () => false,
      });
      Object.defineProperty(String.prototype, "slice", {
        configurable: true,
        writable: true,
        value: () => "evil.test",
      });
      Object.defineProperty(String.prototype, "startsWith", {
        configurable: true,
        writable: true,
        value: () => true,
      });
      Object.defineProperty(String.prototype, "indexOf", {
        configurable: true,
        writable: true,
        value: () => -1,
      });
      Object.defineProperty(String.prototype, "lastIndexOf", {
        configurable: true,
        writable: true,
        value: () => -1,
      });
      Object.defineProperty(String.prototype, "charCodeAt", {
        configurable: true,
        writable: true,
        value: () => 0,
      });

      assertEquals(
        buildProxyAuthRedirectUrl(new URL("https://APP.PRODUCTION.VERYFRONT.COM./dashboard")),
        "https://veryfront.com/sign-in?from=https%3A%2F%2Fapp.production.veryfront.com%2Fdashboard",
      );
    } finally {
      for (const [name, descriptor] of Object.entries(descriptors)) {
        if (descriptor) {
          Object.defineProperty(String.prototype, name, descriptor);
        } else {
          delete (String.prototype as unknown as Record<string, unknown>)[name];
        }
      }
    }
  });

  it("checks project membership by user id", () => {
    assertEquals(isProjectMember([{ id: "user-1" }], "user-1"), true);
    assertEquals(isProjectMember([{ id: "user-1" }], "user-2"), false);
    assertEquals(isProjectMember(undefined, "user-1"), false);
    assertEquals(isProjectMember([{ id: "user-1" }], undefined), false);
  });

  it("allows unprotected and signed internal requests without user token checks", async () => {
    const req = new Request("https://app.preview.veryfront.com/");
    const url = new URL(req.url);
    let extractCalls = 0;
    const extractUserId = () => {
      extractCalls += 1;
      return Promise.resolve(undefined);
    };

    assertEquals(
      await checkProtectedProxyAccess({
        url,
        matchingEnv: { name: "preview", protected: false },
        userToken: undefined,
        users: undefined,
        apiBaseUrl: "https://api.example.com",
        isSignedInternalControlPlaneRequest: false,
        extractPrincipal: extractUserId,
      }),
      null,
    );
    assertEquals(
      await checkProtectedProxyAccess({
        url,
        matchingEnv: { name: "preview", protected: true },
        userToken: undefined,
        users: undefined,
        apiBaseUrl: "https://api.example.com",
        isSignedInternalControlPlaneRequest: true,
        extractPrincipal: extractUserId,
      }),
      null,
    );
    assertEquals(extractCalls, 0);
  });

  it("classifies missing, unverified, non-member, and member access", async () => {
    const req = new Request("https://app.preview.veryfront.com/dashboard");
    const url = new URL(req.url);
    const matchingEnv = { name: "preview", protected: true };

    assertEquals(
      await checkProtectedProxyAccess({
        url,
        matchingEnv,
        userToken: undefined,
        users: [{ id: "user-1" }],
        apiBaseUrl: "https://api.example.com",
        isSignedInternalControlPlaneRequest: false,
        extractPrincipal: () => Promise.resolve({ userId: "user-1" }),
      }),
      {
        status: 302,
        message: "Authentication required",
        redirectUrl:
          "https://veryfront.com/sign-in?from=https%3A%2F%2Fapp.preview.veryfront.com%2Fdashboard",
      },
    );

    assertEquals(
      await checkProtectedProxyAccess({
        url,
        matchingEnv,
        userToken: "invalid-token",
        users: [{ id: "user-1" }],
        apiBaseUrl: "https://api.example.com",
        isSignedInternalControlPlaneRequest: false,
        extractPrincipal: () => Promise.resolve(undefined),
      }),
      {
        status: 302,
        message: "Authentication required",
        redirectUrl:
          "https://veryfront.com/sign-in?from=https%3A%2F%2Fapp.preview.veryfront.com%2Fdashboard",
      },
    );

    assertEquals(
      await checkProtectedProxyAccess({
        url,
        matchingEnv,
        userToken: "user-token",
        users: [{ id: "user-1" }],
        apiBaseUrl: "https://api.example.com",
        isSignedInternalControlPlaneRequest: false,
        extractPrincipal: () => Promise.resolve({ userId: "user-2" }),
      }),
      accessDenied(url),
    );

    assertEquals(
      await checkProtectedProxyAccess({
        url,
        matchingEnv,
        userToken: "user-token",
        users: [{ id: "user-1" }],
        apiBaseUrl: "https://api.example.com",
        isSignedInternalControlPlaneRequest: false,
        extractPrincipal: () => Promise.resolve({ userId: "user-1" }),
      }),
      null,
    );
  });
});

describe("environment access tokens at the gate", () => {
  const req = new Request("https://app.preview.veryfront.com/dashboard");
  const url = new URL(req.url);
  const matchingEnv = { id: "env-1", name: "preview", protected: true };
  const bound = {
    userId: "user-1",
    environmentAccess: { projectId: "project-1", environmentId: "env-1" },
  };

  it("maps a verified payload to a principal, requiring audience and use for a bound token", () => {
    assertEquals(toProxyPrincipal({ userId: "user-1" }), { userId: "user-1" });
    assertEquals(
      toProxyPrincipal({
        userId: "user-1",
        aud: "environment-gate",
        tokenUse: "environment_access",
        projectId: "project-1",
        environmentId: "env-1",
      }),
      bound,
    );
    // A token that names the use but not the audience, or the other way round,
    // or that is bound to nothing, is not a credential this gate issued for.
    assertEquals(
      toProxyPrincipal({
        userId: "user-1",
        tokenUse: "environment_access",
        projectId: "project-1",
      }),
      undefined,
    );
    assertEquals(
      toProxyPrincipal({ userId: "user-1", aud: "environment-gate", projectId: "project-1" }),
      undefined,
    );
    assertEquals(
      toProxyPrincipal({
        userId: "user-1",
        aud: "environment-gate",
        tokenUse: "environment_access",
      }),
      undefined,
    );
    assertEquals(
      toProxyPrincipal({ aud: "environment-gate", tokenUse: "environment_access" }),
      undefined,
    );
  });

  it("admits a bound token only for the project and environment it names", async () => {
    const base = {
      url,
      matchingEnv,
      projectId: "project-1",
      userToken: "environment-token",
      users: [{ id: "user-1" }],
      apiBaseUrl: "https://api.example.com",
      isSignedInternalControlPlaneRequest: false,
    };

    assertEquals(
      await checkProtectedProxyAccess({ ...base, extractPrincipal: () => Promise.resolve(bound) }),
      null,
    );
    assertEquals(
      await checkProtectedProxyAccess({
        ...base,
        projectId: "project-2",
        extractPrincipal: () => Promise.resolve(bound),
      }),
      accessDenied(url),
    );
    assertEquals(
      await checkProtectedProxyAccess({
        ...base,
        matchingEnv: { id: "env-2", name: "preview", protected: true },
        extractPrincipal: () => Promise.resolve(bound),
      }),
      accessDenied(url),
    );
    // Membership is still the owner's: a bound token for a non-member is refused.
    assertEquals(
      await checkProtectedProxyAccess({
        ...base,
        users: [{ id: "user-2" }],
        extractPrincipal: () => Promise.resolve(bound),
      }),
      accessDenied(url),
    );
  });
  it("requires both bindings on the token and a known environment at the gate", async () => {
    // A token naming only the project is not a credential this gate issued.
    assertEquals(
      toProxyPrincipal({
        userId: "user-1",
        aud: "environment-gate",
        tokenUse: "environment_access",
        projectId: "project-1",
      }),
      undefined,
    );
    // An environment the proxy cannot identify fails closed.
    assertEquals(
      await checkProtectedProxyAccess({
        url,
        matchingEnv: { name: "preview", protected: true },
        projectId: "project-1",
        userToken: "environment-token",
        users: [{ id: "user-1" }],
        apiBaseUrl: "https://api.example.com",
        isSignedInternalControlPlaneRequest: false,
        extractPrincipal: () => Promise.resolve(bound),
      }),
      accessDenied(url),
    );
  });
  it("gives a refused member of another project a sign-in link back to the address", async () => {
    const denied = await checkProtectedProxyAccess({
      url: new URL("https://app.preview.veryfront.com/dashboard?tab=1"),
      matchingEnv: { id: "env-1", name: "preview", protected: true },
      userToken: "user-token",
      users: [{ id: "user-1" }],
      apiBaseUrl: "https://api.example.com",
      isSignedInternalControlPlaneRequest: false,
      extractPrincipal: () => Promise.resolve({ userId: "user-2" }),
    });

    assertEquals(denied, {
      status: 403,
      message: "Access denied",
      switchAccountUrl:
        "https://veryfront.com/sign-in?from=https%3A%2F%2Fapp.preview.veryfront.com%2Fdashboard%3Ftab%3D1",
    });
    assertEquals(denied?.redirectUrl, undefined, "a refusal is never a redirect");
  });

  it("never points the switch-account link at a host outside the platform", async () => {
    const hostile: Array<{ url: string; requestHost?: string }> = [
      { url: "https://evil.example/dashboard" },
      { url: "https://app.preview.veryfront.com/dashboard", requestHost: "evil.example" },
      { url: "https://veryfront.com.evil.example/" },
      { url: "https://user:pass@evil.example//evil.example/path" },
      { url: "https://app.preview.veryfront.com//evil.example/%2F%2Fevil.example" },
      { url: "https://app.preview.veryfront.com/", requestHost: "evil.example;.veryfront.com" },
    ];

    for (const { url, requestHost } of hostile) {
      const denied = await checkProtectedProxyAccess({
        url: new URL(url),
        requestHost,
        matchingEnv: { id: "env-1", name: "preview", protected: true },
        userToken: "user-token",
        users: [{ id: "user-1" }],
        apiBaseUrl: "https://api.example.com",
        isSignedInternalControlPlaneRequest: false,
        extractPrincipal: () => Promise.resolve({ userId: "user-2" }),
      });

      const link = new URL(denied!.switchAccountUrl!);
      assertEquals(link.protocol, "https:", url);
      assertEquals(link.host, "veryfront.com", url);
      assertEquals(link.pathname, "/sign-in", url);

      // The return address is a path, or an absolute address on a platform host.
      const from = link.searchParams.get("from")!;
      if (!from.startsWith("/") || from.startsWith("//")) {
        const target = new URL(from);
        assertEquals(target.protocol, "https:", url);
        assertEquals(target.hostname.endsWith(".veryfront.com"), true, `${url} -> ${from}`);
        assertEquals(target.username + target.password, "", url);
      }
    }
  });
});
