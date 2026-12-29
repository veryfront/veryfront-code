import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { isDeepStrictEqual } from "node:util";
import { createPrivateTextDecoder } from "#veryfront/security/private-text.ts";
import { privateByteSubarray, PrivateUint8Array } from "#veryfront/security/private-bytes.ts";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  Stats,
  statSync,
} from "node:fs";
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
    namespace: v.string().regex(/^veryfront-server-5\d{9}$/),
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

const openProjection = openSync;
const inspectProjection = fstatSync;
const inspectProjectionPath = lstatSync;
const readProjection = readSync;
const closeProjection = closeSync;
const projectionFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const isFile = Stats.prototype.isFile;
const apply = Reflect.apply;

/** Read the resolved projection through the descriptor that supplies its custody identity. */
export function readNativeBootProjection(path: string, limit: number) {
  const fd = openProjection(path, projectionFlags);
  try {
    const info = inspectProjection(fd);
    // Some Node-compatible runtimes ignore O_NOFOLLOW. Match the opened file
    // to the directory entry without following a replacement symlink.
    const entry = inspectProjectionPath(path);
    if (!apply(isFile, entry, []) || entry.dev !== info.dev || entry.ino !== info.ino) {
      throw new Error("Native boot projection path changed");
    }
    if (!apply(isFile, info, []) || info.size > limit) {
      throw new Error("Invalid native boot projection size or kind");
    }
    const bytes = new PrivateUint8Array(info.size + 1);
    let count = 0;
    while (count <= info.size) {
      const n = readProjection(fd, bytes, count, info.size + 1 - count, null);
      if (!n) break;
      count += n;
    }
    if (count !== info.size) throw new Error("Native boot projection size changed while reading");
    return {
      dev: info.dev,
      ino: info.ino,
      text: createPrivateTextDecoder("utf-8", { fatal: true }).decode(
        privateByteSubarray(bytes, 0, count),
      ),
    };
  } finally {
    closeProjection(fd);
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
  // Capture before authored configuration or schema provider registration.
  const receiptFile = readNativeBootProjection(receiptPath, 16_384);
  const podFile = readNativeBootProjection(podPath, 128);
  const rawReceipt: unknown = parse(receiptFile.text);
  const podUid = podFile.text.trim();
  if (
    typeof rawReceipt !== "object" || rawReceipt === null ||
    ownDescriptor(rawReceipt, "podUid")?.value !== podUid
  ) {
    throw new Error("Native physical boot Pod projection mismatch");
  }
  let parsedReceipt: ReturnType<typeof parseNativePhysicalBootReceipt> | undefined;
  const receipt = () => parsedReceipt ??= parseNativePhysicalBootReceipt(rawReceipt, podUid);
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
      const currentReceiptFile = readNativeBootProjection(receiptPath, 16_384);
      const currentPodFile = readNativeBootProjection(podPath, 128);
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
        currentPodFile.text !== podFile.text || currentReceiptFile.text !== receiptFile.text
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
