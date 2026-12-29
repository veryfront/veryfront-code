import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
import type { AgentMiddleware, AgentResponse } from "../../types.ts";
import { agentLogger } from "#veryfront/utils";
import { COST_LIMIT_EXCEEDED } from "#veryfront/errors";

const ONE_DAY_MS = 24 * 60 * 60 * 1_000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1_000;
const RESET_CHECK_INTERVAL_MS = 60_000;

export interface CostConfig {
  /** Provider pricing (cost per 1M tokens) */
  pricing: {
    [provider: string]: {
      input: number;
      output: number;
    };
  };
  limits?: {
    daily?: number;
    monthly?: number;
    /** Per-user daily cost limit */
    userDaily?: number;
  };
  /** Maximum number of per-user cost entries to retain (default: 10_000) */
  maxTrackedUsers?: number;
  onLimitExceeded?: (usage: UsageSummary) => void;
}

export interface UsageRecord {
  timestamp: number;
  agentId: string;
  model: string;
  provider: string;
  tokens: {
    prompt: number;
    completion: number;
    total: number;
  };
  cost: number;
  userId?: string;
}

export interface UsageSummary {
  requests: number;
  tokens: {
    prompt: number;
    completion: number;
    total: number;
  };
  cost: number;
  byProvider: Record<
    string,
    {
      requests: number;
      tokens: number;
      cost: number;
    }
  >;
  period: {
    start: number;
    end: number;
  };
}

function getProvider(model: string): string {
  return model.split("/")[0] || "unknown";
}

class CostTracker {
  private records: UsageRecord[] = [];
  private dailyTotal = 0;
  private monthlyTotal = 0;
  private userDailyTotals = new Map<string, number>();
  private maxTrackedUsers: number;
  private lastDayReset = Date.now();
  private lastMonthReset = Date.now();
  private resetInterval: ReturnType<typeof setInterval> | null = null;

  constructor(private config: CostConfig) {
    this.maxTrackedUsers = config.maxTrackedUsers ?? 10_000;
    this.startPeriodicReset();
  }

  isOverBudget(userId?: string): string | null {
    const dailyLimit = this.config.limits?.daily;
    if (dailyLimit && this.dailyTotal >= dailyLimit) {
      return "Daily cost limit exceeded";
    }

    const monthlyLimit = this.config.limits?.monthly;
    if (monthlyLimit && this.monthlyTotal >= monthlyLimit) {
      return "Monthly cost limit exceeded";
    }

    const userDailyLimit = this.config.limits?.userDaily;
    if (userDailyLimit && userId) {
      const userTotal = this.userDailyTotals.get(userId) ?? 0;
      if (userTotal >= userDailyLimit) {
        return "Per-user daily cost limit exceeded";
      }
    }

    return null;
  }

  track(
    agentId: string,
    model: string,
    response: AgentResponse,
    userId?: string,
  ): UsageRecord {
    if (!response.usage) {
      agentLogger.warn("No usage data in response, cannot track costs");
      return this.createEmptyRecord(agentId, model);
    }

    const provider = getProvider(model);
    const cost = this.calculateCost(
      provider,
      response.usage.promptTokens,
      response.usage.completionTokens,
    );

    const record: UsageRecord = {
      timestamp: Date.now(),
      agentId,
      model,
      provider,
      tokens: {
        prompt: response.usage.promptTokens,
        completion: response.usage.completionTokens,
        total: response.usage.totalTokens,
      },
      cost,
      userId,
    };

    this.records.push(record);
    this.dailyTotal += cost;
    this.monthlyTotal += cost;
    if (userId && this.maxTrackedUsers > 0) {
      // Keep tracking the current user even after the cap is reached by
      // evicting the oldest tracked user first. This preserves per-user
      // enforcement for active users without unbounded memory growth.
      if (
        !this.userDailyTotals.has(userId) &&
        this.userDailyTotals.size >= this.maxTrackedUsers
      ) {
        const oldestTrackedUser = this.userDailyTotals.keys().next().value;
        if (oldestTrackedUser !== undefined) {
          this.userDailyTotals.delete(oldestTrackedUser);
        }
      }

      this.userDailyTotals.set(
        userId,
        (this.userDailyTotals.get(userId) ?? 0) + cost,
      );
    }
    this.checkLimits(userId);

    return record;
  }

  private calculateCost(provider: string, inputTokens: number, outputTokens: number): number {
    const pricing = this.config.pricing[provider];
    if (!pricing) {
      agentLogger.warn(`No pricing configured for provider: ${provider}`);
      return 0;
    }

    return (inputTokens / 1_000_000) * pricing.input + (outputTokens / 1_000_000) * pricing.output;
  }

