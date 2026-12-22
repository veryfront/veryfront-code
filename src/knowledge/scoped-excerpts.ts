import { posix } from "#veryfront/platform/compat/path/index.ts";
import { importFirstPartyExtensionModule } from "../extensions/first-party-import.ts";
import { stripFrontmatter } from "./content-passages.ts";

type MaskLinks = (body: string, allows: (href: string) => boolean) => string;

function allowsLink(
  root: string,
  source: string,
  href: string,
  allows: (path: string) => boolean,
): boolean {
  const value = href.trim();
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) return true;
  let path: string;
  try {
    path = decodeURIComponent(value.split(/[?#]/, 1)[0]!);
  } catch {
    return false;
  }
  if (!path) return allows(source);
  if (path.includes("\\") || path.includes("\0")) return false;
  const prefix = root === "." ? "" : root + "/";
  if (!path.startsWith("/")) {
    const target = posix.join(posix.dirname(source), path);
    return target.startsWith(prefix) && allows(target);
  }
  const absolute = posix.normalize(path).replace(/^\/+/, "");
  return allows(absolute.startsWith(prefix) ? absolute : prefix + absolute);
}

/** Only the search projection changes. An exact authorized read returns the source. */
export async function restrictExcerpts(entries: {
  path: string;
  contentRoot: string;
  content?: string;
  allowsLinkTarget?: (path: string) => boolean;
}[]): Promise<void> {
  let mask: MaskLinks | undefined;
  for (const entry of entries) {
    const allows = entry.allowsLinkTarget;
    if (!allows || !entry.content?.includes("[")) continue;
    const body = stripFrontmatter(entry.content);
    if (!body.includes("[")) continue;
    mask ??= (await importFirstPartyExtensionModule<{ maskMarkdownLinks: MaskLinks }>(
      "ext-content-mdx",
      "@veryfront/ext-content-mdx",
      { sourceEntry: "markdown-links", packageSubpath: "markdown-links" },
    )).maskMarkdownLinks;
    const prefix = entry.content.slice(0, entry.content.length - body.length);
    const root = posix.normalize(entry.contentRoot).replace(/\/$/, "");
    entry.content = prefix + mask(body, (href) => allowsLink(root, entry.path, href, allows));
  }
}
