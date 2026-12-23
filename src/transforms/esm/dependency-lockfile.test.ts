import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import {
  DEPENDENCY_LOCKFILE_NAME,
  getDependencyLockfilePath,
  overlayDependencyLockfilePins,
  parseDependencyLockfilePins,
  readDependencyLockfilePins,
} from "./dependency-lockfile.ts";

function lockfile(pins: Record<string, string>): string {
  return JSON.stringify({ version: 1, pins });
}

describe("dependency lockfile", () => {
  describe("getDependencyLockfilePath", () => {
    it("sits next to package.json in the project directory", () => {
      assertEquals(
        getDependencyLockfilePath("/srv/project"),
        `/srv/project/${DEPENDENCY_LOCKFILE_NAME}`,
      );
    });

    it("is not the package.json the developer owns", () => {
      assertEquals(
        getDependencyLockfilePath("/srv/project") === "/srv/project/package.json",
        false,
      );
    });
  });

  describe("parseDependencyLockfilePins", () => {
    it("reads exact pins from a version 1 lockfile", () => {
      assertEquals(
        { ...parseDependencyLockfilePins(lockfile({ clsx: "2.1.1", "@scope/pkg": "0.3.0" })) },
        { clsx: "2.1.1", "@scope/pkg": "0.3.0" },
      );
    });

    it("treats an absent pins map as no pins", () => {
      assertEquals({ ...parseDependencyLockfilePins(JSON.stringify({ version: 1 })) }, {});
    });

    it("rejects a non-object root", () => {
      assertThrows(() => parseDependencyLockfilePins("[]"));
      assertThrows(() => parseDependencyLockfilePins("null"));
      assertThrows(() => parseDependencyLockfilePins('"clsx"'));
    });

    it("rejects an unsupported version", () => {
      assertThrows(() => parseDependencyLockfilePins(JSON.stringify({ version: 2, pins: {} })));
      assertThrows(() => parseDependencyLockfilePins(JSON.stringify({ pins: {} })));
    });

    it("rejects a pins map that is not an object of strings", () => {
      assertThrows(() => parseDependencyLockfilePins(JSON.stringify({ version: 1, pins: [] })));
      assertThrows(() =>
        parseDependencyLockfilePins(JSON.stringify({ version: 1, pins: { clsx: 2 } }))
      );
    });

    it("rejects a range, which would silently unpin the package it names", () => {
      assertThrows(() => parseDependencyLockfilePins(lockfile({ clsx: "^2.1.0" })));
      assertThrows(() => parseDependencyLockfilePins(lockfile({ clsx: "latest" })));
    });

    it("does not let a __proto__ pin reach the prototype chain", () => {
      const pins = parseDependencyLockfilePins(
        '{"version":1,"pins":{"__proto__":"1.0.0","clsx":"2.1.1"}}',
      );
      assertEquals(Object.getPrototypeOf(pins), null);
      assertEquals(pins.clsx, "2.1.1");
      assertEquals(({} as Record<string, unknown>).polluted, undefined);
    });
  });

  describe("overlayDependencyLockfilePins", () => {
    it("replaces a range declaration with the resolved pin", () => {
      assertEquals(
        { ...overlayDependencyLockfilePins({ clsx: "^2.1.0" }, { clsx: "2.1.1" }) },
        { clsx: "2.1.1" },
      );
    });

    it("keeps an exact declaration the user wrote", () => {
      assertEquals(
        { ...overlayDependencyLockfilePins({ clsx: "2.0.0" }, { clsx: "2.1.1" }) },
        { clsx: "2.0.0" },
      );
    });

    it("adds a pin for a package the manifest does not declare", () => {
      assertEquals(
        { ...overlayDependencyLockfilePins({ react: "^19.0.0" }, { clsx: "2.1.1" }) },
        { react: "^19.0.0", clsx: "2.1.1" },
      );
    });

    it("leaves declarations untouched when there is no lockfile", () => {
      assertEquals(
        { ...overlayDependencyLockfilePins({ clsx: "^2.1.0" }, undefined) },
        { clsx: "^2.1.0" },
      );
    });

    it("returns a prototype-free map", () => {
      assertEquals(
        Object.getPrototypeOf(overlayDependencyLockfilePins({}, { clsx: "2.1.1" })),
        null,
      );
    });
  });

  describe("readDependencyLockfilePins", () => {
    it("returns the pins of a well-formed lockfile", async () => {
      assertEquals(
        {
          ...await readDependencyLockfilePins({
            path: "/srv/project/veryfront.dependencies.lock",
            readFile: () => Promise.resolve(lockfile({ clsx: "2.1.1" })),
          }),
        },
        { clsx: "2.1.1" },
      );
    });

    it("reports no pins when the project has no lockfile", async () => {
      for (
        const error of [
          Object.assign(new Error("no such file or directory"), { code: "ENOENT" }),
          Object.assign(new Error("whatever"), { name: "NotFound" }),
        ]
      ) {
        assertEquals(
          await readDependencyLockfilePins({
            path: "/srv/project/veryfront.dependencies.lock",
            readFile: () => Promise.reject(error),
          }),
          undefined,
        );
      }
    });

    it("falls back to the manifest rather than failing a render on a malformed lockfile", async () => {
      assertEquals(
        await readDependencyLockfilePins({
          path: "/srv/project/veryfront.dependencies.lock",
          readFile: () => Promise.resolve("{ not json"),
        }),
        undefined,
      );
      assertEquals(
        await readDependencyLockfilePins({
          path: "/srv/project/veryfront.dependencies.lock",
          readFile: () => Promise.resolve(lockfile({ clsx: "^2.1.0" })),
        }),
        undefined,
      );
    });

    it("falls back to the manifest when the lockfile cannot be read", async () => {
      assertEquals(
        await readDependencyLockfilePins({
          path: "/srv/project/veryfront.dependencies.lock",
          readFile: () => Promise.reject(new Error("permission denied")),
        }),
        undefined,
      );
    });
  });
});
