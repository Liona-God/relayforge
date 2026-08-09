import assert from "node:assert/strict";
import test from "node:test";
import { DeliveryWorker, type HttpClient } from "../src/dispatcher.js";
import { RelayRepository } from "../src/repository.js";

test("signs and completes a successful webhook delivery", async () => {
  const repository = new RelayRepository();
  const now = new Date("2026-08-09T12:00:00.000Z");
  const observed: { headers?: Record<string, string>; body?: string } = {};
  const client: HttpClient = {
    async post(_url, body, headers) {
      observed.body = body;
      observed.headers = headers;
      return { status: 202 };
    },
  };
  try {
    const endpoint = repository.createEndpoint({
      url: "https://hooks.example.com/orders",
      secret: "a-secure-secret-with-more-than-16-characters",
      now,
    });
    const enqueued = repository.enqueueDelivery({
      endpointId: endpoint.id,
      eventType: "order.created",
      payload: { orderId: "ord_123" },
      idempotencyKey: "idempotency-123",
      now,
    });

    const worker = new DeliveryWorker({
      repository,
      httpClient: client,
      now: () => now,
    });
    const results = await worker.processDue();

    assert.deepEqual(results, [{ deliveryId: enqueued.delivery.id, outcome: "succeeded" }]);
    assert.equal(repository.getDelivery(enqueued.delivery.id).status, "succeeded");
    assert.match(observed.headers?.["x-relayforge-signature"] || "", /^sha256=/);
    assert.match(observed.body || "", /order\.created/);
  } finally {
    repository.close();
  }
});

test("backs off and eventually dead-letters failed deliveries", async () => {
  const repository = new RelayRepository();
  let now = new Date("2026-08-09T12:00:00.000Z");
  const client: HttpClient = {
    async post() {
      return { status: 503 };
    },
  };
  try {
    const endpoint = repository.createEndpoint({
      url: "https://hooks.example.com/orders",
      secret: "a-secure-secret-with-more-than-16-characters",
      now,
    });
    const enqueued = repository.enqueueDelivery({
      endpointId: endpoint.id,
      eventType: "order.created",
      payload: { orderId: "ord_123" },
      idempotencyKey: "idempotency-456",
      now,
    });
    const worker = new DeliveryWorker({
      repository,
      httpClient: client,
      now: () => now,
      retryPolicy: { maxAttempts: 2, baseDelaySeconds: 5, maxDelaySeconds: 5 },
    });

    assert.equal((await worker.processDue())[0]?.outcome, "retry_scheduled");
    now = new Date(now.getTime() + 5_000);
    assert.equal((await worker.processDue())[0]?.outcome, "dead_letter");
    const delivery = repository.getDelivery(enqueued.delivery.id);
    assert.equal(delivery.status, "dead_letter");
    assert.equal(delivery.attempts, 2);
  } finally {
    repository.close();
  }
});
