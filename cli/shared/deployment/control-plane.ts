import { serverOwnedOmittedSourceDigest } from "./server-owned-source.ts";
import type { ApiClient, ResolvedConfig } from "#cli/shared/config";
import { createApiClient } from "#cli/shared/config";
import {
  computeSourceDigest,
  getProjectTarget,
  normalizeControlPlane,
  type ProjectTarget,
} from "../deployment-provenance.ts";
import { DEPLOYMENT_ERROR } from "veryfront/internal/errors";
import { computeSourceSnapshotHeaderValue, VeryfrontApiClient } from "veryfront/internal/platform";
import { lookupSignedInAccountWith, type SignedInAccount } from "../signed-in-account.ts";

export interface DeployProjectRecord {
  id: string;
  slug: string;
}

export interface DeployEnvironment {
  id: string;
  name: string;
  protected: boolean;
  projectId?: string;
  deployment?: {
    id: string;
    release: { id: string; name: string | null } | null;
  } | null;
  activeDeployment?: {
    id: string;
    releaseId: string;
    status: string;
  } | null;
  domains?: string[];
}

export interface DeployRelease {
  id: string;
  name: string;
  version: string | null;
  projectId?: string;
}

export type DeploymentRoutingConvergence =
  | { status: "converged"; acknowledged: number; recipients: number }
  | { status: "pending" }
  | { status: "skipped" };

export interface DeployDeployment {
  id: string;
  releaseId: string;
  environmentId: string;
  routingConvergence?: DeploymentRoutingConvergence;
}

export interface DeployReleaseFile {
  path: string;
  content: string;
}

export type DeployReleaseAssetManifestBody = object | string | number | boolean;

export interface DeployReleaseAssetManifestReadOptions {
  signal?: AbortSignal;
}

