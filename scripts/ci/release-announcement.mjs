import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const RECIPIENTS = [
  "veryfront-server",
  "veryfront-job-runner",
  "veryfront-sandbox",
  "veryfront-api",
  "veryfront-studio",
  "veryfront-agent",
  "veryfront-operator",
  "veryfront-e2e",
];
function parts(version) {
  const [core, ...suffix] = version.split("-");
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(core)) {
    throw new Error("Malformed release version");
  }
  const prerelease = suffix.join("-");
  const pre = suffix.length ? prerelease.split(".") : undefined;
  if (pre?.some((part) => !/^[\dA-Za-z-]+$/.test(part))) {
    throw new Error("Malformed prerelease identifier");
  }
  if (pre?.some((part) => /^\d+$/.test(part) && !/^(0|[1-9]\d*)$/.test(part))) {
    throw new Error("Malformed prerelease identifier");
  }
  return { core: core.split(".").map(BigInt), pre };
}
function compareIdentifier(x, y) {
  if (x === y) return 0;
  const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
  if (nx && ny) return BigInt(x) > BigInt(y) ? 1 : -1;
  if (nx !== ny) return nx ? -1 : 1;
  return x > y ? 1 : -1;
}
function comparePrerelease(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const result = compareIdentifier(a[i], b[i]);
    if (result) return result;
  }
  return Math.sign(a.length - b.length);
}
export function compareVersions(left, right) {
  const a = parts(left), b = parts(right);
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
  }
  return comparePrerelease(a.pre, b.pre);
}
function manualSelection(version, current, published, receipt) {
  if (!version || !published.includes(version) || compareVersions(version, current) > 0) {
    throw new Error("Manual version must be published at or below the validated release watermark");
  }
  const cursorVersion = receipt && compareVersions(receipt.version, version) > 0
    ? receipt.version
    : version;
  return { version, reason: "manual", cursorVersion };
}
function validateReceipt(receipt) {
  if (!receipt) return;
  parts(receipt.version);
  if (!Number.isFinite(Date.parse(receipt.announced_at))) {
    throw new Error("Invalid announcement timestamp");
  }
}
function quietWindowOpen(currentVersion, receipt, now) {
  return receipt && currentVersion.includes("-") &&
    compareVersions(currentVersion, receipt.version) > 0 &&
    now - Date.parse(receipt.announced_at) >= 30 * 60_000;
}
/** currentVersion is the provenance-verified validated-release record. */
export function selectAnnouncement(
  {
    versions,
    currentVersion,
    receipt,
    mode = "publish",
    manualVersion = "",
    publishVersion = "",
    publishedAt = {},
    now = Date.now(),
  },
) {
  parts(currentVersion);
  if (!["publish", "schedule", "manual", "quiet"].includes(mode)) {
    throw new Error("Invalid announcement mode");
  }
  const published = [...new Set(versions)];
  published.forEach(parts);
  validateReceipt(receipt);
  if (mode === "manual") return manualSelection(manualVersion, currentVersion, published, receipt);
  if (mode === "publish" && publishVersion && !publishVersion.includes("-")) {
    return {
      ...manualSelection(publishVersion, currentVersion, published, receipt),
      reason: "stable",
    };
  }
  if (!published.includes(currentVersion)) return null;
  if (receipt && compareVersions(currentVersion, receipt.version) <= 0) return null;
  if (mode === "quiet") {
    if (!quietWindowOpen(currentVersion, receipt, now)) return null;
    const pending = published.filter((version) =>
      version.includes("-") && compareVersions(version, receipt.version) > 0
    );
    if (!pending.every((version) => now - Date.parse(publishedAt[version]) >= 10 * 60_000)) {
      return null;
    }
    return { version: currentVersion, reason: "quiet" };
  }
  if (!currentVersion.includes("-")) return { version: currentVersion, reason: "stable" };
  if (mode === "schedule") return { version: currentVersion, reason: "hourly" };
  // One migration announcement establishes the cursor without counting old history.
  if (!receipt) return { version: currentVersion, reason: "bootstrap" };
  const waiting = published.filter((version) =>
    version.includes("-") && compareVersions(version, receipt.version) > 0 &&
    compareVersions(version, currentVersion) <= 0
  );
  if (waiting.length >= 12) return { version: currentVersion, reason: "twelve-candidates" };
  return null;
}
/** Caller holds the publication/announcement concurrency group. */
export async function announce(selection, client, recipients = RECIPIENTS, now = Date.now()) {
  const payload = { version: selection.version, npm_core_available: false };
  for (const repository of recipients) await client.dispatch(repository, payload);
  await client.saveReceipt({
    version: selection.cursorVersion || selection.version,
    ...(selection.cursorVersion && selection.cursorVersion !== selection.version
      ? { announced_version: selection.version }
      : {}),
    announced_at: new Date(now).toISOString(),
  });
}
function gh(args, input, token = process.env.GH_TOKEN) {
  return execFileSync("gh", args, {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, GH_TOKEN: token },
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}
function record(tag, optional = false) {
  try {
    return JSON.parse(
      gh([
        "release",
        "view",
        tag,
        "--repo",
        process.env.GH_REPO,
        "--json",
        "body",
        "--jq",
        ".body",
      ]),
    );
  } catch (error) {
    if (optional && String(error.stderr).trim() === "release not found") return null;
    throw new Error(`Could not read ${tag} release record`);
  }
}
function writeRecord(tag, value, exists) {
  const directory = mkdtempSync(join(tmpdir(), "release-record-"));
  try {
    const file = join(directory, "record.json");
    writeFileSync(file, JSON.stringify(value));
    const args = [
      "release",
      exists ? "edit" : "create",
      tag,
      "--repo",
      process.env.GH_REPO,
      "--notes-file",
      file,
    ];
    if (!exists) {
      args.push(
        "--target",
        process.env.GITHUB_SHA,
        "--title",
        tag,
        "--prerelease",
        "--latest=false",
      );
    }
    gh(args);
    if (JSON.stringify(record(tag)) !== JSON.stringify(value)) {
      throw new Error("Release record readback mismatch");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
function historicalRecord(version) {
  const directory = mkdtempSync(join(tmpdir(), "release-proof-"));
  try {
    const stem = `veryfront-${version}`;
    for (const asset of [`${stem}.tgz`, `${stem}.npm-provenance.json`]) {
      gh([
        "release",
        "download",
        `v${version}`,
        "--repo",
        "veryfront/veryfront",
        "--pattern",
        asset,
        "--dir",
        directory,
      ]);
    }
    const integrity = `sha512-${
      createHash("sha512").update(readFileSync(join(directory, `${stem}.tgz`))).digest("base64")
    }`;
    const proof = JSON.parse(readFileSync(join(directory, `${stem}.npm-provenance.json`), "utf8"));
    validateProof(proof, version, integrity);
    return {
      schema_version: 1,
      version,
      tarball_url:
        `https://github.com/veryfront/veryfront/releases/download/v${version}/${stem}.tgz`,
      integrity,
      source_sha: proof.git_head,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
function validateProof(proof, version, integrity) {
  if (
    Object.keys(proof).sort((a, b) => a.localeCompare(b)).join() !==
      "git_head,package,repository,schema_version" ||
    proof.schema_version !== 1 ||
    proof.repository !== "https://github.com/veryfront/veryfront-code" ||
    !/^[0-9a-f]{40}$/.test(proof.git_head)
  ) throw new Error("Invalid release provenance");
  if (
    !proof.package ||
    Object.keys(proof.package).sort((a, b) => a.localeCompare(b)).join() !==
      "integrity,name,version" ||
    proof.package.name !== "veryfront" || proof.package.version !== version ||
    proof.package.integrity !== integrity
  ) throw new Error("Release provenance does not match tarball");
}
export async function main() {
  if (!process.env.GH_REPO || !process.env.GH_TOKEN) {
    throw new Error("GH_REPO and GH_TOKEN are required");
  }
  const mode = process.env.MODE;
  if (!["publish", "schedule", "manual", "quiet"].includes(mode)) {
    throw new Error("Invalid announcement mode");
  }
  if (mode === "manual" && !process.env.VERSION) throw new Error("Manual version is required");
  const current = record("validated-release"), receipt = record("announced-release", true);
  if (
    mode === "publish" && process.env.VERSION?.includes("-") &&
    process.env.VERSION !== current.version
  ) return;
  const now = Date.now();
  if (mode === "quiet") {
    validateReceipt(receipt);
    if (!quietWindowOpen(current.version, receipt, now)) {
      console.log(JSON.stringify({ announced: false, version: current.version }));
      return;
    }
  }
  // Keep assets and release bodies out of the parent process buffer. gh emits
  // one tag per line instead of complete release objects.
  const tagPages = gh([
    "api",
    // Quiet polling is bounded; hourly and publication modes retain the full history.
    ...(mode === "quiet" ? [] : ["--paginate"]),
    "repos/veryfront/veryfront/releases?per_page=100",
    "--jq",
    mode === "quiet"
      ? ".[] | select(.draft == false) | [.tag_name, .published_at] | @tsv"
      : ".[] | select(.draft == false) | .tag_name",
  ]);
  const releases = tagPages.trim().split("\n")
    .filter((line) => /^v\d/.test(line)).map((line) => line.slice(1).split("\t"));
  const versions = releases.map(([version]) => version);
  const publishedAt = Object.fromEntries(releases);
  const selection = selectAnnouncement({
    versions,
    publishedAt,
    now,
    mode,
    currentVersion: current.version,
    receipt,
    manualVersion: mode === "manual" ? process.env.VERSION : "",
    publishVersion: mode === "publish" ? process.env.VERSION : "",
  });
  if (!selection) {
    console.log(JSON.stringify({ announced: false, version: current.version }));
    return;
  }
  if (!process.env.DISPATCH_TOKEN) throw new Error("DISPATCH_TOKEN is required to announce");
  const selectedRecord = selection.version === current.version
    ? current
    : historicalRecord(selection.version);
  const announced = record("current-release", true);
  // This pointer describes this announcement, including an explicit older release.
  // Only announced-release is a monotonic cursor for automatic batching.
  writeRecord("current-release", selectedRecord, Boolean(announced));
  await announce(selection, {
    dispatch(repository, payload) {
      gh(
        ["api", `repos/veryfront/${repository}/dispatches`, "--method", "POST", "--input", "-"],
        JSON.stringify({ event_type: "veryfront-code-released", client_payload: payload }),
        process.env.DISPATCH_TOKEN,
      );
    },
    saveReceipt(value) {
      writeRecord("announced-release", value, Boolean(receipt));
    },
  });
  console.log(JSON.stringify({ announced: true, ...selection }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error(
      "Release announcement failed; no receipt is committed until all recipients succeed.",
    );
    process.exitCode = 1;
  });
}
