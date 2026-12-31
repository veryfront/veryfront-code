import { createMockAdapter as createRuntimeAdapter } from "#veryfront/platform/adapters/mock.ts";
import type { DirEntry, RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { type HTMLGenerationContext, HTMLGenerator, type HTMLGeneratorConfig } from "./html.ts";

type MockReadFile = (path: string) => Promise<string>;
type MockReadDir = (path: string) => AsyncIterable<DirEntry>;

type CreateGeneratorOptions = {
  mode?: HTMLGeneratorConfig["mode"];
  environment?: HTMLGeneratorConfig["environment"];
  isLocalProject?: boolean;
  readFile?: MockReadFile;
  readDir?: MockReadDir;
};

const defaultReadFile: MockReadFile = async () => "";
const defaultReadDir: MockReadDir = async function* () {};

export function createMockAdapter(
  readFile: MockReadFile = defaultReadFile,
  readDir: MockReadDir = defaultReadDir,
): RuntimeAdapter {
  const adapter = createRuntimeAdapter();
  return {
    ...adapter,
    fs: {
      makeTempDir: adapter.fs.makeTempDir,
      remove: adapter.fs.remove,
      watch: adapter.fs.watch,
      readFile,
      exists: async () => false,
      stat: async () => ({
        isFile: false,
        isDirectory: false,
        isSymlink: false,
        size: 0,
        mtime: null,
      }),
      readDir,
      mkdir: async () => {},
      writeFile: async () => {},
    },
  };
}

export function createHTMLGenerator({
  mode = "production",
  environment,
  isLocalProject,
  readFile = defaultReadFile,
  readDir = defaultReadDir,
}: CreateGeneratorOptions = {}): HTMLGenerator {
  return new HTMLGenerator({
    projectDir: "/project",
    adapter: createMockAdapter(readFile, readDir),
    config: {},
    mode,
    environment,
    isLocalProject,
  });
}

export function createHTMLContext(
  overrides: Partial<HTMLGenerationContext> = {},
): HTMLGenerationContext {
  return {
    html: "<!DOCTYPE html><html><head></head><body><main>Hello</main></body></html>",
    pageInfo: {
      entity: {
        id: "test-page",
        slug: "test-page",
        type: "page",
        content: "",
        path: "/project/app/page.tsx",
        frontmatter: {},
      },
    },
    pageBundle: { compiledCode: "" },
    layoutBundle: undefined,
    nestedLayouts: [],
    collectedMetadata: {},
    slug: "test-page",
    ssrHash: "hash123",
    ...overrides,
  };
}

export function createSingleChunkStream(html: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(html));
      controller.close();
    },
  });
}