  getSummary(startTime?: number, endTime?: number): UsageSummary {
    const start = startTime ?? 0;
    const end = endTime ?? Date.now();

    const summary: UsageSummary = {
      requests: 0,
      tokens: { prompt: 0, completion: 0, total: 0 },
      cost: 0,
      byProvider: {},
      period: { start, end },
    };

    for (const record of this.records) {
      if (record.timestamp < start || record.timestamp > end) continue;

      summary.requests++;
      summary.tokens.prompt += record.tokens.prompt;
      summary.tokens.completion += record.tokens.completion;
      summary.tokens.total += record.tokens.total;
      summary.cost += record.cost;

      const providerStats = (summary.byProvider[record.provider] ??= {
        requests: 0,
        tokens: 0,
        cost: 0,
      });

      providerStats.requests++;
      providerStats.tokens += record.tokens.total;
      providerStats.cost += record.cost;
    }

    return summary;
  }

  getDailySummary(): UsageSummary {
    const now = Date.now();
    return this.getSummary(now - ONE_DAY_MS, now);
  }

  getMonthlySummary(): UsageSummary {
    const now = Date.now();
    return this.getSummary(now - THIRTY_DAYS_MS, now);
  }

  private checkLimits(userId?: string): void {
    const dailyLimit = this.config.limits?.daily;
    if (dailyLimit && this.dailyTotal >= dailyLimit) {
      this.config.onLimitExceeded?.(this.getDailySummary());
      return;
    }

    const monthlyLimit = this.config.limits?.monthly;
    if (monthlyLimit && this.monthlyTotal >= monthlyLimit) {
      this.config.onLimitExceeded?.(this.getMonthlySummary());
      return;
    }

    const userDailyLimit = this.config.limits?.userDaily;
    if (userDailyLimit && userId) {
      const userTotal = this.userDailyTotals.get(userId) ?? 0;
      if (userTotal >= userDailyLimit) {
        this.config.onLimitExceeded?.(this.getDailySummary());
      }
    }
  }

  private startPeriodicReset(): void {
    this.resetInterval = runOutsideRequests(() =>
      setInterval(() => {
        const now = Date.now();

        if (now - this.lastDayReset >= ONE_DAY_MS) {
          this.dailyTotal = 0;
          this.userDailyTotals.clear();
          this.lastDayReset = now;
        }

        if (now - this.lastMonthReset >= THIRTY_DAYS_MS) {
          this.monthlyTotal = 0;
          this.lastMonthReset = now;
        }
      }, RESET_CHECK_INTERVAL_MS)
    );
  }

  destroy(): void {
    if (this.resetInterval) {
      clearInterval(this.resetInterval);
      this.resetInterval = null;
    }

    this.clear();
  }

  private createEmptyRecord(agentId: string, model: string): UsageRecord {
    return {
      timestamp: Date.now(),
      agentId,
      model,
      provider: getProvider(model),
      tokens: { prompt: 0, completion: 0, total: 0 },
      cost: 0,
    };
  }

  getAllRecords(): UsageRecord[] {
    return [...this.records];
  }

  getTrackedUserCount(): number {
    return this.userDailyTotals.size;
  }

  clear(): void {
    this.records = [];
    this.dailyTotal = 0;
    this.monthlyTotal = 0;
    this.userDailyTotals.clear();
  }
}

export function createCostTracker(config: CostConfig): {
  track: (agentId: string, model: string, response: AgentResponse, userId?: string) => UsageRecord;
  isOverBudget: (userId?: string) => string | null;
  getSummary: (startTime?: number, endTime?: number) => UsageSummary;
  getDailySummary: () => UsageSummary;
  getMonthlySummary: () => UsageSummary;
  getAllRecords: () => UsageRecord[];
  getTrackedUserCount: () => number;
  clear: () => void;
  destroy: () => void;
} {
  const tracker = new CostTracker(config);

  return {
    track: tracker.track.bind(tracker),
    isOverBudget: tracker.isOverBudget.bind(tracker),
    getSummary: tracker.getSummary.bind(tracker),
    getDailySummary: tracker.getDailySummary.bind(tracker),
    getMonthlySummary: tracker.getMonthlySummary.bind(tracker),
    getAllRecords: tracker.getAllRecords.bind(tracker),
    getTrackedUserCount: tracker.getTrackedUserCount.bind(tracker),
    clear: tracker.clear.bind(tracker),
    destroy: tracker.destroy.bind(tracker),
  };
}

export function costTrackingMiddleware(
  config: CostConfig,
): AgentMiddleware & { destroy(): void } {
  const tracker = createCostTracker(config);

  const middleware = (async (context, next): Promise<AgentResponse> => {
    const userId = (context.data as { userId?: string } | undefined)?.userId;
    const budgetError = tracker.isOverBudget(userId);
    if (budgetError) {
      throw COST_LIMIT_EXCEEDED.create({
        detail: budgetError,
        context: { userId },
      });
    }

    const result = await next();
    tracker.track(
      context.agentId,
      context.model || "unknown",
      result,
      userId,
    );
    return result;
  }) as AgentMiddleware & { destroy(): void };

  middleware.destroy = () => {
    tracker.destroy();
  };

  return middleware;
}
