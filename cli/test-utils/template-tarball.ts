/** Gzipped tarballs shaped like GitHub repository downloads, for template tests. */

export interface TarEntry {
  path: string;
  content?: string;
  type?: "0" | "1" | "2" | "5" | "g" | "x";
  linkName?: string;
  mode?: number;
}

/** One pax record; its length prefix counts UTF-8 bytes, itself included. */
export function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bodyBytes = encoder.encode(body).length;
  let length = bodyBytes + 1;
  while (String(length).length + bodyBytes !== length) length++;
  return `${length}${body}`;
}

const encoder = new TextEncoder();

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, "0") + "\0";
}

function tarHeader(
  path: string,
  size: number,
  type: string,
  linkName = "",
  mode = 0o644,
): Uint8Array {
  const header = new Uint8Array(512);
  const put = (text: string, offset: number) => header.set(encoder.encode(text), offset);
  put(path, 0);
  put(octal(mode, 8), 100);
  put(octal(0, 8), 108);
  put(octal(0, 8), 116);
  put(octal(size, 12), 124);
  put(octal(0, 12), 136);
  put("        ", 148);
  put(type, 156);
  put(linkName, 157);
  put("ustar\0", 257);
  put("00", 263);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  put(octal(checksum, 7) + " ", 148);
  return header;
}

/** Build a gzipped tarball, the way GitHub serves a repository. */
export async function buildTarball(entries: TarEntry[]): Promise<Uint8Array<ArrayBuffer>> {
  const blocks: Uint8Array[] = [];
  for (const entry of entries) {
    const body = encoder.encode(entry.content ?? "");
    blocks.push(tarHeader(entry.path, body.length, entry.type ?? "0", entry.linkName, entry.mode));
    if (body.length) {
      const padded = new Uint8Array(Math.ceil(body.length / 512) * 512);
      padded.set(body);
      blocks.push(padded);
    }
  }
  blocks.push(new Uint8Array(1024));
  const tar = new Uint8Array(await new Blob(blocks as BlobPart[]).arrayBuffer());
  const gz = new Blob([tar]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(gz).arrayBuffer());
}

export const TEMPLATE_ENTRIES: TarEntry[] = [
  {
    path: "pax_global_header",
    type: "g",
    content: "52 comment=0123456789abcdef0123456789abcdef01234567\n",
  },
  { path: "acme-triage-abc123/", type: "5" },
  { path: "acme-triage-abc123/package.json", content: '{"name":"acme-triage"}' },
  { path: "acme-triage-abc123/.gitignore", content: "coverage/\n" },
  { path: "acme-triage-abc123/.env.example", content: "VERYFRONT_API_TOKEN=\n" },
  {
    path: "acme-triage-abc123/agents/case-ingest.ts",
    content:
      'export default agent({ tools: { "salesforce__get_case": true, "slack__post": true } });',
  },
  { path: "acme-triage-abc123/CLAUDE.md", type: "2", linkName: "AGENTS.md" },
  { path: "acme-triage-abc123/docs", type: "1", linkName: "/etc" },
];
