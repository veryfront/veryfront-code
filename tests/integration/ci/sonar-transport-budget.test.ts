import { assert } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";

it("full-report socket waits cannot preempt the configured response budget", async () => {
  const text = await Deno.readTextFile(
    new URL("../../../sonar-project.properties", import.meta.url),
  );
  // SonarCloud documents a 60-second default for both limits.
  // https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/analysis-parameters/parameters-not-settable-in-ui
  const seconds = (key: string) => {
    const entries = [...text.matchAll(/^([^#!\s][^=]*)=(.*)$/gm)].filter((entry) =>
      entry[1]?.trim() === key
    );
    const value = Number(entries.at(-1)?.[2] ?? 60);
    assert(
      Number.isSafeInteger(value) && value > 0 && value <= 300,
      `${key} must stay finite and bounded`,
    );
    return value;
  };
  const response = seconds("sonar.scanner.responseTimeout");
  const socket = seconds("sonar.scanner.socketTimeout");
  assert(
    response >= 120,
    "Full-report uploads need more than the documented default response budget",
  );
  assert(
    socket >= response,
    "A shorter default socket wait would cut off the full-report response budget",
  );
});

it("full scans give the provisioned scanner engine more than the default heap", async () => {
  const text = await Deno.readTextFile(
    new URL("../../../sonar-project.properties", import.meta.url),
  );
  const entries = [...text.matchAll(/^([^#!\s][^=]*)=(.*)$/gm)].filter((entry) =>
    entry[1]?.trim() === "sonar.scanner.javaOpts"
  );
  const options = entries.at(-1)?.[2]?.trim().split(/\s+/) ?? [];
  const heaps = options.filter((option) => option.startsWith("-Xmx"));
  assert(heaps.length === 1, "sonar.scanner.javaOpts must set exactly one -Xmx");
  const match = /^-Xmx(\d+)([gGmM])$/.exec(heaps[0]!);
  assert(match, "The engine heap must be a whole number of MiB or GiB");
  const mib = Number(match[1]) * (match[2]!.toLowerCase() === "g" ? 1024 : 1);
  // The JVM default is a quarter of a 16 GiB hosted runner; main scans ran out
  // of heap there.
  assert(mib > 4096, "The scanner engine needs more than the 4 GiB default heap");
  // Both heaps share that runner. 8 GiB each starved it until GitHub lost the
  // runner mid-scan, so leave at least 2 GiB for JVM and Node overhead, the OS
  // and the runner agent.
  const nodeEntries = [...text.matchAll(/^([^#!\s][^=]*)=(.*)$/gm)].filter((entry) =>
    entry[1]?.trim() === "sonar.javascript.node.maxspace"
  );
  const nodeMib = Number(nodeEntries.at(-1)?.[2]?.trim());
  assert(Number.isInteger(nodeMib) && nodeMib > 0, "The Node analyzer maxspace must be set in MiB");
  // A full main scan ran the Node analyzer out of heap at 6 GiB.
  assert(nodeMib > 6144, "The Node analyzer needs more than 6 GiB on a full scan");
  assert(
    mib + nodeMib <= 14336,
    "The scanner engine heap and Node analyzer maxspace must leave 2 GiB of the 16 GiB runner",
  );
});
