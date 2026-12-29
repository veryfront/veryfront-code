// Cold installation groups retain their existing 25-second child budget.
// Each cold install runs alone. All groups run sequentially because every executor binds port 8081.
export const executorBootstrapInstallations = [
  ["runtime", false, undefined],
  ["runtime", true, undefined],
  ["project-tools", false, undefined],
  ["project-tools", true, "a"],
  ["project-tools", true, "b"],
  ["project-tools", true, "retained"],
  ["project-tools", true, "missing"],
  ["project-tools", true, "mismatch"],
  ["project-tools", true, "reserved"],
  ["http", false, undefined],
] as const;

export function executorBootstrapInstallationName(
  [profile, selectedSource, scenario]: typeof executorBootstrapInstallations[number],
): string {
  const selection = selectedSource
    ? ` selected-source${scenario ? " captured-" + scenario : ""}`
    : "";
  return `loads a real project only after fixed ${profile}${selection} installation`;
}

/** One manifest owns the filtering and exact completion counts for integration and coverage. */
export function executorBootstrapTestGroups(): readonly {
  name: string;
  pattern: string;
  expectedTests: number;
}[] {
  const coldTests = [
    ...executorBootstrapInstallations.map(executorBootstrapInstallationName),
    "rejects borrowed captured run context before loading project code",
    "installs exact captured run context before project code",
  ];
  const suite = "^fixed Node executor bootstrap ";
  return [
    ...coldTests.map((test) => ({
      name: test.replace("loads a real project only after fixed ", ""),
      pattern: `${suite}${test}$`,
      expectedTests: 1,
    })),
    {
      name: "bootstrap and TLS channel",
      pattern: `${suite}(?!(?:${coldTests.join("|")})$).+`,
      expectedTests: 22,
    },
  ];
}