export interface DeployControlPlane {
  readonly controlPlane: string;
  getProject(reference: string): Promise<DeployProjectRecord>;
  getEnvironment(
    reference: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<DeployEnvironment | null>;
  createRelease(
    reference: string,
    input: { name?: string; branch: string },
  ): Promise<DeployRelease>;
  getRelease(reference: string, releaseId: string): Promise<DeployRelease>;
  listReleaseFiles(
    reference: string,
    releaseId: string,
  ): AsyncIterable<DeployReleaseFile>;
  /**
   * Performs one manifest read and returns null only while it does not exist.
   * The caller owns polling and retry timing.
   */
  getReleaseAssetManifest(
    projectSlug: string,
    releaseId: string,
    options?: DeployReleaseAssetManifestReadOptions,
  ): Promise<DeployReleaseAssetManifestBody | null>;
  createDeployment(
    reference: string,
    input: { releaseId: string; environmentId: string },
  ): Promise<DeployDeployment>;
  getDeployment(reference: string, deploymentId: string): Promise<DeployDeployment>;
  /**
   * Exchanges the stored API key for a short-lived token bound to one protected
   * environment. The API authorizes the key for that target and refuses the
   * token as a session.
   */
  createEnvironmentAccessToken(
    target: EnvironmentAccessTarget,
  ): Promise<EnvironmentAccessToken>;
  /**
   * The account the credential signs in as, or null when it is unknown. Best
   * effort: it only adds context to messages and project links.
   */
  getSignedInAccount?(): Promise<SignedInAccount | null>;
  /**
   * `branch` as the API lists it now. `snapshot` is the
   * `x-veryfront-source-snapshot` value Preview serves once it renders that
   * list, from the renderer's own fingerprint function; `undefined` when the
   * list has no fingerprint. `sourceDigest` covers the same list.
   * `serverOwnedOmittedSourceDigest` covers it again without the server-owned
   * dependency lockfile, and is absent when the list holds none.
   */
  getBranchSourceSnapshot?(
    project: DeployProjectRecord,
    branch: string,
    signal?: AbortSignal,
  ): Promise<BranchSourceSnapshot>;
}

export interface BranchSourceSnapshot {
  snapshot: string | undefined;
  sourceDigest: string;
  /**
   * The same digest over the branch's own files alone.
   *
   * A push that uploaded no dependency lockfile leaves a receipt whose digest
   * names this value once the API writes one, so the comparison accepts it
   * beside {@link sourceDigest}. Omitting the file rather than trusting the
   * branch wholesale is what keeps a foreign edit a mismatch.
   */
  serverOwnedOmittedSourceDigest?: string;
}

export interface EnvironmentAccessTarget {
  projectId: string;
  environmentName: string;
}

export interface EnvironmentAccessToken {
  accessToken: string;
  expiresIn: number;
}

interface WireEnvironmentAccessToken {
  access_token: string;
  expires_in_seconds: number;
}

interface WireEnvironmentDeployment {
  id: string;
  release: {
    id: string;
    name: string | null;
  } | null;
}

export interface WireEnvironment {
  id: string;
  name: string;
  protected: boolean;
  project_id?: string;
  hostname?: string | null;
  deployment?: WireEnvironmentDeployment | null;
  active_deployment?: {
    id: string;
    release_id: string;
    status: string;
  } | null;
  domains?: string[];
  updated_at?: string | null;
}

interface WireRelease {
  id: string;
  name: string;
  version: string | null;
  project_id?: string;
  project?: string | { id: string };
  projectId?: string;
  export_status?: string;
  build_status?: string;
  deploy_status?: string;
}

interface WireDeployment {
  id: string;
  release_id?: string;
  environment_id?: string;
  release?: string | { id: string };
  environment?: string | { id: string };
  routing_convergence?: DeploymentRoutingConvergence;
}

interface ListEnvironmentsResponse {
  data: WireEnvironment[];
  page_info?: {
    next?: string | null;
  };
}

interface ReleaseFileVersion {
  path: string;
  content?: unknown;
  data?: unknown;
}

interface ListReleaseFilesResponse {
  data: ReleaseFileVersion[];
  page_info?: {
    next?: string;
  };
}

function referenceId(value: string | { id: string } | undefined): string | undefined {
  return typeof value === "string" ? value : value?.id;
}

function normalizeProject(project: ProjectTarget): DeployProjectRecord {
  return { id: project.id, slug: project.slug };
}

function normalizeEnvironment(environment: WireEnvironment): DeployEnvironment {
  const projectId = environment.project_id;
  return {
    id: environment.id,
    name: environment.name,
    protected: environment.protected,
    ...(projectId ? { projectId } : {}),
    ...(environment.deployment !== undefined ? { deployment: environment.deployment } : {}),
    ...(environment.active_deployment !== undefined
      ? {
        activeDeployment: environment.active_deployment === null ? null : {
          id: environment.active_deployment.id,
          releaseId: environment.active_deployment.release_id,
          status: environment.active_deployment.status,
        },
      }
      : {}),
    ...(environment.domains ? { domains: environment.domains } : {}),
  };
}

function normalizeRelease(release: WireRelease): DeployRelease {
  const projectId = release.project_id ?? release.projectId ?? referenceId(release.project);
  return {
    id: release.id,
    name: release.name,
    version: release.version,
    ...(projectId ? { projectId } : {}),
  };
}

function normalizeDeployment(deployment: WireDeployment): DeployDeployment {
  const releaseId = deployment.release_id ?? referenceId(deployment.release);
  const environmentId = deployment.environment_id ?? referenceId(deployment.environment);
  if (!releaseId || !environmentId) {
    throw DEPLOYMENT_ERROR.create({
      detail: `Deployment ${deployment.id} response is missing release or environment IDs`,
    });
  }
  return {
    id: deployment.id,
    releaseId,
    environmentId,
    ...(deployment.routing_convergence
      ? { routingConvergence: deployment.routing_convergence }
      : {}),
  };
}

function getReleaseFileContent(file: ReleaseFileVersion): string {
  const content = typeof file.content === "string" ? file.content : undefined;
  let legacyBody: string | undefined;

  if (typeof file.data === "string") {
    let envelope: unknown;
    try {
      envelope = JSON.parse(file.data);
    } catch {
      throw new Error(`Release file ${file.path} has invalid version data`);
    }
    if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
      throw new Error(`Release file ${file.path} has invalid version data`);
    }

    const record = envelope as Record<string, unknown>;
    if (typeof record.body !== "string") {
      throw new Error(`Release file ${file.path} version data has no body`);
    }
    if (typeof record.path === "string" && record.path !== file.path) {
      throw new Error(`Release file ${file.path} version data references ${record.path}`);
    }
    legacyBody = record.body;
  }

  if (content !== undefined && legacyBody !== undefined && content !== legacyBody) {
    throw new Error(`Release file ${file.path} has conflicting content fields`);
  }
  const value = content ?? legacyBody;
  if (value === undefined) throw new Error(`Release file ${file.path} has no content`);
  return value;
}

function getErrorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

/** Yield the environment records as served, following all cursor pages. */
export async function* readEnvironments(
  client: Pick<ApiClient, "get">,
  reference: string,
  name?: string,
  signal?: AbortSignal,
  search?: string,
  isProtected?: boolean,
  sort?: "name" | "updated",
  order?: "asc" | "desc",
): AsyncIterable<WireEnvironment> {
  let cursor: string | null | undefined;
  do {
    signal?.throwIfAborted();
    const params: Record<string, string> = { limit: "100" };
    if (name !== undefined) params.name = name;
    if (search !== undefined) params.search = search;
    if (isProtected !== undefined) params.protected = String(isProtected);
    if (sort !== undefined || order !== undefined) {
      params.sort_by = sort === "updated" ? "updated_at" : "name";
      params.sort_order = order ?? (sort === "updated" ? "desc" : "asc");
    }
    if (cursor) params.cursor = cursor;

    const response = await client.get<ListEnvironmentsResponse>(
      `/projects/${reference}/environments`,
      params,
      signal ? { signal, retryPolicy: "none" } : undefined,
    );
    yield* response.data;
    cursor = response.page_info?.next;
  } while (cursor);
}

