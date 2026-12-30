// Stable releases are prepared in the version PR. The publisher replays the
// same transformation and sends only the new section to GitHub.
const categories = ["Breaking", "Deprecated", "Added", "Changed", "Fixed"];

// Markdown examples in migration notes may contain headings of their own.
function splitHeadings(text: string, marker: string): string[] {
  const sections: string[] = [];
  let start = 0;
  let fence = "";
  for (const { 0: line, index } of text.matchAll(/^.+$/gm)) {
    if (fence) {
      const trimmed = line.trim();
      if (trimmed.startsWith(fence) && /^[`~]+$/.test(trimmed)) fence = "";
      continue;
    }
    fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
    if (line.startsWith(marker)) {
      sections.push(text.slice(start, index));
      start = index + marker.length;
    }
  }
  if (fence) throw new Error("Unclosed code fence in the changelog.");
  sections.push(text.slice(start));
  return sections;
}

function groupEntries(pending: string): string {
  const groups = new Map<string, string[]>();
  const [before, ...items] = splitHeadings(pending, "### ");
  if (before) {
    throw new Error(
      "Start each Unreleased entry with '### Category: Summary'.",
    );
  }
  for (const entry of items) {
    const match = /^(\w+): (.+)/.exec(entry);
    if (!match || !categories.includes(match[1]!)) {
      throw new Error(
        `Expected an Unreleased entry like '### Fixed: Summary', got '### ${
          entry.split("\n")[0]
        }'. Use one of: ${categories.join(", ")}.`,
      );
    }
    const category = match[1]!;
    const entries = groups.get(category) ?? [];
    entries.push(entry.trimEnd().replace(/^\w+: /, "#### "));
    groups.set(category, entries);
  }
  return categories.flatMap((category) => {
    const entries = groups.get(category);
    return entries ? ["### " + category, ...entries] : [];
  }).join("\n\n");
}

function git(...args: string[]): string {
  const result = new Deno.Command("git", { args }).outputSync();
  if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout);
}

const approvalsPath = "scripts/api/approved-breaks.json";

interface Approval {
  reason: string;
  migration: string;
  /** Application code does not change, so the check does not require a note. */
  compatible?: boolean;
  breaks: string[];
}

// A key is spent only for the reason and migration released with it.
function approvalKeys(json: string) {
  const approvals: Approval[] = JSON.parse(json);
  return approvals.flatMap(({ reason, migration, compatible, breaks }) => {
    if (!reason || !migration || !Array.isArray(breaks)) {
      throw new Error("Invalid " + approvalsPath);
    }
    if (compatible === true) return [];
    return breaks.map((key) => ({
      key,
      id: JSON.stringify([key, reason, migration]),
    }));
  });
}

function checkApprovals(entries: string, previous?: string) {
  let json: string;
  try {
    json = Deno.readTextFileSync(approvalsPath);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  const current = approvalKeys(json);
  if (!current.length) return;
  const tag = "v" + previous;
  const released =
    previous && git("ls-tree", "--name-only", tag, approvalsPath).trim()
      ? approvalKeys(git("show", tag + ":" + approvalsPath))
      : [];
  const spent = new Set(released.map(({ id }) => id));
  const missing = current.filter(({ id, key }) =>
    !spent.has(id) && !entries.includes("`" + key + "`")
  );
  if (missing.length) {
    throw new Error(
      "Mention these approved breaks in Unreleased: " +
        missing.map(({ key }) => "`" + key + "`").join(", "),
    );
  }
}

function splitChangelog(source: string) {
  const [intro, pending, ...history] = splitHeadings(source, "## ");
  if (
    !pending?.startsWith("Unreleased\n") ||
    history.some((s) => s.startsWith("Unreleased\n"))
  ) {
    throw new Error("Expected exactly one Unreleased section at the top.");
  }
  const entries = pending.slice("Unreleased\n".length).trim();
  return { intro, entries, history };
}

function prepare(source: string, version: string, date: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error("Expected a stable version in deno.json.");
  }
  const { intro, entries, history } = splitChangelog(source);
  if (
    history.some((s) =>
      !/^\d+\.\d+\.\d+ - \d{4}-\d{2}-\d{2}$/m.test(s.split("\n")[0]!)
    )
  ) {
    throw new Error("Expected a dated version after Unreleased.");
  }
  if (history.some((s) => s.startsWith(version + " "))) {
    throw new Error("Already released " + version);
  }
  checkApprovals(entries, history[0]?.split(" ")[0]);
  const notes = [`## ${version} - ${date}`, groupEntries(entries)].join("\n\n")
    .trimEnd();
  return {
    notes,
    changelog: intro + "## Unreleased\n\n" + notes + "\n" +
      (history.length ? "\n## " + history.join("## ") : ""),
  };
}

// Merge groups and manual retries can include changes after the version bump.
// Walk the release branch only, ignoring unrelated edits to deno.json.
function preparationCommit(version: string): string {
  const changes = git(
    "log",
    "--first-parent",
    "--format=%H",
    "--",
    "deno.json",
  );
  for (const commit of changes.trim().split("\n")) {
    const parent = JSON.parse(git("show", commit + "^:deno.json"));
    if (parent.version !== version) return commit;
  }
  throw new Error("Cannot find the version bump for " + version);
}

function releasedHistory(source: string): string {
  const [, pending, ...history] = splitHeadings(source, "## ");
  if (!pending?.startsWith("Unreleased\n")) {
    throw new Error("Expected Unreleased at the top of the changelog.");
  }
  return history.join("## ");
}

if (import.meta.main) {
  const { version } = JSON.parse(Deno.readTextFileSync("deno.json"));
  const file = "CHANGELOG.md";
  const source = Deno.readTextFileSync(file);
  const [mode] = Deno.args;
  if (mode === "prepare") {
    const result = prepare(
      source,
      version,
      new Date().toISOString().slice(0, 10),
    );
    Deno.writeTextFileSync(file, result.changelog);
    console.log(result.notes);
  } else if (mode === "check") {
    const commit = preparationCommit(version);
    const prepared = git("show", commit + ":" + file);
    // Pin the preparation date so a queue delay or a retry across midnight
    // produces the same release body.
    const date = /^## [\d.]+ - (\d{4}-\d{2}-\d{2})$/m.exec(prepared)?.[1];
    const expected = date &&
      prepare(git("show", commit + "^:" + file), version, date);
    if (
      !expected || expected.changelog !== prepared ||
      releasedHistory(source) !== releasedHistory(prepared)
    ) {
      throw new Error(
        "Restore CHANGELOG.md from the base and run deno task release:changelog.",
      );
    }
    console.log(expected.notes);
  } else if (mode === "lint") {
    // Runs on every pull request, so a bad entry fails there and not in the
    // next stable release.
    groupEntries(splitChangelog(source).entries);
  } else {
    throw new Error("Expected prepare, check or lint");
  }
}
