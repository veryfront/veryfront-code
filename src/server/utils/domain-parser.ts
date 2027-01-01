import { getHostEnvExcludingEnvFile } from "#veryfront/platform/compat/process.ts";
import {
  type EnvironmentAddress,
  isEnvironmentAddressLabel,
  parseEnvironmentAddressLabel,
} from "#veryfront/utils/environment-address.ts";

const stringRaw = String.raw;

export interface ParsedDomain {
  slug: string | null;
  branch: string | null;
  environment: "preview" | "development" | "staging" | "production" | null;
  isVeryfrontDomain: boolean;
  isDraft: boolean;
  /** Whether this domain allows iframe embedding (veryfront, localhost, xip.io, zip.io) */
  allowIframeEmbed: boolean;
  /**
   * Set only for a host whose label starts with `vfe---`, which names an
   * environment by ID and never a project slug, so `slug` is null. It holds the
   * IDs, or null when the host is not a valid environment address. The IDs come
   * from the host: check them against the API before serving the environment.
   */
  environmentAddress?: EnvironmentAddress | null;
}

type Environment = ParsedDomain["environment"];

// Local development domain. `localhost` is the only one: it is the hostname the CLI prints,
// it is reserved by RFC 6761 so it never leaves the machine, and *.localhost is a W3C Secure
// Context, enabling navigator.mediaDevices / getUserMedia in WKWebView (Tauri) and all browsers.
//
// Public wildcard-DNS roots that resolve to 127.0.0.1 were removed deliberately: they are real
// DNS names, so DNS rebind protection blocks them and the local stack becomes unreachable with
// no actionable error. `localhost` is a *single-label* root with no registrable domain, so every
// rule below matches it as a root in its own right rather than via an eTLD+1 style
// "last two labels" split.
const LOCAL_DEV_DOMAINS = "localhost";
// Production domains
const PROD_DOMAINS = ["veryfront.com", "veryfront.org"] as const;

const MAX_PLATFORM_ROOTS = 8;
const PUBLIC_LOOPBACK_WILDCARD_ROOTS = new Set(["sslip.io", "nip.io", "xip.io", "zip.io"]);

/**
 * Parse the platform roots set by an administrator on the server and proxy.
 * A project or request host cannot add roots. Public wildcard-DNS providers
 * are not roots themselves; an operator may configure a specific namespace
 * beneath one, such as `verified-0924.127.0.0.1.sslip.io`.
 */
export function parseConfiguredPlatformRoots(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim() === "") return [];
  const entries = raw.split(",");
  if (entries.length > MAX_PLATFORM_ROOTS) {
    throw new TypeError(`PLATFORM_DOMAIN_SUFFIXES allows at most ${MAX_PLATFORM_ROOTS} roots`);
  }
  const roots = new Set<string>();
  for (const entry of entries) {
    const root = entry.trim().toLowerCase();
    const labels = root.split(".");
    if (
      root.length > 253 || labels.length < 2 ||
      labels.some((label) =>
        label.length > 63 ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
      ) ||
      root === "localhost" || root.endsWith(".localhost") ||
      /^(?:\d{1,3}\.){3}\d{1,3}$/.test(root) ||
      PUBLIC_LOOPBACK_WILDCARD_ROOTS.has(root) || roots.has(root)
    ) {
      throw new TypeError("PLATFORM_DOMAIN_SUFFIXES contains an invalid or duplicate root");
    }
    roots.add(root);
  }
  return [...roots].sort((a, b) =>
    b.split(".").length - a.split(".").length ||
    b.length - a.length || a.localeCompare(b)
  );
}

// This host-private value is captured before project-scoped environment views
// can be installed. An invalid administrator setting refuses startup rather
// than treating its hosts as custom domains or broadening a public DNS root.
const CONFIGURED_PLATFORM_ROOTS = parseConfiguredPlatformRoots(
  getHostEnvExcludingEnvFile("PLATFORM_DOMAIN_SUFFIXES"),
);

// Domains that allow iframe embedding but aren't veryfront domains
const IFRAME_EMBED_DOMAINS = /^(localhost|.*\.xip\.io|.*\.zip\.io)$/i;

