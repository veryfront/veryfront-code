import "#veryfront/schemas/_test-setup.ts";
import process from "node:process";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  hasWindowsLikePath,
  portableBasename,
  portableDirname,
  portableExtname,
  portableFormat,
  portableIsAbsolute,
  portableJoin,
  portableNormalize,
  portableParse,
  portableRelative,
  portableRelativeGeneral,
  portableResolve,
} from "./portable.ts";

describe("platform/compat/path/portable", () => {
  it("distinguishes UNC paths from redundant POSIX roots", () => {
    assertEquals(hasWindowsLikePath("//server/share/file.ts"), false);
    assertEquals(hasWindowsLikePath(String.raw`\\server\share\file.ts`), true);
    assertEquals(hasWindowsLikePath("///tmp/file.ts"), false);
    assertEquals(hasWindowsLikePath("////tmp/file.ts"), false);
    assertEquals(portableNormalize("///tmp/file.ts", true), "/tmp/file.ts");
  });

  it("normalizes POSIX joins without a native path module", () => {
    assertEquals(
      portableJoin(["/workspace", ".", "src", "..", "test"], false),
      "/workspace/test",
    );
    assertEquals(portableJoin([""], false), "/");
  });

  it("preserves canonical POSIX paths while normalizing traversal and separators", () => {
    for (
      const [input, expected] of [
        ["/workspace/.config/file.ts", "/workspace/.config/file.ts"],
        ["/workspace/café/日本語.ts", "/workspace/café/日本語.ts"],
        ["/workspace/.../file.ts", "/workspace/.../file.ts"],
        ["/workspace/./src/../file.ts", "/workspace/file.ts"],
        ["/workspace//file.ts", "/workspace/file.ts"],
        ["/workspace/src/..", "/workspace"],
        ["/workspace/../../file.ts", "/file.ts"],
        ["/workspace\\src\\..\\file.ts", "/workspace/file.ts"],
        ["/workspace/src/", "/workspace/src/"],
        ["/", "/"],
      ]
    ) {
      assertEquals(portableNormalize(input!, false), expected);
    }
  });

  it("preserves Windows drive and UNC roots", () => {
    assertEquals(
      portableNormalize("D:\\workspace\\src\\..\\test", true),
      "D:/workspace/test",
    );
    assertEquals(
      portableNormalize("\\\\server\\share\\project\\..\\src", true),
      "//server/share/src",
    );
    assertEquals(portableDirname("D:\\file.ts", true), "D:/");
  });

  it("extracts portable path components", () => {
    assertEquals(
      portableBasename("D:\\workspace\\file.test.ts", ".ts", true),
      "file.test",
    );
    assertEquals(
      portableExtname("D:\\workspace\\file.test.ts", true),
      ".ts",
    );
    assertEquals(portableExtname("/workspace/.gitignore", false), "");
    assertEquals(portableBasename("/workspace/file.ts", "file.ts", false), "file.ts");
    assertEquals(portableBasename("file.ts", "file.ts", false), "");
    assertEquals(portableBasename("file.ts/", "file.ts", false), "file.ts");
  });

  it("resolves and relativizes absolute paths", () => {
    assertEquals(
      portableResolve(["/workspace/src", "..", "test"], false),
      "/workspace/test",
    );
    assertEquals(
      portableResolve(["//server/share/project", ".."], true),
      "//server/share/",
    );
    assertEquals(
      portableRelative("C:/workspace", "D:/project", true),
      "D:/project",
    );
    assertEquals(
      portableRelative("/workspace/src", "/workspace/test", false),
      "../test",
    );
  });

  it("resolves fully qualified paths without consulting the working directory", () => {
    const runtime = typeof Deno === "undefined" ? process : Deno;
    const descriptor = Object.getOwnPropertyDescriptor(runtime, "cwd")!;
    let calls = 0;
    try {
      Object.defineProperty(runtime, "cwd", {
        ...descriptor,
        value: () => {
          calls++;
          return "/unrelated";
        },
      });
      assertEquals(portableResolve(["/workspace/src", "..", "test"], false), "/workspace/test");
      assertEquals(
        portableResolve(["ignored", "/workspace", "file.ts"], false),
        "/workspace/file.ts",
      );
      assertEquals(portableRelative("/workspace/src", "/workspace/test", false), "../test");
      assertEquals(portableResolve(["C:/workspace", "..", "test"], true), "C:/test");
      assertEquals(portableResolve(["C:/workspace", "/test"], true), "C:/test");
      assertEquals(portableResolve(["//server/share", "test"], true), "//server/share/test");
      assertEquals(calls, 0);
    } finally {
      Object.defineProperty(runtime, "cwd", descriptor);
    }
  });

  it("reads the current directory afresh when resolution depends on it", () => {
    const runtime = typeof Deno === "undefined" ? process : Deno;
    const descriptor = Object.getOwnPropertyDescriptor(runtime, "cwd")!;
    let current = "/first";
    try {
      Object.defineProperty(runtime, "cwd", { ...descriptor, value: () => current });
      assertEquals(portableResolve(["file.ts"], false), "/first/file.ts");
      current = "/second";
      assertEquals(portableResolve([], false), "/second");
      assertEquals(portableResolve(["file.ts"], false), "/second/file.ts");
      current = "C:/workspace";
      assertEquals(portableResolve(["C:child"], true), "C:/workspace/child");
      assertEquals(portableResolve(["/rooted"], true), "C:/rooted");
    } finally {
      Object.defineProperty(runtime, "cwd", descriptor);
    }
  });

  it("keeps path operations stable after post-import prototype poisoning", () => {
    const includes = Object.getOwnPropertyDescriptor(String.prototype, "includes")!;
    const replaceAll = Object.getOwnPropertyDescriptor(String.prototype, "replaceAll")!;
    const replace = Object.getOwnPropertyDescriptor(String.prototype, "replace")!;
    const startsWith = Object.getOwnPropertyDescriptor(String.prototype, "startsWith")!;
    const endsWith = Object.getOwnPropertyDescriptor(String.prototype, "endsWith")!;
    const split = Object.getOwnPropertyDescriptor(String.prototype, "split")!;
    const slice = Object.getOwnPropertyDescriptor(String.prototype, "slice")!;
    const lastIndexOf = Object.getOwnPropertyDescriptor(String.prototype, "lastIndexOf")!;
    const toLowerCase = Object.getOwnPropertyDescriptor(String.prototype, "toLowerCase")!;
    const push = Object.getOwnPropertyDescriptor(Array.prototype, "push")!;
    const pop = Object.getOwnPropertyDescriptor(Array.prototype, "pop")!;
    const join = Object.getOwnPropertyDescriptor(Array.prototype, "join")!;
    const arraySlice = Object.getOwnPropertyDescriptor(Array.prototype, "slice")!;
    const iterator = Object.getOwnPropertyDescriptor(Array.prototype, Symbol.iterator)!;
    const exec = Object.getOwnPropertyDescriptor(RegExp.prototype, "exec")!;
    const poisoned = () => {
      throw new Error("poisoned path intrinsic invoked");
    };
    let actual: unknown;

    try {
      Object.defineProperty(String.prototype, "includes", { ...includes, value: poisoned });
      Object.defineProperty(String.prototype, "replaceAll", { ...replaceAll, value: poisoned });
      Object.defineProperty(String.prototype, "replace", { ...replace, value: poisoned });
      Object.defineProperty(String.prototype, "startsWith", { ...startsWith, value: poisoned });
      Object.defineProperty(String.prototype, "endsWith", { ...endsWith, value: poisoned });
      Object.defineProperty(String.prototype, "split", { ...split, value: poisoned });
      Object.defineProperty(String.prototype, "slice", { ...slice, value: poisoned });
      Object.defineProperty(String.prototype, "lastIndexOf", { ...lastIndexOf, value: poisoned });
      Object.defineProperty(String.prototype, "toLowerCase", { ...toLowerCase, value: poisoned });
      Object.defineProperty(Array.prototype, "push", { ...push, value: poisoned });
      Object.defineProperty(Array.prototype, "pop", { ...pop, value: poisoned });
      Object.defineProperty(Array.prototype, "join", { ...join, value: poisoned });
      Object.defineProperty(Array.prototype, "slice", { ...arraySlice, value: poisoned });
      Object.defineProperty(Array.prototype, Symbol.iterator, { ...iterator, value: poisoned });
      Object.defineProperty(RegExp.prototype, "exec", { ...exec, value: poisoned });

      actual = {
        normalized: portableNormalize("D:\\workspace\\src\\..\\test", true),
        joined: portableJoin(["/workspace", "src", "..", "test"], false),
        relative: portableRelative("/workspace/src", "/workspace/test", false),
        resolved: portableResolve(["/workspace/src", "..", "test"], false),
        basename: portableBasename("D:\\workspace\\file.test.ts", ".ts", true),
        extname: portableExtname("/workspace/file.test.ts", false),
        dirname: portableDirname("D:\\file.ts", true),
        absolute: portableIsAbsolute("//server/share", true),
        parsed: portableParse("D:\\workspace\\src\\file.ts", true),
        formatted: portableFormat(portableParse("D:\\workspace\\src\\file.ts", true), true),
      };
    } finally {
      Object.defineProperty(String.prototype, "includes", includes);
      Object.defineProperty(String.prototype, "replaceAll", replaceAll);
      Object.defineProperty(String.prototype, "replace", replace);
      Object.defineProperty(String.prototype, "startsWith", startsWith);
      Object.defineProperty(String.prototype, "endsWith", endsWith);
      Object.defineProperty(String.prototype, "split", split);
      Object.defineProperty(String.prototype, "slice", slice);
      Object.defineProperty(String.prototype, "lastIndexOf", lastIndexOf);
      Object.defineProperty(String.prototype, "toLowerCase", toLowerCase);
      Object.defineProperty(Array.prototype, "push", push);
      Object.defineProperty(Array.prototype, "pop", pop);
      Object.defineProperty(Array.prototype, "join", join);
      Object.defineProperty(Array.prototype, "slice", arraySlice);
      Object.defineProperty(Array.prototype, Symbol.iterator, iterator);
      Object.defineProperty(RegExp.prototype, "exec", exec);
    }

    assertEquals(actual, {
      normalized: "D:/workspace/test",
      joined: "/workspace/test",
      relative: "../test",
      resolved: "/workspace/test",
      basename: "file.test",
      extname: ".ts",
      dirname: "D:/",
      absolute: true,
      parsed: { root: "D:/", dir: "D:/workspace/src", base: "file.ts", ext: ".ts", name: "file" },
      formatted: "D:/workspace/src/file.ts",
    }, "every portable path helper must survive poisoned intrinsics");
  });

  it("recognizes portable absolute paths", () => {
    assertEquals(portableIsAbsolute("/workspace", false), true);
    assertEquals(portableIsAbsolute("D:/workspace", true), true);
    assertEquals(portableIsAbsolute("//server/share", true), true);
    assertEquals(portableIsAbsolute("workspace", false), false);
  });

  it("parses and formats Windows paths", () => {
    const parsed = portableParse("D:\\workspace\\src\\file.ts", true);
    assertEquals(parsed, {
      root: "D:/",
      dir: "D:/workspace/src",
      base: "file.ts",
      ext: ".ts",
      name: "file",
    });
    assertEquals(portableFormat(parsed, true), "D:/workspace/src/file.ts");
    assertEquals(
      portableFormat(
        { root: "", dir: "src", base: "", ext: ".js", name: "index" },
        false,
      ),
      "src/index.js",
    );
    assertEquals(
      portableFormat(
        { root: "", dir: "src", base: "", ext: "js", name: "index" },
        false,
      ),
      "src/index.js",
    );
  });

  it("answers plain POSIX paths exactly like the general relative algorithm", () => {
    // Absolute paths over alphabets that include the shapes the fast case must
    // reject (`.`, `..`, empty segments, backslashes) and the ones it must
    // accept (dots inside names, case variants), plus trailing separators.
    const absolutePaths = (alphabet: readonly string[], maxDepth: number): string[] => {
      const paths: string[] = [];
      let frontier = [""];
      for (let depth = 0; depth < maxDepth; depth++) {
        const next = frontier.flatMap((prefix) =>
          alphabet.map((segment) => `${prefix}/${segment}`)
        );
        paths.push(...next, ...next.map((path) => `${path}/`));
        frontier = next;
      }
      return paths;
    };
    const paths = [
      "/",
      ...absolutePaths(["a", "b", "A", "a.b", "...", ".x", ".", "..", "", "c\\d"], 2),
      ...absolutePaths(["a", "b", ".", ".."], 3),
    ];
    paths.push("relative/a", "a", ".", "", "//a/b");

    const differences: string[] = [];
    for (const from of paths) {
      for (const to of paths) {
        const expected = portableRelativeGeneral(from, to, false);
        const actual = portableRelative(from, to, false);
        if (actual !== expected) differences.push(`${from} -> ${to}: ${actual} != ${expected}`);
      }
    }

    assertEquals(differences.slice(0, 10), []);
  });

  it("keeps Windows paths on the general algorithm", () => {
    assertEquals(portableRelative("C:/a/b", "c:/A/c", true), "../c");
    assertEquals(
      portableRelative("C:/a/b", "c:/A/c", true),
      portableRelativeGeneral("C:/a/b", "c:/A/c", true),
    );
  });
});
