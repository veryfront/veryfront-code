import "#veryfront/schemas/_test-setup.ts";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { API_CLIENT_ERROR } from "#veryfront/errors/error-registry.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import {
  DEPENDENCY_LOCKFILE_NAME,
  getDependencyLockfilePath,
  overlayDependencyLockfilePins,
  parseDependencyLockfilePins,
  readDependencyLockfilePins,
} from "./dependency-lockfile.ts";

const clsxPin = { declared: "^2.1.0", version: "2.1.1" };
function lockfile(pins: Record<string, unknown>): string {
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
        {
          ...parseDependencyLockfilePins(
            lockfile({ clsx: clsxPin, "@scope/pkg": { declared: null, version: "0.3.0" } }),
          ),
        },
        { clsx: clsxPin, "@scope/pkg": { declared: null, version: "0.3.0" } },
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

    it("rejects malformed pins and entries without a declaration", () => {
      for (
        const pin of ["1.0.0", null, [], { version: "1.0.0" }, { declared: 0, version: "1.0.0" }, {
          declared: null,
          version: 2,
        }]
      ) {
        assertThrows(() => parseDependencyLockfilePins(lockfile({ clsx: pin })));
      }
      assertThrows(() => parseDependencyLockfilePins(JSON.stringify({ version: 1, pins: [] })));
      assertThrows(() =>
        parseDependencyLockfilePins(JSON.stringify({ version: 1, pins: { clsx: 2 } }))
      );
    });

    it("rejects a range, which would silently unpin the package it names", () => {
      assertThrows(() =>
        parseDependencyLockfilePins(lockfile({ clsx: { ...clsxPin, version: "^2.1.0" } }))
      );
      assertThrows(() =>
        parseDependencyLockfilePins(lockfile({ clsx: { ...clsxPin, version: "latest" } }))
      );
    });

    it("does not let a __proto__ pin reach the prototype chain", () => {
      const pins = parseDependencyLockfilePins(
        lockfile({ ["__proto__"]: clsxPin, clsx: clsxPin }),
      );
      assertEquals(Object.getPrototypeOf(pins), null);
      assertEquals(pins.clsx, clsxPin);
      assertEquals(Object.getOwnPropertyDescriptor(pins, "__proto__")?.value, clsxPin);
      assertEquals(({} as Record<string, unknown>).polluted, undefined);
    });
  });

  describe("overlayDependencyLockfilePins", () => {
    it("replaces a range declaration with the resolved pin", () => {
      assertEquals(
        { ...overlayDependencyLockfilePins({ clsx: "^2.1.0" }, { clsx: clsxPin }) },
        { clsx: "2.1.1" },
      );
    });

    it("keeps an exact declaration the user wrote", () => {
      assertEquals(
        { ...overlayDependencyLockfilePins({ clsx: "2.0.0" }, { clsx: clsxPin }) },
        { clsx: "2.0.0" },
      );
    });

    it("adds a pin for a package the manifest does not declare", () => {
      assertEquals(
        {
          ...overlayDependencyLockfilePins({ react: "^19.0.0" }, {
            clsx: { ...clsxPin, declared: null },
          }),
        },
        { react: "^19.0.0", clsx: "2.1.1" },
      );
    });

    it("requires the same declaration even when the new range admits the old pin", () => {
      assertEquals({ ...overlayDependencyLockfilePins({ clsx: "^2.0.0" }, { clsx: clsxPin }) }, {
        clsx: "^2.0.0",
      });
      assertEquals({ ...overlayDependencyLockfilePins({}, { clsx: clsxPin }) }, {});
      assertEquals({
        ...overlayDependencyLockfilePins({ clsx: "^2.1.0" }, {
          clsx: { ...clsxPin, declared: null },
        }),
      }, { clsx: "^2.1.0" });
    });

    it("rejects a version outside a matching range", () => {
      assertEquals({
        ...overlayDependencyLockfilePins({ clsx: "^2.1.0" }, {
          clsx: { ...clsxPin, version: "3.0.0" },
        }),
      }, { clsx: "^2.1.0" });
    });

    it("leaves declarations untouched when there is no lockfile", () => {
      assertEquals(
        { ...overlayDependencyLockfilePins({ clsx: "^2.1.0" }, undefined) },
        { clsx: "^2.1.0" },
      );
    });

    it("returns a prototype-free map", () => {
      assertEquals(
        Object.getPrototypeOf(overlayDependencyLockfilePins({}, { clsx: clsxPin })),
        null,
      );
    });
  });

  describe("readDependencyLockfilePins", () => {
    it("never logs the path, parser input or adapter error", async () => {
      const records: LogEntry[] = [];
      const unsubscribe = __subscribeLogRecordEmitter((entry) => records.push(entry));
      try {
        await readDependencyLockfilePins({
          path: "private-fixture/file",
          readFile: () => Promise.resolve("private-fixture"),
        });
        await assertRejects(
          () =>
            readDependencyLockfilePins({
              path: "private-fixture/file",
              readFile: () => Promise.reject(new Error("private-fixture")),
            }),
          Error,
          "Failed to read dependency lockfile",
        );
      } finally {
        unsubscribe();
      }
      const warnings = records.filter((record) => record.message.includes("dependency lockfile"));
      assertEquals(warnings.length, 2);
      assertEquals(JSON.stringify(warnings).includes("private-fixture"), false);
    });

    it("returns the pins of a well-formed lockfile", async () => {
      assertEquals(
        {
          ...await readDependencyLockfilePins({
            path: "/srv/project/veryfront.dependencies.lock",
            readFile: () => Promise.resolve(lockfile({ clsx: clsxPin })),
          }),
        },
        { clsx: clsxPin },
      );
    });

    it("reports no pins when the project has no lockfile", async () => {
      for (
        const error of [
          Object.assign(new Error("no such file or directory"), { code: "ENOENT" }),
          Object.assign(new Error("whatever"), { name: "NotFound" }),
          API_CLIENT_ERROR.create({ status: 404 }),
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
          readFile: () => Promise.resolve(lockfile({ clsx: { ...clsxPin, version: "^2.1.0" } })),
        }),
        undefined,
      );
    });

    it("reports read failures without disclosing error details", async () => {
      await assertRejects(
        () =>
          readDependencyLockfilePins({
            path: "/srv/project/veryfront.dependencies.lock",
            readFile: () => Promise.reject(new Error("permission denied")),
          }),
        Error,
        "Failed to read dependency lockfile",
      );
    });
  });
});
