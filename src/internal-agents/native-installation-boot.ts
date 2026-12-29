import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { isDeepStrictEqual } from "node:util";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { defineSchema } from "#veryfront/schemas/index.ts";

const bootBindings = createPrivateWeakStore<
  object,
  { assertCurrent: () => void; receipt: unknown }
>();

const receiptDirectory = "/var/run/veryfront/native-installation";
const podDirectory = "/var/run/veryfront/native-pod";
const durableDirectory = "/data";
const read = readFileSync;
const realpath = realpathSync;
const stat = statSync;
const parse = JSON.parse;
const freeze = Object.freeze;
const ownDescriptor = Object.getOwnPropertyDescriptor;

export const getNativePhysicalBindingSchema = defineSchema((v) =>
  v.object({
    installationId: v.string().uuid(),
    processId: v.string().uuid(),
    projectId: v.string().uuid(),
    environmentId: v.string().uuid(),
    serverId: v.string().uuid(),
    clusterId: v.string().uuid(),
    namespaceUid: v.string().uuid(),
    pvcUid: v.string().uuid(),
    statefulSetUid: v.string().uuid(),
    podUid: v.string().uuid(),
    namespace: v.string().regex(/^veryfront-server-5[0-9]{9}$/),
    statefulSet: v.string(),
    pod: v.string(),
    pvc: v.string(),
    hostname: v.string(),
  }).strict()
);

/** Validate the Operator's fixed projection layout, not execution authority. */
export function parseNativePhysicalBootReceipt(raw: unknown, podUid: string) {
  const value = getNativePhysicalBindingSchema().parse(raw);
  const name = value.namespace;
  if (
    value.podUid !== podUid || value.statefulSet !== name || value.pod !== `${name}-0` ||
    value.pvc !== `data-${name}-0` || value.hostname !== `${name}.${name}.svc.cluster.local`
  ) throw new Error("Native physical boot identity mismatch");
  return freeze(value);
}

/** Require the exact protected mounts. A copied receipt on a writable root is not custody. */
export function assertNativePhysicalMounts(
  mountInfo: string,
  canonicalRunDirectory = "/var/run",
): string[] {
  if (canonicalRunDirectory !== "/var/run" && canonicalRunDirectory !== "/run") {
    throw new Error("Native physical boot run directory escaped its fixed alias");
  }
  const records = mountInfo.trim().split("\n").map((line) => line.split(" "));
  const identity: string[] = [];
  for (const logical of [receiptDirectory, podDirectory, durableDirectory]) {
    const directory = logical === durableDirectory
      ? logical
      : `${canonicalRunDirectory}${logical.slice("/var/run".length)}`;
    const matching = records.filter((fields) => fields[4] === directory);
    if (
      matching.length !== 1 ||
      (logical !== durableDirectory && !matching[0]![5]!.split(",").includes("ro"))
    ) throw new Error("Native physical boot requires protected read-only projections");
    identity.push(matching[0]!.join(" "));
  }
  return identity;
}

/** Validate data-only observations. This grants no boot capability. */
export function assertNativePhysicalMountIdentity(
  current: readonly string[],
  captured: readonly string[],
) {
  if (!isDeepStrictEqual(current, captured)) {
    throw new Error("Native physical boot mount custody changed");
  }
}

