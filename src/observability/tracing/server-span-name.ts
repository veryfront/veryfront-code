/**
 * Names for inbound HTTP server spans.
 *
 * Trace backends turn a span name into a metric label, so a name that carries a
 * resolved path starts a new metric series for every id, asset and mistyped URL.
 * These helpers keep the name bounded. The resolved path belongs on `http.target`.
 *
 * @internal
 */

import { controlPlaneRunRouteTemplate } from "#veryfront/channels/control-plane-routes.ts";
import type { Span } from "./api-shim.ts";

/** Framework asset trees: every build adds files below them, none is a page. */
const ASSET_TREE = /^\/(_vf_modules|_veryfront|_vf\/(?:css|assets))\/./u;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const LONG_NUMBER = /^\d{5,}$/u;
/** A long unbroken token with letters and digits, such as a hash or `run_01h...`. */
const OPAQUE_TOKEN = /^(?=\w*\d)(?=\w*[a-z])\w{16,}$/iu;

const notFoundNames = new WeakMap<Span, string>();

function isIdentifier(segment: string): boolean {
  return UUID.test(segment) || LONG_NUMBER.test(segment) || OPAQUE_TOKEN.test(segment);
}

function boundedRoute(pathname: string): string {
  const runRoute = controlPlaneRunRouteTemplate(pathname);
  if (runRoute !== pathname) return runRoute;

  const assetTree = ASSET_TREE.exec(pathname)?.[1];
  if (assetTree) return `/${assetTree}/*`;

  return pathname.split("/").map((segment) => isIdentifier(segment) ? ":id" : segment).join("/");
}

/** The name a server span starts with: the method and the path without ids. */
export function serverSpanName(method: string, pathname: string): string {
  return `${method} ${boundedRoute(pathname)}`;
}

/** Prepares the name `nameServerSpanByStatus` gives the span when no route answers. */
export function trackServerSpanName(span: Span, method: string, pathname: string): void {
  // A run route is bounded already, and keeps its name so that latency queries
  // that select or exclude run routes still see a 404 for an unknown run.
  if (controlPlaneRunRouteTemplate(pathname) !== pathname) return;
  notFoundNames.set(span, `${method} (not found)`);
}

/**
 * Gives all not-found requests of a method one name. Their paths are chosen by
 * the caller, so link checkers and scanners would otherwise add unlimited names.
 */
export function nameServerSpanByStatus(span: Span, statusCode: number): void {
  const notFoundName = notFoundNames.get(span);
  if (statusCode === 404 && notFoundName !== undefined) span.updateName(notFoundName);
}
