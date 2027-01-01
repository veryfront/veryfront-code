import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { rendererLogger } from "#veryfront/utils";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { runWithRequestContextAsync } from "#veryfront/utils/logger/request-context.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import {
  __resetUnsupportedAuthoringForTests,
  type AuthoredFile,
  type UnsupportedAuthoringInput,
  warnAboutUnsupportedAuthoring,
} from "./unsupported-authoring.ts";

describe("page and layout code that has no effect", () => {
  let messages: string[];

  beforeEach(() => {
    messages = [];
    __resetUnsupportedAuthoringForTests();
  });

  const check = (
    file: Partial<AuthoredFile>,
    projectId = "one",
    releaseId?: string,
    options: Partial<UnsupportedAuthoringInput> = {},
  ) =>
    warnAboutUnsupportedAuthoring({
      projectId,
      releaseId,
      projectDir: "/project",
      fs: createMockAdapter().fs,
      files: [{ path: "/project/app/layout.tsx", ...file }],
      ...options,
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

  it("warns about code added to a file that was already checked in Preview", async () => {
    const path = "/project/app/page.tsx";
    const page = `export default () => <p>Hello</p>;`;
    await check({ path, source: page });
    assertEquals(messages, []);
    await check({ path, source: `export const metadata = {};\n${page}` });
    await check({ path, source: `export const metadata = { title: "B" };\n${page}` });
    assertEquals(messages.length, 1);
    assertStringIncludes(messages[0]!, `"metadata" export in app/page.tsx`);

    const layout = `export default ({ children }) => <main>{children}</main>;`;
    await check({ source: layout, staysOnServer: true });
    const provider = layout.replaceAll("main", "AppProvider");
    await check({ source: provider, staysOnServer: true });
    await check({ source: `${provider} // edited`, staysOnServer: true });
    assertEquals(messages.length, 2);
    assertStringIncludes(messages[1]!, "AppProvider in app/layout.tsx");
  });

  it("reads a changed layout again in Preview, but only once for a release", async () => {
    let source = `export default ({ children }) => children;`;
    let reads = 0;
    const fs = createMockAdapter().fs;
    fs.readFile = () => {
      reads++;
      return Promise.resolve(source);
    };
    await check({}, "one", undefined, { fs });
    await check({}, "one", "release", { fs });
    source = `export const metadata = {};\n${source}`;
    await check({}, "one", undefined, { fs });
    assertEquals(messages.length, 1);
    const readsBefore = reads;
    await check({}, "one", undefined, { fs });
    await check({}, "one", "release", { fs });
    assertEquals(reads, readsBefore);
    assertEquals(messages.length, 1);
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
            path: "/project/app/plain.tsx",
            isPage: true,
            source: `export const metadata = { title: "${secret}" };
export default () => <button onClick={() => {}}>Go</button>;`,
          }],
        }));
    try {
      await Promise.all([warnFor("one"), warnFor("two")]);
    } finally {
      unsubscribe();
    }
    const warnings = lines.filter(({ message }) => message.includes("does not set head tags"));
    assertEquals(warnings.map((entry) => entry.project_id).sort(), ["one", "two"]);
    const interactive = lines.filter(({ message }) => message.startsWith("Interactivity in"));
    assertEquals(interactive.map((entry) => entry.project_id).sort(), ["one", "two"]);
    assertEquals(JSON.stringify(interactive).includes(secret), false);
    assertEquals(JSON.stringify(interactive).includes("/project/"), false);
    assertEquals(JSON.stringify(warnings).includes(secret), false);
    assertEquals(JSON.stringify(warnings).includes("/project/"), false);
  });

  it("warns once for a hosted app page with hooks and HTML events", async () => {
    const source = `import { useState } from "react";
export default function Plain() {
  const [n, set] = useState(0);
  return <button onClick={() => set(n + 1)}>{n}</button>;
}`;
    await check({ path: "/project/app/plain.tsx", source, isPage: true });
    await check({ path: "/project/app/plain.tsx", source, isPage: true });
    assertEquals(messages.length, 1);
    assertStringIncludes(messages[0]!, "app/plain.tsx");
    assertStringIncludes(messages[0]!, 'Add "use client" at the start of this page.');
    assertEquals(messages[0]!.includes("move the interactive part"), false);
  });

  it("checks Preview edits at the same path and warns once for each source version", async () => {
    const path = "/project/app/plain.tsx";
    await check({ path, source: `export default () => <p>Static</p>;`, isPage: true });
    const source = `export default () => <button onClick={handler}>Go</button>;`;
    await check({ path, source, isPage: true });
    await check({ path, source, isPage: true });
    assertEquals(messages.length, 1);
    await check({ path, source: `${source} // edited`, isPage: true });
    assertEquals(messages.length, 2);
  });

  it("detects React hook aliases and namespace calls, and HTML handlers", async () => {
    const sources = [
      `import { useEffect as effect } from "react"; export default () => { effect(() => {}); return <p />; };`,
      `import * as R from "react"; export default () => { R.useReducer(reducer, 0); return <p />; };`,
      `import React from "react"; export default () => { React.useLayoutEffect(() => {}); return <p />; };`,
      `export default () => <input onChange={handleChange} />;`,
    ];
    for (const [index, source] of sources.entries()) {
      await check({ path: `/project/app/${index}.tsx`, source, isPage: true });
    }
    assertEquals(messages.length, sources.length);
  });

  it("ignores client files, browser-rendered pages, components and non-code mentions", async () => {
    const interactive =
      `import { useState } from "react"; export default () => <button onClick={() => {}}>Go</button>;`;
    const files = [
      { path: "/project/app/client.tsx", source: `"use client"; ${interactive}` },
      { path: "/project/app/plain.client.tsx", source: interactive },
      { path: "/project/app/dev.tsx", source: interactive, isPage: false },
      { path: "/project/app/rsc.tsx", source: interactive, isPage: false },
      {
        path: "/project/app/component.tsx",
        source: `export default () => <ClientButton onClick={handler} />;`,
      },
      {
        path: "/project/app/member.tsx",
        source: `export default () => <ui.button onClick={handler} />;`,
      },
      {
        path: "/project/app/comment.tsx",
        source:
          `// useState(0); <button onClick={fn} />\nexport default () => <p>onClick useEffect</p>;`,
      },
      {
        path: "/project/app/import.tsx",
        source: `import { useState } from "react"; export default () => <p />;`,
      },
      {
        path: "/project/app/empty.tsx",
        source:
          `export default () => <button onClick={null} onBlur={undefined} onFocus={false} />;`,
      },
      { path: "/project/app/other.tsx", source: `import { useState } from "other"; useState();` },
    ];
    for (const file of files) await check({ isPage: true, ...file });
    assertEquals(messages, []);
  });

  it("checks only hosted app pages with server components off, including custom app directories", async () => {
    const source = `export default () => <button onClick={handler}>Go</button>;`;
    await check({ path: "/project/app/dev.tsx", source, isPage: true }, "one", undefined, {
      isLocalProject: true,
    });
    await check({ path: "/project/app/rsc.tsx", source, isPage: true }, "one", undefined, {
      serverComponents: true,
    });
    await check({ path: "/project/pages/plain.tsx", source, isPage: true });
    await check({ path: "/project/app/layout.tsx", source });
    assertEquals(messages, []);
    await check({ path: "/project/custom/plain.tsx", source, isPage: true }, "one", undefined, {
      appDir: "custom",
    });
    assertEquals(messages.length, 1);
  });

  it("warns that the code of an async app page reaches the browser with server components off", async () => {
    const sources = [
      `export default async function Page() { return <p>{await load()}</p>; }`,
      `export default async () => <p>{await load()}</p>;`,
      `async function Page() { return <p>{await load()}</p>; }\nexport default Page;`,
      `const Page = async () => <p>{await load()}</p>;\nexport { Page as default };`,
    ];
    for (const [index, source] of sources.entries()) {
      const path = `/project/app/${index}/page.tsx`;
      await check({ path, source, isPage: true }, "one", "release");
      await check({ path, source, isPage: true }, "one", "release");
      assertEquals(messages.length, index + 1);
      assertStringIncludes(messages[index]!, `The code of app/${index}/page.tsx`);
      assertStringIncludes(messages[index]!, "getServerData");
      assertStringIncludes(messages[index]!, "experimental.rsc");
    }
  });

  it("warns about an async app page in local development too", async () => {
    const source = `export default async function Page() { return <p>{await load()}</p>; }`;
    await check({ path: "/project/app/page.tsx", source, isPage: true }, "one", undefined, {
      isLocalProject: true,
    });
    assertEquals(messages.length, 1);
  });

  it("stays quiet about page code that stays on the server or isn't an async page", async () => {
    const source = `export default async function Page() { return <p>{await load()}</p>; }`;
    const path = "/project/app/page.tsx";
    await check({ path, source, isPage: true }, "rsc", undefined, { serverComponents: true });
    await check({ path, source }, "layout");
    await check({ path, source: `"use client";\n${source}`, isPage: true }, "client");
    await check({ path: "/project/pages/index.tsx", source, isPage: true }, "pages");
    await check({
      path,
      source:
        `// async\nexport async function getServerData() { return { props: {} }; }\nexport default function Page() { return <p>async</p>; }`,
      isPage: true,
    }, "data");
    assertEquals(messages, []);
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
