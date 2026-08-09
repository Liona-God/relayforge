import { createHmac } from "node:crypto";
import type { RelayRepository } from "./repository.js";
import type { Delivery, DispatchResult, RetryPolicy } from "./types.js";

export interface HttpClient {
  post(
    url: string,
    body: string,
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<{ status: number }>;
}

export class FetchHttpClient implements HttpClient {
  public async post(
    url: string,
    body: string,
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<{ status: number }> {
    const response = await fetch(url, {
      method: "POST",
      body,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status };
  }
}

export interface DeliveryWorkerOptions {
  repository: RelayRepository;
  httpClient?: HttpClient;
  now?: () => Date;
  timeoutMs?: number;
  retryPolicy?: RetryPolicy;
}

const defaultPolicy: RetryPolicy = {
  maxAttempts: 6,
  baseDelaySeconds: 5,
  maxDelaySeconds: 3_600,
};

export class DeliveryWorker {
  private readonly httpClient: HttpClient;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private readonly retryPolicy: RetryPolicy;

  public constructor(private readonly options: DeliveryWorkerOptions) {
    this.httpClient = options.httpClient || new FetchHttpClient();
    this.now = options.now || (() => new Date());
    this.timeoutMs = options.timeoutMs || 5_000;
    this.retryPolicy = options.retryPolicy || defaultPolicy;
  }

  public async processDue(limit = 25): Promise<DispatchResult[]> {
    const now = this.now();
    this.options.repository.recoverStaleProcessing(now, this.timeoutMs * 3);
    const deliveries = this.options.repository.claimDueDeliveries(now, limit);
    const results: DispatchResult[] = [];
    for (const delivery of deliveries) {
      results.push(await this.dispatch(delivery));
    }
    return results;
  }

  private async dispatch(delivery: Delivery): Promise<DispatchResult> {
    const endpoint = this.options.repository.getEndpoint(delivery.endpointId);
    if (!endpoint.active) {
      const result = this.options.repository.markFailed(
        delivery.id,
        "Endpoint is inactive",
        this.now(),
        { ...this.retryPolicy, maxAttempts: 1 },
      );
      return { deliveryId: delivery.id, outcome: result.status as "dead_letter" };
    }

    const body = JSON.stringify({
      id: delivery.id,
      event: delivery.eventType,
      occurredAt: delivery.createdAt,
      data: delivery.payload,
    });
    const signature = createHmac("sha256", endpoint.secret).update(body).digest("hex");
    try {
      const response = await this.httpClient.post(
        endpoint.url,
        body,
        {
          "content-type": "application/json",
          "user-agent": "relayforge/0.1",
          "x-relayforge-delivery": delivery.id,
          "x-relayforge-event": delivery.eventType,
          "x-relayforge-signature": "sha256=" + signature,
        },
        this.timeoutMs,
      );
      if (response.status >= 200 && response.status < 300) {
        this.options.repository.markSucceeded(delivery.id, this.now());
        return { deliveryId: delivery.id, outcome: "succeeded" };
      }
      return this.failure(delivery.id, "Endpoint returned HTTP " + response.status);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown dispatch error";
      return this.failure(delivery.id, message);
    }
  }

  private failure(deliveryId: string, reason: string): DispatchResult {
    const result = this.options.repository.markFailed(
      deliveryId,
      reason,
      this.now(),
      this.retryPolicy,
    );
    return {
      deliveryId,
      outcome: result.status === "dead_letter" ? "dead_letter" : "retry_scheduled",
    };
  }
}
