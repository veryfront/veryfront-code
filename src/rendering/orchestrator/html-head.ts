import {
  type CollectedHead,
  resolveCommittedHeadRegistrations,
} from "#veryfront/react/head-collector.ts";
import type { MdxBundle } from "#veryfront/types";
import type { HTMLMetadata, MDXFrontmatter } from "#veryfront/transforms/mdx/types.ts";
import {
  BOOLEAN_HEAD_ATTRIBUTES,
  descriptorFromManagedHeadRecord,
  HEAD_PROVENANCE_ATTRIBUTE,
  HEAD_REACT_OWNER_ATTRIBUTE,
  HEAD_SERVER_COMMIT_ATTRIBUTE,
  HEAD_SHELL_PROVENANCE_ATTRIBUTE,
  headLinkSingletonKeyFromRecord,
  headMetaSingletonKeyFromRecord,
  headScriptKeysIntersect,
  isHeadFrameworkAttribute,
  type ManagedHeadAttribute,
  managedHeadContentHash,
  type ManagedHeadDescriptor,
  MAX_MANAGED_HEAD_ENTRIES,
  normalizeManagedHeadString,
  scriptIdentityKeysFromRecord,
  serializeManagedHeadPayload,
} from "#veryfront/html/managed-head-protocol.ts";
import {
  type DocumentHeadElement,
  readDocumentStructure,
} from "#veryfront/html/document-structure.ts";
import { DEFAULT_DOCUMENT_TITLE } from "#veryfront/html/metadata-extraction.ts";
import {
  buildStructuredManagedHeadDescriptors,
  generateSelectedHeadTags,
  type SelectedHeadTag,
} from "#veryfront/html/tag-generators.ts";
import {
  buildAttributes,
  escapeHTML,
  escapeInlineScriptContent,
  escapeInlineStyleContent,
} from "#veryfront/html/html-escape.ts";

interface FrontmatterContextLike {
  pageInfo: { entity: { frontmatter?: Record<string, unknown> } };
  pageBundle: Pick<MdxBundle, "frontmatter">;
  collectedMetadata?: Record<string, unknown>;
}

export interface MergedHeadShellState {
  readonly frontmatter: MDXFrontmatter;
  readonly emissionHead: CollectedHead | undefined;
  readonly marksViewport: boolean;
}

type HeadRecord = Readonly<Record<string, string | undefined>>;

