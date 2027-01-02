import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import type { APIContext } from "../context-builder.ts";
import type { ApplicationIdentity } from "#veryfront/security/application-auth/types.ts";

export interface AppRouteContext {
  params: Record<string, string>;
  identity: ApplicationIdentity | null;
  /** Immutable environment snapshot for the current project request. */
  env: Readonly<Record<string, string>>;
}

export type HTTPMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "DELETE"
  | "PATCH"
  | "HEAD"
  | "OPTIONS";

export type PagesRouteHandler = (ctx: APIContext) => Promise<Response> | Response;

export type AppRouteHandler = (
  request: Request,
  context: AppRouteContext,
) => Promise<Response> | Response;

export type RouteHandler = PagesRouteHandler | AppRouteHandler;

/** Route module shape with method handlers and an optional default handler. */
export type APIRoute = Partial<Record<HTTPMethod, RouteHandler>> & {
  default?: RouteHandler;
  /** Maximum request body size in bytes for in-process routes. */
  maxBodySize?: number;
};

export interface LoadModuleOptions {
  projectDir: string;
  /** Installed package root. Defaults to the project directory. */
  dependencyRoot?: string;
  modulePath: string;
  adapter: RuntimeAdapter;
  config?: VeryfrontConfig;
}

export interface LoadHostModuleOptions extends LoadModuleOptions {
  /** Explicit host-owned capability for trusted local development only. */
  allowHostProjectCodeExecution: true;
}
