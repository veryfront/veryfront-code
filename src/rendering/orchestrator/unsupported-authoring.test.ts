import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { rendererLogger } from "#veryfront/utils";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { runWithRequestContextAsync } from "#veryfront/utils/logger/request-context.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import {
  __resetUnsupportedAuthoringForTests,
  type AuthoredFile,
  warnAboutUnsupportedAuthoring,
} from "./unsupported-authoring.ts";

describe("page and layout code that has no effect", () => {
  let messages: string[];

  beforeEach(() => {
    messages = [];
    __resetUnsupportedAuthoringForTests();
  });

  const check = (file: Partial<AuthoredFile>, projectId = "one", releaseId?: string) =>
    warnAboutUnsupportedAuthoring({
      projectId,
      releaseId,
      projectDir: "/project",
      fs: createMockAdapter().fs,
      files: [{ path: "/project/app/layout.tsx", ...file }],
    }, (message) => messages.push(message));

  it("warns about a metadata export once per file, project and release", async () => {
    const source = `export const metadata = { title: "A" };`;
    await check({ source });
    await check({ source, staysOnServer: true });
    assertEquals(messages.length, 1);
    assertStringIncludes(messages[0]!, `"metadata" export in app/layout.tsx`);

    await check({ source }, "two");
    assertEquals(messages.length, 2);

    await check({ source }, "two", "release");
    await check({ source }, "two", "release");
    assertEquals(messages.length, 3);
  });

  it("logs the warning under the project whose page is rendering", async () => {
    const lines: LogEntry[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => lines.push(entry));
    const secret = "text from the file";
    const warnFor = (projectId: string) =>
      runWithRequestContextAsync({
        logger: rendererLogger.child({ project_id: projectId }),
        requestId: projectId,
        projectId,
      }, () =>
        warnAboutUnsupportedAuthoring({
          projectId,
          projectDir: "/project",
          fs: createMockAdapter().fs,
          files: [{
            path: "/project/app/layout.tsx",
            source: `export const metadata = { title: "${secret}" };`,
          }],
        }));
    try {
      await Promise.all([warnFor("one"), warnFor("two")]);
    } finally {
      unsubscribe();
    }
    const warnings = lines.filter(({ message }) => message.includes("does not set head tags"));
    assertEquals(warnings.map((entry) => entry.project_id).sort(), ["one", "two"]);
    assertEquals(JSON.stringify(warnings).includes(secret), false);
    assertEquals(JSON.stringify(warnings).includes("/project/"), false);
  });

  it("warns about a generateMetadata export", async () => {
    await check({ source: `export async function generateMetadata() { return {}; }` });
    assertStringIncludes(messages[0]!, `"generateMetadata" export`);
  });

  it("warns about a provider in a layout that stays on the server", async () => {
    const source = `export default ({ children }) => <Theme.Provider>{children}</Theme.Provider>;`;
    await check({ source, staysOnServer: true });
    await check({ source, staysOnServer: true });
    assertEquals(messages.length, 1);
    assertStringIncludes(messages[0]!, "Provider in app/layout.tsx");
  });

  it("warns about a provider around props.children", async () => {
    const source = `export default (props) => <AppProvider><b>{props.children}</b></AppProvider>;`;
    await check({ source, staysOnServer: true });
    assertStringIncludes(messages[0]!, "AppProvider in app/layout.tsx");
  });

  it("stays quiet when the code has an effect or only mentions it", async () => {
    const provider = `export default ({ children }) => <AppProvider>{children}</AppProvider>;`;
    const files = [
      { path: "/project/app/a.tsx", source: provider },
      { path: "/project/app/b.tsx", source: `"use client";\n${provider}`, staysOnServer: true },
      { path: "/project/app/c.tsx", source: `const metadata = {}; // export const metadata` },
      { path: "/project/app/d.tsx", source: `export type metadata = string;` },
      { path: "/project/app/e.tsx", source: `// <AppProvider>\nexport {};`, staysOnServer: true },
      {
        path: "/project/app/g.tsx",
        source:
          `export default ({ children }) => <><AppProvider value="children"><Menu /> children {"children"} {menu.children}</AppProvider>{children}</>;`,
        staysOnServer: true,
      },
      { path: "/project/app/f.mdx", source: `export const metadata = {};` },
    ];
    for (const file of files) await check(file);
    assertEquals(messages, []);
  });

  it("doesn't repeat the work for a file that it can't check", async () => {
    let reads = 0;
    const fs = createMockAdapter().fs;
    fs.readFile = () => {
      reads++;
      return Promise.reject(new Error("unreadable"));
    };
    const files = [{ path: "/project/app/layout.tsx" }];
    for (let render = 0; render < 3; render++) {
      await warnAboutUnsupportedAuthoring({ projectId: "p", projectDir: "/project", fs, files });
    }
    assertEquals(reads, 1);
    const source = `export const metadata = {};`;
    await check({ path: "/project/app/a.tsx", source: `${source}{` });
    await check({ path: "/project/app/b.tsx", source: source + " ".repeat(20_000) });
    assertEquals(messages, []);
  });
});