export function resolveCommittedHeadFromHTML(
  html: string,
  requestHead: CollectedHead | undefined,
): CollectedHead | undefined {
  if (!requestHead) return undefined;

  const commitTokens: string[] = [];
  for (const match of html.matchAll(/<div\b[^>]*>/gi)) {
    const openingTag = match[0];
    if (
      !new RegExp(`\\s${HEAD_REACT_OWNER_ATTRIBUTE}=["']1["']`, "i").test(openingTag) ||
      !/\sdata-veryfront-head=["']1["']/i.test(openingTag)
    ) {
      continue;
    }
    const tokenMatch = openingTag.match(
      new RegExp(`\\s${HEAD_SERVER_COMMIT_ATTRIBUTE}=["']([a-f0-9]{48})["']`, "i"),
    );
    if (tokenMatch?.[1]) commitTokens.push(tokenMatch[1].toLowerCase());
  }
  return resolveCommittedHeadRegistrations(requestHead, commitTokens);
}

function canonicalHeadRecordSignature(
  record: HeadRecord,
  options: { readonly ignoreNonce?: boolean } = {},
): string {
  const normalized = new Map<string, string>();
  for (const [rawName, value] of Object.entries(record)) {
    if (value === undefined) continue;
    const name = rawName.toLowerCase();
    if (
      /^on/i.test(name) ||
      isHeadFrameworkAttribute(name) ||
      (options.ignoreNonce && name === "nonce")
    ) {
      continue;
    }

    const parsedValue = normalizeManagedHeadString(value);
    const normalizedValue = BOOLEAN_HEAD_ATTRIBUTES.has(name) ? "" : name === "name" ||
        name === "property" ||
        name === "rel" ||
        name === "charset"
      ? parsedValue.trim().toLowerCase()
      : parsedValue;
    normalized.set(name, normalizedValue);
  }
  return JSON.stringify(
    [...normalized.entries()].sort(([left], [right]) => left.localeCompare(right)),
  );
}

function canonicalHeadLinkSignature(link: HeadRecord): string {
  const hasCrossOrigin = Object.keys(link).some((name) => name.toLowerCase() === "crossorigin");
  if (
    link.rel?.trim().toLowerCase() === "preload" &&
    link.as?.trim().toLowerCase() === "font" &&
    !hasCrossOrigin
  ) {
    return canonicalHeadRecordSignature({
      ...link,
      crossorigin: "anonymous",
    });
  }
  return canonicalHeadRecordSignature(link);
}

function hasCharsetAttribute(meta: HeadRecord): boolean {
  return Object.keys(meta).some((name) => name.toLowerCase() === "charset");
}

function styleRecord(
  style: CollectedHead["styles"][number],
): HeadRecord {
  return typeof style === "string" ? { content: style } : style;
}

/**
 * Merge semantic singletons before either serializer runs. The shell keeps
 * permanent charset ownership; collected Head supplies exact title and
 * metadata descriptors for every other declared node. Filtering losing and
 * output-equivalent structured entries here guarantees one authoritative SSR
 * node for hydration.
 */
export function mergeCollectedHeadWithShell(
  frontmatter: MDXFrontmatter,
  layoutFrontmatter: MDXFrontmatter,
  head: CollectedHead | undefined,
): MergedHeadShellState {
  if (!head) {
    return { frontmatter, emissionHead: undefined, marksViewport: false };
  }

  const managedMetas = head.metas.filter((meta) => !hasCharsetAttribute(meta));
  const collectedMetaKeys = new Set(
    managedMetas
      .map(headMetaSingletonKeyFromRecord)
      .filter((key): key is string => key !== undefined),
  );
  if (head.description !== undefined) collectedMetaKeys.add("meta:description");
  const collectedMetaSignatures = new Set(
    managedMetas.map((meta) => canonicalHeadRecordSignature(meta)),
  );

  const collectedLinkRels = new Set(
    head.links
      .map(headLinkSingletonKeyFromRecord)
      .filter((key): key is string => key !== undefined),
  );
  const collectedLinkSignatures = new Set(
    head.links.map(canonicalHeadLinkSignature),
  );
  const collectedScriptKeys = head.scripts.flatMap((script) =>
    scriptIdentityKeysFromRecord(script)
  );
  const collectedAnonymousScriptSignatures = new Set(
    head.scripts
      .filter((script) => scriptIdentityKeysFromRecord(script).length === 0)
      .map((script) => canonicalHeadRecordSignature(script, { ignoreNonce: true })),
  );
  const collectedStyleSignatures = new Set(
    head.styles.map((style) =>
      canonicalHeadRecordSignature(styleRecord(style), {
        ignoreNonce: true,
      })
    ),
  );

  const viewport = managedMetas.find((meta) =>
    headMetaSingletonKeyFromRecord(meta) === "meta:viewport"
  );
  const description = head.description ??
    managedMetas.find((meta) => headMetaSingletonKeyFromRecord(meta) === "meta:description")
      ?.content;
  const ownsDefaultThemeColor = collectedMetaKeys.has("meta:theme-color:");

  const effectiveMeta = frontmatter.meta ?? layoutFrontmatter.meta;
  const existingMeta = managedMetas.length > 0 && Array.isArray(effectiveMeta)
    ? effectiveMeta.filter((meta) => {
      const singletonKey = headMetaSingletonKeyFromRecord(meta);
      return (
        !singletonKey || !collectedMetaKeys.has(singletonKey)
      ) && !collectedMetaSignatures.has(canonicalHeadRecordSignature(meta));
    })
    : undefined;
  const effectiveLinks = frontmatter.links ?? layoutFrontmatter.links;
  const existingLinks = head.links.length > 0 && Array.isArray(effectiveLinks)
    ? effectiveLinks.filter((link) => {
      const singletonKey = headLinkSingletonKeyFromRecord(link);
      return (
        !singletonKey || !collectedLinkRels.has(singletonKey)
      ) && !collectedLinkSignatures.has(canonicalHeadLinkSignature(link));
    })
    : undefined;
  const effectiveIcons = frontmatter.icons ?? layoutFrontmatter.icons;
  const existingIcons = head.links.length > 0 && Array.isArray(effectiveIcons)
    ? effectiveIcons.filter((icon) =>
      !collectedLinkSignatures.has(
        canonicalHeadLinkSignature({
          ...icon,
          rel: icon.rel || "icon",
        }),
      )
    )
    : undefined;
  const effectiveStyles = frontmatter.styles ?? layoutFrontmatter.styles;
  const existingStyles = (head.links.length > 0 || head.styles.length > 0) &&
      Array.isArray(effectiveStyles)
    ? effectiveStyles.filter((style) => {
      if (style.href) {
        const { content: _content, rel: _rel, ...attributes } = style;
        return !collectedLinkSignatures.has(
          canonicalHeadLinkSignature({
            rel: "stylesheet",
            ...attributes,
          }),
        );
      }
      return !collectedStyleSignatures.has(
        canonicalHeadRecordSignature(style, { ignoreNonce: true }),
      );
    })
    : undefined;
  const effectiveScripts = frontmatter.scripts ?? layoutFrontmatter.scripts;
  const existingScripts = head.scripts.length > 0 && Array.isArray(effectiveScripts)
    ? effectiveScripts.filter((script) => {
      const keys = scriptIdentityKeysFromRecord(script);
      if (headScriptKeysIntersect(keys, collectedScriptKeys)) return false;
      return keys.length > 0 ||
        !collectedAnonymousScriptSignatures.has(
          canonicalHeadRecordSignature(script, { ignoreNonce: true }),
        );
    })
    : undefined;

  const filteredSocial = (
    prefix: "og" | "twitter",
    value: MDXFrontmatter["og"] | MDXFrontmatter["twitter"],
  ): typeof value => {
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).filter(([key, content]) => {
        const semanticKey = `meta:${prefix}:${key.toLowerCase()}`;
        const record = prefix === "og"
          ? { property: `${prefix}:${key}`, content: String(content) }
          : { name: `${prefix}:${key}`, content: String(content) };
        return !collectedMetaKeys.has(semanticKey) &&
          !collectedMetaSignatures.has(
            canonicalHeadRecordSignature(record),
          );
      }),
    );
  };

  return {
    frontmatter: {
      ...frontmatter,
      ...(head.title !== undefined && { title: head.title }),
      ...(description !== undefined && { description }),
      ...(viewport && { viewport: viewport.content ?? "" }),
      ...(ownsDefaultThemeColor && { themeColor: undefined }),
      ...(existingMeta !== undefined && { meta: existingMeta }),
      ...(existingLinks !== undefined && { links: existingLinks }),
      ...(existingIcons !== undefined && { icons: existingIcons }),
      ...(existingStyles !== undefined && { styles: existingStyles }),
      ...(existingScripts !== undefined && { scripts: existingScripts }),
      ...((frontmatter.og ?? layoutFrontmatter.og) && {
        og: filteredSocial("og", frontmatter.og ?? layoutFrontmatter.og),
      }),
      ...((frontmatter.twitter ?? layoutFrontmatter.twitter) && {
        twitter: filteredSocial(
          "twitter",
          frontmatter.twitter ?? layoutFrontmatter.twitter,
        ),
      }),
    },
    emissionHead: {
      ...head,
      metas: managedMetas,
    },
    marksViewport: viewport !== undefined,
  };
}