export function createHttpDeployControlPlane(
  config: ResolvedConfig,
  client: ApiClient = createApiClient(config),
): DeployControlPlane {
  return {
    controlPlane: normalizeControlPlane(config.apiUrl),

    getSignedInAccount() {
      return lookupSignedInAccountWith(client, config.apiToken);
    },

    async getBranchSourceSnapshot(project, branch, signal) {
      // The renderer lists a branch through this client; reading it the same
      // way keeps the expected value computed from the very records it hashes.
      const sourceClient = new VeryfrontApiClient({
        apiBaseUrl: config.apiUrl,
        ...(config.apiToken ? { apiToken: config.apiToken } : {}),
        projectSlug: project.slug,
        projectId: project.id,
      });
      await sourceClient.initialize();
      signal?.throwIfAborted();
      const files = await sourceClient.listAllFiles(
        signal ? { signal } : {},
        { type: "branch", name: branch },
      );
      const sourceFiles = files.map((file) => ({
        path: file.path,
        content: getReleaseFileContent(file),
      }));
      // The snapshot stays the fingerprint of the list Preview renders, server
      // writes included; only the receipt comparison sets those files aside.
      return {
        snapshot: await computeSourceSnapshotHeaderValue(files),
        sourceDigest: await computeSourceDigest(sourceFiles),
        serverOwnedOmittedSourceDigest: await serverOwnedOmittedSourceDigest(
          sourceFiles,
          computeSourceDigest,
        ),
      };
    },

    async getProject(reference) {
      return normalizeProject(await getProjectTarget(client, reference));
    },

    async getEnvironment(reference, name, signal) {
      let match: WireEnvironment | undefined;
      let count = 0;

      // Older APIs can ignore the filter. Check every page before choosing a target.
      for await (const environment of readEnvironments(client, reference, name, signal)) {
        if (environment.name !== name) continue;
        match = environment;
        count++;
      }

      if (count > 1) {
        const quotedName = JSON.stringify(name);
        throw new Error(
          `Found ${count} environments named ${quotedName}. Choose a unique environment name.`,
        );
      }
      return match ? normalizeEnvironment(match) : null;
    },

    async createRelease(reference, input) {
      const body: Record<string, string> = {};
      if (input.name) body.name = input.name;
      if (input.branch) body.branch_reference = input.branch;
      return normalizeRelease(
        await client.post<WireRelease>(`/projects/${reference}/releases`, body),
      );
    },

    async getRelease(reference, releaseId) {
      return normalizeRelease(
        await client.get<WireRelease>(`/projects/${reference}/releases/${releaseId}`),
      );
    },

    async *listReleaseFiles(reference, releaseId) {
      let cursor: string | undefined;

      do {
        const params: Record<string, string> = { limit: "100" };
        if (cursor) params.cursor = cursor;
        const response = await client.get<ListReleaseFilesResponse>(
          `/projects/${reference}/releases/${releaseId}/files`,
          params,
        );
        for (const file of response.data) {
          yield { path: file.path, content: getReleaseFileContent(file) };
        }
        cursor = response.page_info?.next;
      } while (cursor);
    },

    async getReleaseAssetManifest(projectSlug, releaseId, options) {
      let response: unknown;
      try {
        response = await client.get<unknown>(
          `/projects/${projectSlug}/releases/${releaseId}/asset-manifest`,
          undefined,
          { retryPolicy: "none", signal: options?.signal },
        );
      } catch (error) {
        if (getErrorStatus(error) === 404) return null;
        throw error;
      }
      if (response == null) {
        throw new Error(`Release assets for ${releaseId} returned an empty manifest response`);
      }
      return response as DeployReleaseAssetManifestBody;
    },

    async createDeployment(reference, input) {
      return normalizeDeployment(
        await client.post<WireDeployment>(`/projects/${reference}/deployments`, {
          release_id: input.releaseId,
          environment_id: input.environmentId,
        }),
      );
    },

    async getDeployment(reference, deploymentId) {
      return normalizeDeployment(
        await client.get<WireDeployment>(`/projects/${reference}/deployments/${deploymentId}`),
      );
    },

    async createEnvironmentAccessToken(target) {
      const response = await client.post<WireEnvironmentAccessToken>(
        `/projects/${encodeURIComponent(target.projectId)}/environments/${
          encodeURIComponent(target.environmentName)
        }/access-tokens`,
      );
      const token = response?.access_token;
      if (typeof token !== "string" || token.length === 0) {
        throw new Error("The API did not return an environment access token");
      }
      const expiresIn = response?.expires_in_seconds;
      if (typeof expiresIn !== "number" || !Number.isInteger(expiresIn) || expiresIn <= 0) {
        throw new Error("The API did not return a positive integer expiry");
      }
      return { accessToken: token, expiresIn };
    },
  };
}