/** Capture before authored configuration. This alone never admits a run or advertises recovery. */
export function captureNativePhysicalBoot() {
  const canonicalRunDirectory = realpath("/var/run");
  const mountIdentity = assertNativePhysicalMounts(
    read("/proc/self/mountinfo", "utf8"),
    canonicalRunDirectory,
  );
  const canonicalReceiptDirectory = realpath(receiptDirectory);
  const canonicalPodDirectory = realpath(podDirectory);
  if (
    canonicalReceiptDirectory !== `${canonicalRunDirectory}/veryfront/native-installation` ||
    canonicalPodDirectory !== `${canonicalRunDirectory}/veryfront/native-pod`
  ) throw new Error("Native physical boot projection escaped its fixed mount");
  const receiptRoot = stat(canonicalReceiptDirectory);
  const podRoot = stat(canonicalPodDirectory);
  const receiptPath = realpath(`${receiptDirectory}/receipt.json`);
  const podPath = realpath(`${podDirectory}/pod-uid`);
  if (
    !receiptPath.startsWith(`${canonicalReceiptDirectory}/`) ||
    !podPath.startsWith(`${canonicalPodDirectory}/`) ||
    realpath(durableDirectory) !== durableDirectory
  ) throw new Error("Native physical boot projection escaped its fixed mount");
  if (stat(receiptPath).size > 16_384 || stat(podPath).size > 128) {
    throw new Error("Native physical boot projection exceeds its bound");
  }
  // The global runtime manager is imported before extension registration. Capture
  // the actual protected bytes now; schema providers must not be required at boot.
  const rawReceipt: unknown = parse(read(receiptPath, "utf8"));
  const podUid = read(podPath, "utf8").trim();
  if (
    typeof rawReceipt !== "object" || rawReceipt === null ||
    ownDescriptor(rawReceipt, "podUid")?.value !== podUid
  ) {
    throw new Error("Native physical boot Pod projection mismatch");
  }
  let parsedReceipt: ReturnType<typeof parseNativePhysicalBootReceipt> | undefined;
  const receipt = () => parsedReceipt ??= parseNativePhysicalBootReceipt(rawReceipt, podUid);
  const receiptFile = stat(receiptPath);
  const podFile = stat(podPath);
  const initial = stat(durableDirectory);
  if (!initial.isDirectory()) throw new Error("Native durable mount is unavailable");
  const boot = freeze({
    get receipt() {
      return receipt();
    },
    assertCurrent() {
      assertNativePhysicalMountIdentity(
        assertNativePhysicalMounts(read("/proc/self/mountinfo", "utf8"), canonicalRunDirectory),
        mountIdentity,
      );
      const currentReceiptRoot = stat(canonicalReceiptDirectory);
      const currentPodRoot = stat(canonicalPodDirectory);
      const currentReceiptFile = stat(receiptPath);
      const currentPodFile = stat(podPath);
      const current = stat(durableDirectory);
      if (
        realpath("/var/run") !== canonicalRunDirectory ||
        realpath(receiptDirectory) !== canonicalReceiptDirectory ||
        realpath(podDirectory) !== canonicalPodDirectory ||
        currentReceiptRoot.dev !== receiptRoot.dev || currentReceiptRoot.ino !== receiptRoot.ino ||
        currentPodRoot.dev !== podRoot.dev || currentPodRoot.ino !== podRoot.ino ||
        currentReceiptFile.dev !== receiptFile.dev || currentReceiptFile.ino !== receiptFile.ino ||
        currentPodFile.dev !== podFile.dev || currentPodFile.ino !== podFile.ino ||
        current.dev !== initial.dev || current.ino !== initial.ino ||
        realpath(`${receiptDirectory}/receipt.json`) !== receiptPath ||
        realpath(`${podDirectory}/pod-uid`) !== podPath ||
        read(podPath, "utf8").trim() !== podUid
      ) throw new Error("Native physical boot custody changed");
    },
  });
  bootBindings.set(boot, boot);
  return boot;
}

/** Only a closure captured from the fixed protected mounts can satisfy this check. */
export function assertNativePhysicalBootBinding(boot: unknown, binding: unknown): void {
  if (typeof boot !== "object" || boot === null) {
    throw new Error("Native physical boot is unavailable");
  }
  const captured = bootBindings.get(boot);
  if (!captured || !isDeepStrictEqual(captured.receipt, binding)) {
    throw new Error("Native physical boot does not match signed custody");
  }
  captured.assertCurrent();
}