function serializeHeadAttributes(
  descriptor: ManagedHeadDescriptor,
  extra: readonly ManagedHeadAttribute[] = [],
): string {
  return buildAttributes(Object.fromEntries([
    [HEAD_PROVENANCE_ATTRIBUTE, "true"],
    ...descriptor.attributes,
    ...extra,
  ]));
}

function buildHeadScriptTag(descriptor: ManagedHeadDescriptor): SelectedHeadTag {
  const { attributes, content } = descriptor;
  const hash: ManagedHeadAttribute[] =
    content === undefined || attributes.some(([name]) => name === "id")
      ? []
      : [["data-vf-hash", managedHeadContentHash(content)]];
  const text = content === undefined ? "" : escapeInlineScriptContent(content);
  return {
    descriptor,
    html: `<script ${serializeHeadAttributes(descriptor, hash)}>${text}</script>`,
  };
}

function buildHeadStyleTag(descriptor: ManagedHeadDescriptor): SelectedHeadTag {
  const text = escapeInlineStyleContent(descriptor.content ?? "");
  return { descriptor, html: `<style ${serializeHeadAttributes(descriptor)}>${text}</style>` };
}

function collectHeadMetas({ description, metas }: CollectedHead): CollectedHead["metas"] {
  const addsDescription = description !== undefined &&
    !metas.some((meta) => headMetaSingletonKeyFromRecord(meta) === "meta:description");
  const all = addsDescription ? [{ name: "description", content: description }, ...metas] : metas;
  return all.filter((meta) => !hasCharsetAttribute(meta));
}

