import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  getEffectiveProjectSlug,
  HOSTED_ENVIRONMENT_NAMES,
  isHostedEnvironmentName,
  isHostedVeryfrontDomain,
  isLocalDevHost,
  isVeryfrontDomain,
  parseConfiguredPlatformRoots,
  parseConfiguredProjectDomain,
  parseProjectDomain,
} from "./domain-parser.ts";

describe("domain-parser", () => {
  describe("admin-configured platform roots", () => {
    const root = "verified-0924.127.0.0.1.sslip.io";

    it("parses an explicit operator root without changing host state", () => {
      const parsed = parseConfiguredProjectDomain(`app.preview.${root}`, [root]);
      assertEquals(parsed?.slug, "app");
      assertEquals(parsed?.environment, "preview");
      assertEquals(parsed?.isVeryfrontDomain, true);
    });

    it("recognizes exact preview, staging and production hosts", () => {
      const roots = parseConfiguredPlatformRoots(
        `  ${root.toUpperCase()} , customer.example.test `,
      );
      assertEquals(roots, [root, "customer.example.test"]);
      assertEquals(parseConfiguredProjectDomain(`app--feature.preview.${root}`, roots), {
        slug: "app",
        branch: "feature",
        environment: "preview",
        isVeryfrontDomain: true,
        isDraft: true,
        allowIframeEmbed: true,
      });
      assertEquals(
        parseConfiguredProjectDomain(`app.staging.${root}`, roots)?.environment,
        "staging",
      );
      assertEquals(
        parseConfiguredProjectDomain(`app.production.${root}`, roots)?.environment,
        "production",
      );
    });

    it("does not claim unconfigured public wildcard DNS or adjacent labels", () => {
      for (
        const host of [
          `app.preview.${root}`,
          "app.preview.127.0.0.1.sslip.io",
        ]
      ) {
        assertEquals(parseConfiguredProjectDomain(host, []), null);
      }
      for (
        const host of [
          `app.${root}`,
          `preview.${root}`,
          `app.development.${root}`,
          `app.preview.evil${root}`,
          `app.preview.${root}.evil.example`,
          `other.app.preview.${root}`,
        ]
      ) {
        assertEquals(parseConfiguredProjectDomain(host, [root]), null, host);
      }
    });

    it("uses the longest configured suffix at a label boundary", () => {
      const roots = parseConfiguredPlatformRoots("example.test,customer.example.test");
      assertEquals(roots, ["customer.example.test", "example.test"]);
      assertEquals(
        parseConfiguredProjectDomain("app.preview.customer.example.test", roots)?.slug,
        "app",
      );
      assertEquals(
        parseConfiguredProjectDomain("app.production.example.test", roots)?.environment,
        "production",
      );
      assertEquals(
        parseConfiguredProjectDomain("app.preview.notcustomer.example.test", roots),
        null,
      );
    });

    it("refuses malformed or wildcard admin roots", () => {
      for (
        const value of [
          "*.sslip.io",
          ".example.test",
          "example.test.",
          "http://example.test",
          "localhost",
          "127.0.0.1",
          "foo..bar",
          "-foo.example",
          "foo.example:443",
          "example.test,,other.test",
        ]
      ) {
        let refused = false;
        try {
          parseConfiguredPlatformRoots(value);
        } catch {
          refused = true;
        }
        assertEquals(refused, true, value);
      }
    });
  });

  describe("parseProjectDomain", () => {
    it("localhost preview", () => {
      const result = parseProjectDomain("myproject.preview.localhost:8080");
      assertEquals(result.slug, "myproject");
      assertEquals(result.branch, null);
      assertEquals(result.environment, "preview");
      assertEquals(result.isVeryfrontDomain, true);
      assertEquals(result.isDraft, true);
    });

    it("localhost preview with branch", () => {
      const result = parseProjectDomain("myproject--feature-x.preview.localhost");
      assertEquals(result.slug, "myproject");
      assertEquals(result.branch, "feature-x");
      assertEquals(result.environment, "preview");
    });

    it("localhost base (mirrors production)", () => {
      const result = parseProjectDomain("myproject.localhost:8080");
      assertEquals(result.slug, "myproject");
      assertEquals(result.environment, "production");
      assertEquals(result.isVeryfrontDomain, true);
      assertEquals(result.isDraft, false);
    });

    it("localhost prod (custom domain simulation)", () => {
      const result = parseProjectDomain("example.com.prod.localhost");
      assertEquals(result.slug, null);
      assertEquals(result.environment, "production");
      assertEquals(result.isVeryfrontDomain, false);
    });

    it("plain localhost", () => {
      const result = parseProjectDomain("localhost");
      assertEquals(result.slug, null);
      assertEquals(result.environment, "development");
      assertEquals(result.isVeryfrontDomain, true);
      assertEquals(result.isDraft, true);
    });

    it("local preview environment root (localhost)", () => {
      const result = parseProjectDomain("preview.localhost");
      assertEquals(result.slug, null);
      assertEquals(result.environment, "preview");
      assertEquals(result.isVeryfrontDomain, true);
      assertEquals(result.isDraft, true);
    });

    it("public loopback-resolving wildcard DNS roots are not local dev domains", () => {
      // `localhost` is the only local dev root. Public names that happen to
      // resolve to 127.0.0.1 are ordinary registrable domains and must fall
      // through to the custom-domain path.
      for (
        const host of [
          "wildcard-dns.example",
          "myproject.wildcard-dns.example",
          "myproject.preview.wildcard-dns.example",
        ]
      ) {
        const result = parseProjectDomain(host);
        assertEquals(result.slug, null, host);
        assertEquals(result.environment, null, host);
        assertEquals(result.isVeryfrontDomain, false, host);
      }
    });

    it("veryfront.com preview", () => {
      const result = parseProjectDomain("myproject.preview.veryfront.com");
      assertEquals(result.slug, "myproject");
      assertEquals(result.environment, "preview");
      assertEquals(result.isDraft, true);
    });

    it("veryfront.org preview with branch", () => {
      const result = parseProjectDomain("myproject--main.preview.veryfront.org");
      assertEquals(result.slug, "myproject");
      assertEquals(result.branch, "main");
    });

    it("veryfront.com staging", () => {
      const result = parseProjectDomain("myproject.staging.veryfront.com");
      assertEquals(result.slug, "myproject");
      assertEquals(result.environment, "staging");
      assertEquals(result.isDraft, false);
    });

    it("veryfront.com production", () => {
      const result = parseProjectDomain("myproject.production.veryfront.com");
      assertEquals(result.slug, "myproject");
      assertEquals(result.environment, "production");
      assertEquals(result.isDraft, false);
    });

    it("veryfront.com bare subdomain is not recognized (no longer supported)", () => {
      const result = parseProjectDomain("myproject.veryfront.com");
      assertEquals(result.slug, null);
      assertEquals(result.environment, null);
      assertEquals(result.isVeryfrontDomain, false);
    });

    it("local dev explicit production: {slug}.production.localhost", () => {
      const result = parseProjectDomain("myproject.production.localhost:8080");
      assertEquals(result.slug, "myproject");
      assertEquals(result.environment, "production");
      assertEquals(result.isVeryfrontDomain, true);
      assertEquals(result.isDraft, false);
    });

    it("local dev explicit staging: {slug}.staging.localhost", () => {
      const result = parseProjectDomain("myproject.staging.localhost:8080");
      assertEquals(result.slug, "myproject");
      assertEquals(result.environment, "staging");
      assertEquals(result.isVeryfrontDomain, true);
      assertEquals(result.isDraft, false);
    });

    it("environment root (no slug)", () => {
      const result = parseProjectDomain("preview.veryfront.com");
      assertEquals(result.slug, null);
      assertEquals(result.environment, "preview");
      assertEquals(result.isVeryfrontDomain, true);
    });

    it("local staging environment root (localhost)", () => {
      const result = parseProjectDomain("staging.localhost");
      assertEquals(result.slug, null);
      assertEquals(result.environment, "staging");
      assertEquals(result.isVeryfrontDomain, true);
      assertEquals(result.isDraft, false);
    });

    it("local production environment root (localhost)", () => {
      const result = parseProjectDomain("production.localhost");
      assertEquals(result.slug, null);
      assertEquals(result.environment, "production");
      assertEquals(result.isVeryfrontDomain, true);
      assertEquals(result.isDraft, false);
    });

    it("production environment root (veryfront.com)", () => {
      const result = parseProjectDomain("production.veryfront.com");
      assertEquals(result.slug, null);
      assertEquals(result.environment, "production");
      assertEquals(result.isVeryfrontDomain, true);
      assertEquals(result.isDraft, false);
    });

    it("staging environment root (veryfront.com)", () => {
      const result = parseProjectDomain("staging.veryfront.com");
      assertEquals(result.slug, null);
      assertEquals(result.environment, "staging");
      assertEquals(result.isVeryfrontDomain, true);
      assertEquals(result.isDraft, false);
    });

    it("local unknown namespace is not recognized", () => {
      const result = parseProjectDomain("myproject.foobar.localhost");
      assertEquals(result.slug, null);
      assertEquals(result.environment, null);
      assertEquals(result.isVeryfrontDomain, false);
    });

    it("custom domain (not recognized)", () => {
      const result = parseProjectDomain("example.com");
      assertEquals(result.slug, null);
      assertEquals(result.environment, null);
      assertEquals(result.isVeryfrontDomain, false);
    });

    it("handles mixed case domains", () => {
      const result = parseProjectDomain("MyProject.preview.localhost");
      assertEquals(result.slug, "MyProject");
      assertEquals(result.environment, "preview");
    });
  });

  describe("isVeryfrontDomain", () => {
    it("recognizes veryfront.com", () => {
      assertEquals(isVeryfrontDomain("myproject.veryfront.com"), true);
      assertEquals(isVeryfrontDomain("myproject.preview.veryfront.com"), true);
    });

    it("recognizes localhost", () => {
      assertEquals(isVeryfrontDomain("myproject.localhost:8080"), true);
      assertEquals(isVeryfrontDomain("localhost"), true);
    });

    it("rejects custom domains", () => {
      assertEquals(isVeryfrontDomain("example.com"), false);
    });

    it("rejects public loopback-resolving wildcard DNS roots", () => {
      assertEquals(isVeryfrontDomain("wildcard-dns.example"), false);
      assertEquals(isVeryfrontDomain("myproject.wildcard-dns.example:3001"), false);
    });
  });

  describe("getEffectiveProjectSlug", () => {
    it("prefers slug from host", () => {
      const result = getEffectiveProjectSlug("myproject.preview.localhost", "default");
      assertEquals(result.slug, "myproject");
      assertEquals(result.fromHost, true);
    });

    it("falls back to config", () => {
      const result = getEffectiveProjectSlug("example.com", "default");
      assertEquals(result.slug, "default");
      assertEquals(result.fromHost, false);
    });
  });

  describe("branch extraction for preview URLs", () => {
    it("extracts branch from veryfront.com preview URL", () => {
      const result = parseProjectDomain("patient-rosalind-hltxd--foo.preview.veryfront.com");
      assertEquals(result.slug, "patient-rosalind-hltxd");
      assertEquals(result.branch, "foo");
      assertEquals(result.environment, "preview");
      assertEquals(result.isDraft, true);
      assertEquals(result.isVeryfrontDomain, true);
    });

    it("extracts branch from localhost preview URL", () => {
      const result = parseProjectDomain("myproject--feature-branch.preview.localhost:8080");
      assertEquals(result.slug, "myproject");
      assertEquals(result.branch, "feature-branch");
      assertEquals(result.environment, "preview");
      assertEquals(result.isDraft, true);
    });

    it("returns null branch when no double-dash separator", () => {
      const result = parseProjectDomain("myproject.preview.veryfront.com");
      assertEquals(result.slug, "myproject");
      assertEquals(result.branch, null);
      assertEquals(result.environment, "preview");
    });

    it("handles branch with hyphens", () => {
      const result = parseProjectDomain("project--fix-bug-123.preview.veryfront.com");
      assertEquals(result.slug, "project");
      assertEquals(result.branch, "fix-bug-123");
    });

    it("handles branch from base domain (mirrors production)", () => {
      const result = parseProjectDomain("myproject--experiment.localhost:3001");
      assertEquals(result.slug, "myproject");
      assertEquals(result.branch, "experiment");
      assertEquals(result.environment, "production");
      assertEquals(result.isDraft, false);
    });
  });

  describe("isLocalDevHost", () => {
    it("recognizes loopback addresses", () => {
      assertEquals(isLocalDevHost("localhost"), true);
      assertEquals(isLocalDevHost("localhost:3000"), true);
      assertEquals(isLocalDevHost("127.0.0.1"), true);
      assertEquals(isLocalDevHost("127.0.0.1:8080"), true);
      assertEquals(isLocalDevHost("0.0.0.0"), true);
      assertEquals(isLocalDevHost("0.0.0.0:3000"), true);
    });

    it("recognizes *.localhost (W3C secure context)", () => {
      assertEquals(isLocalDevHost("myproject.localhost"), true);
      assertEquals(isLocalDevHost("myproject.localhost:3000"), true);
    });

    it("recognizes the bare local dev root", () => {
      assertEquals(isLocalDevHost("localhost"), true);
      assertEquals(isLocalDevHost("localhost:8080"), true);
    });

    it("recognizes slug-only local dev domains", () => {
      assertEquals(isLocalDevHost("myproject.localhost"), true);
      assertEquals(isLocalDevHost("myproject.localhost:3001"), true);
    });

    it("rejects the bare production root", () => {
      // `production.localhost` parses as the production environment, so it is a
      // production simulation rather than a dev host. A `.production.` substring
      // test alone misses it, because the label is leading rather than infixed.
      assertEquals(isLocalDevHost("production.localhost"), false);
      assertEquals(isLocalDevHost("production.localhost:3000"), false);
      assertEquals(isLocalDevHost("staging.localhost"), false);
    });

    it("recognizes preview local dev domains", () => {
      assertEquals(isLocalDevHost("myproject.preview.localhost"), true);
      assertEquals(isLocalDevHost("myproject.preview.localhost:3001"), true);
      assertEquals(isLocalDevHost("preview.localhost"), true);
    });

    it("rejects explicit production local dev domains", () => {
      assertEquals(isLocalDevHost("myproject.production.localhost"), false);
    });

    it("rejects explicit staging local dev domains", () => {
      assertEquals(isLocalDevHost("myproject.staging.localhost"), false);
    });

    it("rejects custom domain simulation", () => {
      assertEquals(isLocalDevHost("example.com.prod.localhost"), false);
    });

    // `localhost` is a single label with no registrable domain, so `*.localhost`
    // cannot be admitted by a blanket suffix test the way a two-label root could.
    // It goes through the same parse, which keeps the non-dev namespaces out.
    it("classifies *.localhost by parse, not by a blanket suffix allow", () => {
      assertEquals(isLocalDevHost("myproject.production.localhost:3000"), false);
      assertEquals(isLocalDevHost("myproject.staging.localhost:3000"), false);
      assertEquals(isLocalDevHost("staging.localhost"), false);
      assertEquals(isLocalDevHost("myproject.foobar.localhost"), false);
      assertEquals(isLocalDevHost("example.com.prod.localhost"), false);
      assertEquals(isLocalDevHost("a.b.c.localhost"), false);
      assertEquals(isLocalDevHost("myproject.localhost"), true);
      assertEquals(isLocalDevHost("myproject.preview.localhost"), true);
    });

    it("rejects hosts that merely contain or prefix the local root", () => {
      // A suffix test must anchor: `notlocalhost` and `localhost.attacker.example`
      // both end with or start with the root's characters without being under it.
      assertEquals(isLocalDevHost("notlocalhost"), false);
      assertEquals(isLocalDevHost("localhost.attacker.example"), false);
      assertEquals(isLocalDevHost("myproject.localhost.attacker.example"), false);
    });

    it("rejects public loopback-resolving wildcard DNS roots", () => {
      assertEquals(isLocalDevHost("wildcard-dns.example"), false);
      assertEquals(isLocalDevHost("myproject.wildcard-dns.example:3001"), false);
      assertEquals(isLocalDevHost("myproject.preview.wildcard-dns.example"), false);
    });

    it("rejects custom domains", () => {
      assertEquals(isLocalDevHost("example.com"), false);
      assertEquals(isLocalDevHost("mysite.org"), false);
    });

    it("rejects production veryfront domains", () => {
      assertEquals(isLocalDevHost("myproject.preview.veryfront.com"), false);
      assertEquals(isLocalDevHost("myproject.veryfront.com"), false);
    });

    it("rejects unknown namespace on local dev domains", () => {
      assertEquals(isLocalDevHost("myproject.foobar.localhost"), false);
    });
  });

  describe("allowIframeEmbed", () => {
    it("allows embed for veryfront domains", () => {
      assertEquals(parseProjectDomain("myproject.production.veryfront.com").allowIframeEmbed, true);
      assertEquals(parseProjectDomain("myproject.preview.veryfront.com").allowIframeEmbed, true);
      assertEquals(parseProjectDomain("myproject.localhost").allowIframeEmbed, true);
    });

    it("allows embed for localhost", () => {
      assertEquals(parseProjectDomain("localhost").allowIframeEmbed, true);
      assertEquals(parseProjectDomain("localhost:3000").allowIframeEmbed, true);
    });

    it("allows embed for xip.io and zip.io", () => {
      assertEquals(parseProjectDomain("192.168.1.1.xip.io").allowIframeEmbed, true);
      assertEquals(parseProjectDomain("myproject.zip.io").allowIframeEmbed, true);
    });

    it("disallows embed for custom domains", () => {
      assertEquals(parseProjectDomain("example.com").allowIframeEmbed, false);
      assertEquals(parseProjectDomain("mysite.org").allowIframeEmbed, false);
    });

    it("disallows embed for prod custom domain simulation", () => {
      assertEquals(parseProjectDomain("example.com.prod.localhost").allowIframeEmbed, false);
    });
  });

  describe("environment addresses", () => {
    const label = "vfe---0y3mdbdz8bvsyssyv792px9mp-0y3mdbdz8bvsyssyv792px9mq";
    const environmentAddress = {
      projectId: "10000000-1000-4000-8000-100000000001",
      environmentId: "10000000-1000-4000-8000-100000000002",
    };

    it("reads both IDs on a production host and names no slug", () => {
      for (
        const host of [
          `${label}.production.veryfront.com`,
          `${label.toUpperCase()}.production.veryfront.org:443`,
          `${label}.production.localhost:3000`,
        ]
      ) {
        assertEquals(parseProjectDomain(host), {
          slug: null,
          branch: null,
          environment: "production",
          isVeryfrontDomain: true,
          isDraft: false,
          allowIframeEmbed: true,
          environmentAddress,
        }, host);
        assertEquals(getEffectiveProjectSlug(host, "configured").fromHost, false);
      }
    });

    it("reserves the label on every other platform host", () => {
      for (
        const host of [
          "vfe---app.production.veryfront.com",
          `${label}0.production.veryfront.com`,
          `${label}.staging.veryfront.com`,
          `${label}.preview.veryfront.com`,
          `${label}.localhost`,
          `${label}.veryfront.com`,
          `${label}.development.VERYFRONT.com`,
          "vfe---a_b.production.veryfront.com",
          `${label}.production.veryfront.com:`,
          `${label}.production.veryfront.com.`,
        ]
      ) {
        const parsed = parseProjectDomain(host);
        assertEquals(parsed.slug, null, host);
        assertEquals(parsed.branch, null, host);
        assertEquals(parsed.environmentAddress, null, host);
      }
    });

    it("does not change any other host", () => {
      for (
        const host of [
          "app.production.veryfront.com",
          "vfe.production.veryfront.com",
          "vfe--feature.preview.veryfront.com",
          `${label.replace("vfe", "vfp")}.preview.veryfront.com`,
          `${label}.production.example.com`,
          "production.veryfront.com",
          "localhost",
        ]
      ) {
        assertEquals("environmentAddress" in parseProjectDomain(host), false, host);
      }
    });
  });

  describe("HOSTED_ENVIRONMENT_NAMES", () => {
    it("names exactly the labels parseProjectDomain routes to a hosted project", () => {
      for (const name of HOSTED_ENVIRONMENT_NAMES) {
        const parsed = parseProjectDomain(`myproject.${name}.veryfront.com`);
        assertEquals(parsed.slug, "myproject", `${name} must resolve a project slug`);
        assertEquals(parsed.environment, name);
        assertEquals(parsed.isVeryfrontDomain, true);
      }
    });

    it("excludes labels the hosted platform cannot route", () => {
      // `development` is the one that matters: it is a valid local environment
      // and reads like a natural deploy target, but no hosted rule produces it.
      for (const name of ["development", "dev", "qa", "test", "sandbox"]) {
        assertEquals(isHostedEnvironmentName(name), false, `${name} must not be hosted-routable`);
        const parsed = parseProjectDomain(`myproject.${name}.veryfront.com`);
        assertEquals(parsed.slug, null, `${name} must not resolve a project slug`);
        assertEquals(parsed.environment, null);
        assertEquals(parsed.isVeryfrontDomain, false);
      }
    });

    it("matches environment names case-insensitively", () => {
      assertEquals(isHostedEnvironmentName("Production"), true);
      assertEquals(isHostedEnvironmentName("STAGING"), true);
      assertEquals(isHostedEnvironmentName("Development"), false);
    });

    it("answers about the label, not about the caller's string", () => {
      // The check folds case, so a true answer says nothing about the spelling
      // the caller holds. It must therefore stay a plain boolean: as a
      // `name is HostedEnvironmentName` predicate it typed `"Production"` as a
      // lowercase-only literal, and an exhaustive switch or keyed lookup built
      // on that narrowing misses at runtime — exactly as this assertion shows.
      const name = "Production";
      const routable: boolean = isHostedEnvironmentName(name);
      assertEquals(routable, true);
      assertEquals(
        (HOSTED_ENVIRONMENT_NAMES as readonly string[]).includes(name),
        false,
        "the caller's spelling is not one of the hosted labels",
      );
    });
  });
});