/**
 * Environment labels that `{slug}.{environment}.veryfront.com` actually routes.
 *
 * This is not a naming preference — it is what the hosted platform can serve.
 * Each label needs a wildcard TLS certificate (`*.{label}.veryfront.com`) and a
 * rule below that resolves the host to a project. A label with neither is not a
 * slow environment, it is an unreachable one: TLS fails outright, or the proxy
 * falls through to the custom-domain lookup and answers
 * `404 {"error":"No project configured for domain: ..."}`.
 *
 * `development` is deliberately absent. It is a valid `ParsedDomain.environment`
 * for the *local* root (`localhost`), where it means
 * "running on this machine". No hosted rule produces it, so a hosted
 * `{slug}.development.veryfront.com` resolves to no project.
 *
 * Keep in sync with the hosted rules in `parseProjectDomain`; the lock test in
 * `domain-parser.test.ts` fails if they drift apart.
 */
export const HOSTED_ENVIRONMENT_NAMES = ["preview", "staging", "production"] as const;

export type HostedEnvironmentName = typeof HOSTED_ENVIRONMENT_NAMES[number];

/**
 * Whether `{slug}.{name}.veryfront.com` is a host the platform can route.
 *
 * Deliberately not a `name is HostedEnvironmentName` predicate. Host labels are
 * case-insensitive, so the comparison folds case — and a predicate would then
 * narrow the *unfolded* `"Production"` to a type whose members are all
 * lowercase, letting a caller feed it to an exhaustive `switch` or a keyed
 * lookup that misses at runtime. A caller that needs a value of that type must
 * take the folded label this is built on rather than its own string.
 */
export function isHostedEnvironmentName(name: string): boolean {
  return toHostedEnvironmentName(name) !== null;
}

/**
 * The routable label `name` denotes, case-folded, or null when the platform
 * cannot route it. Returns the constant rather than the caller's string, so the
 * value always matches its `HostedEnvironmentName` type.
 */
function toHostedEnvironmentName(name: string): HostedEnvironmentName | null {
  const folded = name.toLowerCase();
  return HOSTED_ENVIRONMENT_NAMES.find((hosted) => hosted === folded) ?? null;
}

/** Alternation source for the hosted environment labels, e.g. `preview|staging|production`. */
const HOSTED_ENVIRONMENTS = HOSTED_ENVIRONMENT_NAMES.join("|");

function stripPort(host: string): string {
  return host.replace(/:\d+$/, "");
}

/**
 * Parse slug and optional branch from subdomain.
 * Branch pattern: {slug}--{branch} (double dash separator)
 */
function parseSlugAndBranch(subdomain: string): { slug: string; branch: string | null } {
  const separatorIndex = subdomain.indexOf("--");
  if (separatorIndex <= 0) return { slug: subdomain, branch: null };

  return {
    slug: subdomain.substring(0, separatorIndex),
    branch: subdomain.substring(separatorIndex + 2),
  };
}

/** Create a ParsedDomain result with common defaults */
function createParsedDomain(
  slug: string | null,
  branch: string | null,
  environment: Environment,
  isVeryfrontDomain: boolean,
  isDraft: boolean,
  allowIframeEmbed?: boolean,
): ParsedDomain {
  return {
    slug,
    branch,
    environment,
    isVeryfrontDomain,
    isDraft,
    allowIframeEmbed: allowIframeEmbed ?? isVeryfrontDomain,
  };
}

function matchDomain(domain: string, pattern: string): RegExpMatchArray | null {
  const match = new RegExp(pattern).exec(domain);
  return match?.[0] === domain ? match : null;
}

export function parseConfiguredProjectDomain(
  domain: string,
  roots: readonly string[],
): ParsedDomain | null {
  for (const root of roots) {
    const suffix = `.${root}`;
    if (!domain.toLowerCase().endsWith(suffix)) continue;
    const prefix = domain.slice(0, -suffix.length);
    const match = /^([a-z0-9-]+)\.(preview|staging|production)$/i.exec(prefix);
    if (match?.[0] !== prefix) continue;
    const environment = match[2]!.toLowerCase() as HostedEnvironmentName;
    if (environment === "preview") {
      const { slug, branch } = parseSlugAndBranch(match[1]!);
      return createParsedDomain(slug, branch, environment, true, true);
    }
    return createParsedDomain(match[1]!, null, environment, true, false);
  }
  return null;
}