function buildHeadElementTags(
  head?: CollectedHead,
  nonce?: string,
): { scripts: SelectedHeadTag[]; other: SelectedHeadTag[] } {
  if (!head) return { scripts: [], other: [] };

  const textOptions = { contentProperty: "content", ambientNonce: nonce };
  const isDescriptor = (descriptor: ManagedHeadDescriptor | null) => descriptor !== null;
  const buildVoidTags = (tagName: "meta" | "link", records: readonly HeadRecord[]) =>
    records.map((record) => descriptorFromManagedHeadRecord(tagName, record))
      .filter(isDescriptor)
      .map((descriptor) => ({
        descriptor,
        html: `<${tagName} ${serializeHeadAttributes(descriptor)}>`,
      }));

  return {
    scripts: (head.scripts ?? [])
      .map((script) => descriptorFromManagedHeadRecord("script", script, textOptions))
      .filter(isDescriptor)
      .map(buildHeadScriptTag),
    other: [
      ...buildVoidTags("meta", collectHeadMetas(head)),
      ...buildVoidTags("link", head.links),
      ...head.styles
        .map((style) => typeof style === "string" ? { content: style } : style)
        .map((style) => descriptorFromManagedHeadRecord("style", style, textOptions))
        .filter(isDescriptor)
        .map(buildHeadStyleTag),
    ],
  };
}

export function buildHeadElements(
  head?: CollectedHead,
  nonce?: string,
): { scripts: string; other: string } {
  const { scripts, other } = buildHeadElementTags(head, nonce);
  const join = (tags: SelectedHeadTag[]) => tags.map(({ html }) => html).join("\n  ");
  return { scripts: join(scripts), other: join(other) };
}

/**
 * Build the nonce-free transport representation of the committed React head.
 * The browser binds its active nonce when adopting these descriptors; a nonce
 * from one cached response must never become part of the portable payload.
 */
export function buildCollectedHeadDescriptors(
  head?: CollectedHead,
): ManagedHeadDescriptor[] {
  if (!head) return [];

  const descriptors: ManagedHeadDescriptor[] = [];
  const append = (descriptor: ManagedHeadDescriptor | null): void => {
    if (descriptor) descriptors.push(descriptor);
  };

  if (head.title !== undefined) {
    append(
      descriptorFromManagedHeadRecord(
        "title",
        { content: head.title },
        { contentProperty: "content" },
      ),
    );
  }

  const metas = (head.description !== undefined &&
      !head.metas.some((meta) => headMetaSingletonKeyFromRecord(meta) === "meta:description")
    ? [{ name: "description", content: head.description }, ...head.metas]
    : head.metas).filter((meta) => !hasCharsetAttribute(meta));
  for (const meta of metas) append(descriptorFromManagedHeadRecord("meta", meta));
  for (const link of head.links) append(descriptorFromManagedHeadRecord("link", link));
  for (const style of head.styles) {
    append(
      descriptorFromManagedHeadRecord(
        "style",
        typeof style === "string" ? { content: style } : style,
        { contentProperty: "content" },
      ),
    );
  }
  for (const script of head.scripts) {
    append(
      descriptorFromManagedHeadRecord(
        "script",
        script,
        { contentProperty: "content" },
      ),
    );
  }

  return descriptors;
}

/**
 * Describe the whole head of a page for navigation in the browser. The page's
 * metadata and `<Head>` entries replace the `authored` tags of its layout.
 */
