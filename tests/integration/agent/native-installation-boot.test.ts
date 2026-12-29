import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "#veryfront/testing/bdd.ts";
import {
  assertNativePhysicalBootBinding,
  assertNativePhysicalMountIdentity,
  assertNativePhysicalMounts,
  parseNativePhysicalBootReceipt,
  readNativeBootProjection,
} from "#veryfront/internal-agents/native-installation-boot.ts";

const id = "10000000-0000-4000-8000-000000000001";
const name = "veryfront-server-5000000001";
const receipt = {
  installationId: id,
  processId: id,
  projectId: id,
  environmentId: id,
  serverId: id,
  clusterId: id,
  namespaceUid: id,
  pvcUid: id,
  statefulSetUid: id,
  podUid: id,
  namespace: name,
  statefulSet: name,
  pod: `${name}-0`,
  pvc: `data-${name}-0`,
  hostname: `${name}.${name}.svc.cluster.local`,
};

it("binds every physical receipt field and actual downward Pod identity", () => {
  assertEquals(parseNativePhysicalBootReceipt(receipt, id), receipt);
  for (
    const changed of [
      { pod: "foreign" },
      { pvc: "foreign" },
      { hostname: "foreign" },
      { statefulSet: "foreign" },
      { installationId: "bad" },
      { extra: true },
    ]
  ) {
    assertThrows(() => parseNativePhysicalBootReceipt({ ...receipt, ...changed }, id));
  }
  assertThrows(() => parseNativePhysicalBootReceipt(receipt, "different"));
});

it("refuses copied writable receipts and missing or ambiguous fixed mounts", () => {
  const mounts = [
    "1 0 0:1 / /var/run/veryfront/native-installation ro,relatime - tmpfs tmpfs ro",
    "2 0 0:2 / /var/run/veryfront/native-pod ro,relatime - tmpfs tmpfs ro",
    "3 0 0:3 / /data rw,relatime - ext4 /dev/test rw",
  ];
  assertNativePhysicalMounts(mounts.join("\n"));
  assertThrows(() => assertNativePhysicalMounts(mounts.slice(1).join("\n")));
  assertThrows(() =>
    assertNativePhysicalMounts(mounts.join("\n").replace("ro,relatime", "rw,relatime"))
  );
  assertThrows(() => assertNativePhysicalMounts([...mounts, mounts[0]!].join("\n")));
});

it("refuses an authored lookalike or copied receipt as protected boot custody", () => {
  assertThrows(() => assertNativePhysicalBootBinding({ receipt, assertCurrent() {} }, receipt));
  assertThrows(() => assertNativePhysicalBootBinding(receipt, receipt));
  assertThrows(() => assertNativePhysicalBootBinding(null, receipt));
});

it("accepts the fixed Linux run alias and keeps exact read-only mount identities", () => {
  const mounts = [
    "1 0 0:1 / /run/veryfront/native-installation ro,relatime - tmpfs tmpfs ro",
    "2 0 0:2 / /run/veryfront/native-pod ro,relatime - tmpfs tmpfs ro",
    "3 0 0:3 / /data rw,relatime - ext4 /dev/test rw",
  ].join("\n");
  const identity = assertNativePhysicalMounts(mounts, "/run");
  assertEquals(identity, assertNativePhysicalMounts(mounts, "/run"));
  assertNativePhysicalMountIdentity(identity, identity);
  assertThrows(() =>
    assertNativePhysicalMountIdentity(
      assertNativePhysicalMounts(mounts.replace("1 0 0:1", "9 0 0:1"), "/run"),
      identity,
    )
  );
  assertThrows(() =>
    assertNativePhysicalMountIdentity(
      assertNativePhysicalMounts(mounts.replace("0:2", "0:9"), "/run"),
      identity,
    )
  );
  assertThrows(() => assertNativePhysicalMounts(mounts, "/tmp/run"));
  assertThrows(() =>
    assertNativePhysicalMounts(mounts.replace("ro,relatime", "rw,relatime"), "/run")
  );
  assertThrows(() =>
    assertNativePhysicalMounts(
      mounts.replace("/run/veryfront/native-pod", "/run/veryfront/native-pod-foreign"),
      "/run",
    )
  );
});

it("binds protected projection bytes to the opened file and rejects oversized or redirected reads", () => {
  const dir = mkdtempSync(join(tmpdir(), "boot-projection-"));
  try {
    const file = join(dir, "pod-uid");
    writeFileSync(file, id);
    const original = readNativeBootProjection(file, 128);
    assertEquals(original.text, id);
    assertEquals(original.ino, statSync(file).ino);
    assertEquals(original.dev, statSync(file).dev);
    assertThrows(() => readNativeBootProjection(file, id.length - 1));
    assertThrows(() => readNativeBootProjection(dir, 128));
    const alias = join(dir, "redirect");
    symlinkSync(file, alias);
    assertThrows(() => readNativeBootProjection(alias, 128));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
