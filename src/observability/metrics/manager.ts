/**
 * Metrics Manager
 * Main OpenTelemetry metrics initialization and management
 */

import type { Meter } from "#veryfront/observability/tracing/api-shim.ts";
import { getGlobalTelemetryAPISnapshot } from "#veryfront/observability/tracing/api-shim.ts";
import { serverLogger } from "#veryfront/utils/logger/logger.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { DEFAULT_CONFIG, loadConfig } from "./config.ts";
import {
  createEmptyInstruments,
  disposeInstruments,
  initializeInstruments,
  type InstrumentScope,
  isInitializedInstrumentSet,
} from "../instruments/instruments-factory.ts";
import { MetricsRecorder } from "./recorder.ts";
import type { MetricsConfig, MetricsInstruments, OpenTelemetryAPI, RuntimeState } from "./types.ts";
import { RUNTIME_VERSION } from "#veryfront/utils/version.ts";

const logger = serverLogger.component("metrics");

/**
 * Metrics manager class
 * Exported for testing - use metricsManager singleton for production
 */
export class MetricsManager {
  private scope: InstrumentScope | null = null;
  private meter: Meter | null = null;
  private api: OpenTelemetryAPI | null = null;
  private instruments: MetricsInstruments = createEmptyInstruments();
  private runtimeState: RuntimeState = { cacheSize: 0, activeRequests: 0 };
  private recorder = new MetricsRecorder(this.instruments, this.runtimeState);
  private config: MetricsConfig | null = null;
  private providerRevision = -1;

  async initialize(config: Partial<MetricsConfig> = {}, adapter?: RuntimeAdapter): Promise<void> {
    if (this.scope === "all") {
      logger.debug("Already initialized");
      return;
    }

    this.start(loadConfig(config, adapter), "all");
  }

  private start(finalConfig: MetricsConfig, scope: InstrumentScope): void {
    this.scope = scope;
    this.config = finalConfig;

    if (!finalConfig.enabled) {
      this.clearProviderState();
      logger.debug("Metrics collection disabled");
      return;
    }

    this.refreshProvider(true);
    if (this.meter) {
      logger.info("OpenTelemetry metrics initialized", {
        exporter: finalConfig.exporter,
        endpoint: finalConfig.endpoint,
        prefix: finalConfig.prefix,
      });
    }
  }

  /** Follow the extension's signal gate without replacing an explicit host configuration. */
  setServerMetricsEnabled(enabled: boolean): void {
    if (this.scope === "all") return;
    if (!enabled) {
      this.shutdown();
      return;
    }

    // Avoid instruments with project, URL or run labels on shared servers.
    this.start({ ...DEFAULT_CONFIG, enabled: true, exporter: "otlp" }, "release-assets");
  }

  private clearProviderState(): void {
    disposeInstruments(this.instruments);
    this.instruments = createEmptyInstruments();
    this.recorder.instruments = this.instruments;
    this.api = null;
    this.meter = null;
  }

  private refreshProvider(force = false): void {
    if (!this.scope || !this.config?.enabled) return;

    const snapshot = getGlobalTelemetryAPISnapshot();
    if (!force && snapshot.metricsApiRevision === this.providerRevision) return;

    this.clearProviderState();
    if (!snapshot.metricsApi) {
      this.providerRevision = snapshot.metricsApiRevision;
      return;
    }

    try {
      const api = { metrics: snapshot.metricsApi } as OpenTelemetryAPI;
      const meter = snapshot.metricsApi.getMeter(this.config.prefix, RUNTIME_VERSION);
      const instruments = initializeInstruments(meter, this.config, this.runtimeState, this.scope);
      if (!isInitializedInstrumentSet(instruments)) {
        // The factory already reported the backend failure. Do not mark this
        // revision complete: a later operation may retry after a transient
        // provider initialization failure.
        return;
      }
      this.api = api;
      this.meter = meter;
      this.instruments = instruments;
      this.recorder.instruments = instruments;
      this.providerRevision = snapshot.metricsApiRevision;
    } catch (error) {
      try {
        logger.warn("Failed to initialize OpenTelemetry metrics", error);
      } catch (_) {
        /* expected: metrics lifecycle remains fail-open */
      }
    }
  }

  isEnabled(): boolean {
    this.refreshProvider();
    return this.scope !== null && this.meter !== null;
  }

  getRecorder(): MetricsRecorder | null {
    this.refreshProvider();
    return this.recorder;
  }

  getState(): { initialized: boolean; cacheSize: number; activeRequests: number } {
    this.refreshProvider();
    return {
      initialized: this.scope !== null,
      cacheSize: this.runtimeState.cacheSize,
      activeRequests: this.runtimeState.activeRequests,
    };
  }

  shutdown(): void {
    if (!this.scope) return;

    try {
      logger.info("Metrics shutdown initiated");
    } catch (error) {
      logger.warn("Error during metrics shutdown", error);
    }
    this.clearProviderState();
    this.scope = null;
    this.config = null;
    this.providerRevision = -1;
    this.runtimeState.cacheSize = 0;
    this.runtimeState.activeRequests = 0;
  }
}

// Export singleton instance
export const metricsManager = new MetricsManager();