export function buildManagedHeadPayload(
  metadata: HTMLMetadata,
  title: string,
  head: CollectedHead | undefined,
  authored: readonly ManagedHeadDescriptor[] = [],
): string {
  const own = [
    ...buildStructuredManagedHeadDescriptors(metadata, title),
    ...buildCollectedHeadDescriptors(head),
  ];
  // The layout's tags must not take the page over the limit.
  const room = Math.max(0, MAX_MANAGED_HEAD_ENTRIES - own.length);
  return serializeManagedHeadPayload([...authored.slice(0, room), ...own]);
}

function hasPlaceholder(template: string, name: string): boolean {
  return new RegExp(`{{\\s*${name}\\s*}}`, "i").test(template);
}

/** Leave out the metadata that the document already shows through a placeholder. */
function withoutPlacedMetadata(metadata: HTMLMetadata, template: string): HTMLMetadata {
  return {
    ...metadata,
    ...(hasPlaceholder(template, "meta") &&
      { description: "", viewport: undefined, themeColor: undefined, meta: [] }),
    ...(hasPlaceholder(template, "links") && { links: [], icons: [] }),
    ...(hasPlaceholder(template, "styles") && { styles: [] }),
    ...(hasPlaceholder(template, "scripts") && { scripts: [] }),
  };
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  quot: '"',
};

/** Decode numeric character references and the names that escape markup. */
export function decodeAttribute(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([\da-f]+)|(amp|apos|gt|lt|quot));/gi,
    (reference, decimal?: string, hex?: string, name?: string) => {
      if (name !== undefined) return NAMED_ENTITIES[name] ?? reference;
      const code = decimal === undefined ? parseInt(hex!, 16) : parseInt(decimal, 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : reference;
    },
  );
}

function headElementRecord({ attributes }: DocumentHeadElement): Record<string, string> {
  return Object.fromEntries(
    Object.entries(attributes).map(([name, value]) => [name, decodeAttribute(value)]),
  );
}

/** Describe the author's metadata and links that a page can replace. */
export function describeAuthoredHead(
  elements: readonly DocumentHeadElement[],
): ManagedHeadDescriptor[] {
  return elements
    .filter(({ tagName }) => tagName === "meta" || tagName === "link")
    .map((element) => descriptorFromManagedHeadRecord(element.tagName, headElementRecord(element)))
    .filter((descriptor) => descriptor !== null)
    .filter((descriptor) => descriptor.singletonKey !== undefined);
}

/** Keys of an element that another element with the same key replaces. */
export function headElementKeys(element: DocumentHeadElement): readonly string[] {
  const { tagName } = element;
  if (tagName === "title") return ["title"];
  const record = headElementRecord(element);
  if (tagName === "script") return scriptIdentityKeysFromRecord(record);
  let key: string | undefined;
  if (tagName === "meta") key = headMetaSingletonKeyFromRecord(record);
  if (tagName === "link") key = headLinkSingletonKeyFromRecord(record);
  return key === undefined ? [] : [key];
}

function descriptorKeys(descriptor: ManagedHeadDescriptor): readonly string[] {
  return descriptor.singletonKey === undefined ? descriptor.scriptKeys : [descriptor.singletonKey];
}

/**
 * Add the page's metadata and `<Head>` entries to a head that the author wrote.
 * They have the same precedence as in the framework's own document: `<Head>`,
 * then metadata, then the author's tags. A default only fills a gap. A tag that
 * replaces an author's tag takes its position, so that scripts keep their order.
 */
