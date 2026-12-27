/**
 * The switch a project worker uses to admit application inference runs
 * through its host, kept apart from the admission module so the worker script
 * can set it without loading the model providers.
 *
 * @module agent/runtime/host-application-inference-admitter
 */

import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import type {
  ApplicationInferenceRuntimeAdmission,
  HostApplicationInferenceAdmitter,
  PrivateApplicationInferenceRuntime,
} from "./application-inference-admission.ts";

const ObjectCreate = Object.create;

/**
 * @internal Build an admission answer. Like the runtime it carries, it is
 * never a thenable, so an `await` or an async `return` hands it on unchanged.
 */
export function createApplicationInferenceRuntimeAdmission(
  required: boolean,
  runtime?: PrivateApplicationInferenceRuntime,
): ApplicationInferenceRuntimeAdmission {
  const admission = ObjectCreate(null) as ApplicationInferenceRuntimeAdmission;
  defineOwnDataProperty(admission, "required", required, { enumerable: true });
  if (runtime) defineOwnDataProperty(admission, "runtime", runtime, { enumerable: true });
  defineOwnDataProperty(admission, "then", undefined);
  return admission;
}

let hostAdmitter: HostApplicationInferenceAdmitter | null = null;

/** Admit runs through the host from now on. The project worker script calls this once. */
export function enableHostApplicationInferenceAdmission(
  admitter: HostApplicationInferenceAdmitter,
): void {
  hostAdmitter = admitter;
}

/** @internal Clear the host admitter between tests. */
export function __resetHostApplicationInferenceAdmissionForTests(): void {
  hostAdmitter = null;
}

/** The admitter the project worker script enabled, if any. */
export function getHostApplicationInferenceAdmitter(): HostApplicationInferenceAdmitter | null {
  return hostAdmitter;
}
