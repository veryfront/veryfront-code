/**
 * Process state for the deployment's platform MCP source factory.
 *
 * The factory can be claimed once, and only until a Veryfront host entry point
 * seals it. Host entry points seal it before they can load project code, so
 * project code can never claim it.
 */
let claim: "open" | "claimed" | "sealed" = "open";
let deploymentConstructionDepth = 0;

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

/**
 * Run a deployment's own source factory for a server the host configured.
 *
 * Compatibility for deployments that still build platform sources with the
 * public constructor and have not claimed the platform factory. A source that
 * the public constructor creates synchronously in this call is a platform
 * source. After a claim, the public constructor always creates ordinary
 * sources.
 *
 * @internal Host code only.
 */
export function runDeploymentPlatformSourceFactory<T>(create: () => T): T {
  deploymentConstructionDepth++;
  try {
    return create();
  } finally {
    deploymentConstructionDepth--;
  }
}

/** Whether the public constructor is running inside a compatible deployment factory call. */
export function isDeploymentPlatformSourceConstruction(): boolean {
  return deploymentConstructionDepth > 0 && claim !== "claimed";
}

/** @internal Reopen the claim so a test can claim it again. */
export function __resetPlatformRemoteMCPToolSourceFactoryForTests(): void {
  claim = "open";
  deploymentConstructionDepth = 0;
}