export function applyHeadToDocument(
  html: string,
  options: {
    /** The document before its placeholders were replaced. */
    readonly template: string;
    readonly metadata: HTMLMetadata;
    readonly head: CollectedHead | undefined;
    readonly nonce?: string;
    /**
     * Let a `<Head>` that first appears in the browser take over the author's
     * tags. Only for documents that React does not hydrate as a whole.
     */
    readonly adoptAuthoredTags: boolean;
    /** The framework's own head comes first, and the author's tags follow it. */
    readonly followsFrameworkHead?: boolean;
  },
): string {
  const { headEnd, headElements } = readDocumentStructure(html);
  if (headEnd === undefined) return html;

  const { head, nonce } = options;
  const metadata = withoutPlacedMetadata(options.metadata, options.template);
  const title = metadata.title ?? DEFAULT_DOCUMENT_TITLE;
  const authored = headElements.map((element) => ({ element, keys: headElementKeys(element) }));
  const authoredKeys = new Set(authored.flatMap(({ keys }) => keys));
  const headKeys = new Set(buildCollectedHeadDescriptors(head).flatMap(descriptorKeys));
  const setsViewport = options.followsFrameworkHead === true &&
    (metadata.meta ?? []).some((entry) =>
      headMetaSingletonKeyFromRecord(entry as Record<string, string>) === "meta:viewport"
    );
  // The author's tag stays when it already shows the value, or when there is only a default.
  const keepsAuthored = (key: string) => {
    if (!authoredKeys.has(key)) return false;
    if (key === "title") {
      return title === DEFAULT_DOCUMENT_TITLE || hasPlaceholder(options.template, "title");
    }
    if (key === "meta:description") return hasPlaceholder(options.template, "description");
    return key === "meta:viewport" && typeof metadata.viewport !== "string" && !setsViewport;
  };

  const metadataTags = generateSelectedHeadTags(metadata, title, (descriptor) => {
    const keys = descriptorKeys(descriptor);
    return !keys.some((key) => headKeys.has(key) || keepsAuthored(key));
  }, options.followsFrameworkHead ? nonce : undefined);
  const { scripts, other } = buildHeadElementTags(head, nonce);
  const isReplaced = (key: string | undefined, index: number) =>
    options.followsFrameworkHead === true && key !== undefined &&
    metadataTags.slice(index + 1).some(({ descriptor }) => descriptor.singletonKey === key);
  let tags = [
    // The author's entry follows the framework's default with the same key.
    ...metadataTags.filter(({ descriptor }, index) => !isReplaced(descriptor.singletonKey, index)),
    ...scripts,
    ...other,
  ].map(({ descriptor, html }) => ({
    keys: descriptorKeys(descriptor),
    html,
    // A module runs after the document is read, and needs the import map before it.
    isModule: descriptor.attributes.some(([name, value]) =>
      name === "type" && value.toLowerCase() === "module"
    ),
  }));
  if (head?.title !== undefined) {
    const headTitle = escapeHTML(head.title);
    tags.unshift({
      keys: ["title"],
      html: `<title ${HEAD_PROVENANCE_ATTRIBUTE}="true">${headTitle}</title>`,
      isModule: false,
    });
  }
  const replacedKeys = new Set(tags.flatMap(({ keys }) => keys));

  const addsImportMap = head?.scripts.some(({ type }) => type?.toLowerCase() === "importmap");
  const lastImportMapEnd = headElements.reduce(
    (last, { tagName, attributes, end }) =>
      tagName === "script" && attributes.type?.toLowerCase() === "importmap" ? end : last,
    0,
  );

  let result = "";
  let index = 0;
  for (const { element, keys } of authored) {
    const { tagName, start, end } = element;
    if (keys.some((key) => replacedKeys.has(key))) {
      const takesPosition = (tag: typeof tags[number]) =>
        (!tag.isModule ||
          (options.followsFrameworkHead && !addsImportMap && lastImportMapEnd <= start)) &&
        tag.keys.some((key) => keys.includes(key));
      result += html.slice(index, start) +
        tags.filter(takesPosition).map((tag) => tag.html).join("\n");
      tags = tags.filter((tag) => !takesPosition(tag));
      index = end;
    } else if (options.adoptAuthoredTags && tagName !== "script" && keys.length > 0) {
      const nameEnd = start + 1 + tagName.length;
      result += `${html.slice(index, nameEnd)} ${HEAD_SHELL_PROVENANCE_ATTRIBUTE}="true"`;
      index = nameEnd;
    }
  }
  return result + html.slice(index, headEnd) +
    tags.map((tag) => `${tag.html}\n`).join("") + html.slice(headEnd);
}

export function mergeFrontmatter(context: FrontmatterContextLike): MDXFrontmatter {
  return {
    ...context.pageInfo.entity.frontmatter,
    ...context.pageBundle.frontmatter,
    ...(context.collectedMetadata ?? {}),
  } as MDXFrontmatter;
}