function parseLocalProjectDomain(domain: string): ParsedDomain | null {
  // Local development preview: {slug}.preview.localhost
  const localPreviewMatch = matchDomain(
    domain,
    stringRaw`^([A-Za-z0-9-]+)\.preview\.(${LOCAL_DEV_DOMAINS})$`,
  );
  if (localPreviewMatch?.[1]) {
    const { slug, branch } = parseSlugAndBranch(localPreviewMatch[1]);
    return createParsedDomain(slug, branch, "preview", true, true);
  }

  // Local production testing: {custom-domain}.prod.localhost
  // Treated as custom domain for JIT production rendering
  const localProdMatch = matchDomain(
    domain,
    stringRaw`^([A-Za-z0-9.-]+)\.prod\.(${LOCAL_DEV_DOMAINS})$`,
  );
  if (localProdMatch?.[1]) {
    return createParsedDomain(null, null, "production", false, false);
  }

  // Local development explicit production: {slug}.production.localhost
  const localProductionMatch = matchDomain(
    domain,
    stringRaw`^([A-Za-z0-9-]+)\.production\.(${LOCAL_DEV_DOMAINS})$`,
  );
  if (localProductionMatch?.[1]) {
    return createParsedDomain(localProductionMatch[1], null, "production", true, false);
  }

  // Local development explicit staging: {slug}.staging.localhost
  const localStagingMatch = matchDomain(
    domain,
    stringRaw`^([A-Za-z0-9-]+)\.staging\.(${LOCAL_DEV_DOMAINS})$`,
  );
  if (localStagingMatch?.[1]) {
    return createParsedDomain(localStagingMatch[1], null, "staging", true, false);
  }

  // Local environment root domains (no slug): preview|staging|production.localhost
  const localEnvRootMatch = matchDomain(
    domain,
    stringRaw`^(${HOSTED_ENVIRONMENTS})\.(${LOCAL_DEV_DOMAINS})$`,
  );
  if (localEnvRootMatch?.[1]) {
    const env = localEnvRootMatch[1] as Environment;
    return createParsedDomain(null, null, env, true, env === "preview");
  }

  // Local development base: {slug}.localhost
  // Mirrors production behavior: serves released content (isDraft: false)
  // Use {slug}.preview.localhost for draft content
  const localBaseMatch = matchDomain(domain, stringRaw`^([A-Za-z0-9-]+)\.(${LOCAL_DEV_DOMAINS})$`);
  if (localBaseMatch?.[1]) {
    const { slug, branch } = parseSlugAndBranch(localBaseMatch[1]);
    return createParsedDomain(slug, branch, "production", true, false);
  }

  return null;
}

/**
 * Extract project slug and branch from domain/host header
 */
export function parseProjectDomain(host: string): ParsedDomain {
  const domain = stripPort(host);
  const parsed = parseDomain(domain);
  const [label = "", environment] = domain.split(".", 2);
  if (!isEnvironmentAddressLabel(label)) return parsed;
  const platformHost = domain.toLowerCase().replace(/[.:]+$/, "");
  // A host that matches no project form stays reserved, so it never becomes a custom domain.
  const isReserved = parsed.isVeryfrontDomain ||
    [...PROD_DOMAINS, ...CONFIGURED_PLATFORM_ROOTS].some((root) =>
      platformHost.endsWith(`.${root}`)
    );
  if (!isReserved) return parsed;
  return {
    ...parsed,
    slug: null,
    branch: null,
    environmentAddress: parsed.isVeryfrontDomain && environment?.toLowerCase() === "production"
      ? parseEnvironmentAddressLabel(label)
      : null,
  };
}

function parseDomain(domain: string): ParsedDomain {
  // Plain local dev domain without slug.
  // Bare `localhost` is checked here, ahead of IFRAME_EMBED_DOMAINS, so that it is a full
  // veryfront local-dev root: a project-less local host is how the project chooser is
  // reached, and it must not fall through to the custom-domain lookup path.
  if (domain === "localhost") {
    return createParsedDomain(null, null, "development", true, true);
  }

  const configured = parseConfiguredProjectDomain(domain, CONFIGURED_PLATFORM_ROOTS);
  if (configured) return configured;

  if (IFRAME_EMBED_DOMAINS.test(domain)) {
    return createParsedDomain(null, null, "development", false, true, true);
  }

  const local = parseLocalProjectDomain(domain);
  if (local) return local;

  // Match the literal hosted root at a label boundary before parsing its prefix.
  // Keep hosted root spelling case-sensitive here, as in the existing routing contract.
  const root = PROD_DOMAINS.find((root) => domain.endsWith(`.${root}`));
  const prefix = root ? domain.slice(0, -(root.length + 1)) : null;
  if (prefix !== null) {
    const projectMatch = matchDomain(
      prefix,
      stringRaw`^([A-Za-z0-9-]+)\.(${HOSTED_ENVIRONMENTS})$`,
    );
    if (projectMatch?.[1] && projectMatch[2]) {
      const environment = projectMatch[2] as HostedEnvironmentName;
      if (environment === "preview") {
        const { slug, branch } = parseSlugAndBranch(projectMatch[1]);
        return createParsedDomain(slug, branch, environment, true, true);
      }
      return createParsedDomain(projectMatch[1], null, environment, true, false);
    }
    const environment = HOSTED_ENVIRONMENT_NAMES.find((name) => prefix === name);
    if (environment) {
      return createParsedDomain(null, null, environment, true, environment === "preview");
    }
  }

  // Intentionally NOT supported: bare {slug}.veryfront.{com,org}. Projects must use the
  // explicit {slug}.production.veryfront.com form. Do not re-add — this has been tried
  // and reverted (PR #1055). It collides with infra subdomains (api/studio/docs/www)
  // and erases the environment from the URL, which the product decision requires.
  return createParsedDomain(null, null, null, false, false);
}

