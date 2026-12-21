/**
 * Process state for the deployment's platform MCP source factory.
 *
 * The factory can be claimed once, and only until a Veryfront host entry point
 * seals it. Host entry points seal it before they can load project code, so
 * project code can never claim it.
 */
let claim: "open" | "claimed" | "sealed" = "open";

/** Take the one claim. Throws after a claim or a seal. */
export function takePlatformSourceFactoryClaim(): void {
  if (claim !== "open") {
    throw new TypeError("The platform MCP source factory is no longer available");
  }
  claim = "claimed";
}

/**
 * Close the claim. Host entry points call this before they can load project
 * code.
 *
 * @internal
 */
export function sealPlatformRemoteMCPToolSourceFactory(): void {
  if (claim === "open") claim = "sealed";
}

/** @internal Reopen the claim so a test can claim it again. */
export function __resetPlatformRemoteMCPToolSourceFactoryForTests(): void {
  claim = "open";
}
