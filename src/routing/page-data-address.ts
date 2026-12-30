/**
 * How the browser's router asks for page data at the page's own address.
 *
 * @module routing/page-data-address
 */

/** Reserved query parameter. The server removes it before the project sees the address. */
const PAGE_ADDRESS_PARAM = "__vf_page_data=1";

/** The browser sends it with such a request. Separate project servers get it, too. */
export const PAGE_DATA_REQUEST_HEADER = "X-VF-Page-Data";
/** The server sends it to ask for such a request, and marks one inside the server with it. */
export const PAGE_DATA_HEADER = "X-Veryfront-Page-Data";
export const PAGE_ADDRESS = "page-address";

/** What the browser's document can show, so that middleware isn't asked about data in vain. */
export const DOCUMENT_STATE_REQUEST_HEADER = "X-VF-Document-State";
/** The same inside the server. Project code never sees `X-Veryfront-*` headers. */
export const DOCUMENT_STATE_HEADER = "X-Veryfront-Document-State";

export const PAGE_CONTAINER = "root";
/** A page that runs in the browser only, with all of its layouts, has its own container. */
export const CLIENT_PAGE_CONTAINER = "veryfront-page-island";

export interface BuildVersionSnapshot {
  framework?: string;
  serverStart?: number;
  projectUpdated?: string;
  projectRevision?: string;
}

export interface DocumentState {
  /** Containers that React runs in. */
  containers?: string[];
  /** The build that the document's earlier page data came from. */
  build?: BuildVersionSnapshot;
}

export function readDocumentState(value: string | null): DocumentState {
  if (!value) return {};
  try {
    const { containers, build } = JSON.parse(value) ?? {};
    return {
      ...(Array.isArray(containers) ? { containers } : {}),
      ...(build && typeof build === "object" ? { build } : {}),
    };
  } catch {
    return {};
  }
}

/** What differs between two builds, so that a page of one can't be shown in the other. */
export function findBuildChange(
  known: BuildVersionSnapshot,
  current: BuildVersionSnapshot,
): keyof BuildVersionSnapshot | undefined {
  if (current.serverStart !== known.serverStart) return "serverStart";
  if (current.framework !== known.framework) return "framework";
  // Replicas can cache project metadata at different times for the same content.
  if (current.projectRevision || known.projectRevision) {
    return current.projectRevision === known.projectRevision ? undefined : "projectRevision";
  }
  if (!current.projectUpdated || !known.projectUpdated) return undefined;
  return current.projectUpdated === known.projectUpdated ? undefined : "projectUpdated";
}

/**
 * The page's address with the parameter. The page's own query stays as written. It starts
 * with the origin, because a path such as `//host/x` names another site on its own.
 */
export function buildPageAddressEndpoint(path: string, origin: string): string {
  const { pathname, search } = new URL(path, origin);
  return origin + pathname + (search ? search + "&" : "?") + PAGE_ADDRESS_PARAM;
}

function readQuery(url: string): string[] {
  return new URL(url).search.slice(1).split("&");
}

export function hasPageAddressParam(url: string): boolean {
  return url.includes(PAGE_ADDRESS_PARAM) && readQuery(url).includes(PAGE_ADDRESS_PARAM);
}

export function withoutPageAddressParam(url: string): string {
  const page = new URL(url);
  const query = readQuery(url).filter((part) => part !== PAGE_ADDRESS_PARAM).join("&");
  // The setter takes one "?" away, which may belong to the query itself.
  page.search = query && `?${query}`;
  return page.href;
}