/**
 * Whether the host is a hosted veryfront domain (veryfront.com / veryfront.org)
 * rather than one of the local development domains.
 *
 * The two differ in what a project-less host means. Locally it means "no project
 * chosen yet" and the project chooser answers; hosted it means the domain names
 * no project at all and nothing can answer.
 */
export function isHostedVeryfrontDomain(host: string): boolean {
  const domain = stripPort(host).toLowerCase();
  if (!matchDomain(domain, stringRaw`^[a-z0-9-]+(?:\.[a-z0-9-]+)*$`)) return false;
  return PROD_DOMAINS.some((root) => domain === root || domain.endsWith(`.${root}`));
}

/**
 * Check if a domain is a valid veryfront domain (includes localhost for local dev)
 */
export function isVeryfrontDomain(host: string): boolean {
  const domain = stripPort(host);

  if (domain === "localhost") return true;

  if (parseConfiguredProjectDomain(domain, CONFIGURED_PLATFORM_ROOTS)) return true;

  return [LOCAL_DEV_DOMAINS, ...PROD_DOMAINS].some((root) => {
    if (!domain.endsWith(`.${root}`)) return false;
    const prefix = domain.slice(0, -(root.length + 1));
    return matchDomain(prefix, stringRaw`^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*$`) !== null;
  });
}

/**
 * Check if a host is a local development host where HMR connections should be allowed.
 * Recognises localhost, 127.0.0.1, 0.0.0.0, and *.localhost — but excludes explicit
 * production/staging subdomains ({slug}.production.localhost,
 * {slug}.staging.localhost) since those are used for testing non-dev behaviour locally.
 *
 * `*.localhost` is deliberately NOT a blanket allow. It is classified by the same
 * `parseProjectDomain` rules, so `{slug}.production.localhost` and unknown namespaces
 * such as `{slug}.foobar.localhost` stay excluded. `localhost` being a single-label root
 * must not widen HMR admission relative to the two-label roots it replaced.
 *
 * `host` may carry a port; it is stripped before matching, so `app.localhost:3000`
 * is classified as `app.localhost`.
 */
export function isLocalDevHost(host: string): boolean {
  const domain = stripPort(host).toLowerCase();

  // Standard loopback / bind-all addresses
  if (domain === "localhost" || domain === "127.0.0.1" || domain === "0.0.0.0") return true;

  // Must be under the local dev root — production domains (veryfront.com/org) are not dev
  // hosts. `localhost` is a single-label root, matched here as a whole suffix.
  if (!/\.localhost$/i.test(domain)) return false;

  const parsed = parseProjectDomain(host);

  // Must be a recognized veryfront domain (rejects unknown namespaces and prod simulations)
  if (!parsed.isVeryfrontDomain) return false;

  // Explicit staging is for testing staging behaviour — not a dev host
  if (parsed.environment === "staging") return false;

  // Explicit production (`production.{local}` or `{slug}.production.{local}`) is for
  // testing production behaviour. Slug-only domains ({slug}.{local}) also parse as
  // "production" but ARE dev hosts, so exclude only the explicit forms: the bare
  // production root, and any domain carrying a ".production." label.
  if (
    parsed.environment === "production" &&
    (/^production\./i.test(domain) || /\.production\./i.test(domain))
  ) {
    return false;
  }

  return true;
}

/**
 * Get the effective project slug from request host or config
 */
export function getEffectiveProjectSlug(
  host: string,
  configuredSlug: string,
): { slug: string; fromHost: boolean } {
  const { slug } = parseProjectDomain(host);
  if (slug) return { slug, fromHost: true };
  return { slug: configuredSlug, fromHost: false };
}