describe("host classification security boundaries", () => {
  it("does not classify URL syntax or malformed labels as hosted domains", () => {
    for (
      const host of [
        "https://evil.example/path.veryfront.com",
        "evil.example?redirect=.veryfront.org",
        "user@app.veryfront.com",
        ".veryfront.com",
        "app..veryfront.org",
        "app.veryfront.com\n",
        "app.veryfront.org:443\n",
        "app.veryfront.com.evil.test",
        "app.notveryfront.org",
      ]
    ) {
      assertEquals(isHostedVeryfrontDomain(host), false, host);
    }
    for (const host of ["veryfront.com", "veryfront.org:443", "App.Preview.Veryfront.COM:443"]) {
      assertEquals(isHostedVeryfrontDomain(host), true, host);
    }
  });

  it("rejects trailing line terminators on every project and iframe classification path", () => {
    for (
      const host of [
        "app.preview.veryfront.com",
        "app.production.veryfront.org",
        "preview.veryfront.com",
        "app.preview.localhost",
        "app.localhost:3000",
        "test.xip.io",
        "test.zip.io",
      ]
    ) {
      for (const ending of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
        const invalid = host + ending;
        const parsed = parseProjectDomain(invalid);
        assertEquals(parsed.isVeryfrontDomain, false, invalid);
        assertEquals(parsed.allowIframeEmbed, false, invalid);
        assertEquals(parsed.slug, null, invalid);
        assertEquals(isVeryfrontDomain(invalid), false, invalid);
        assertEquals(isLocalDevHost(invalid), false, invalid);
      }
    }
  });

  it("does not permit a line terminator inside an operator-root project prefix", () => {
    for (const ending of ["\n", "\r", "\u2028", "\u2029"]) {
      assertEquals(
        parseConfiguredProjectDomain(`app.preview${ending}.customer.example.test`, [
          "customer.example.test",
        ]),
        null,
      );
    }
  });
});
