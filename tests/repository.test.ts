import assert from "node:assert/strict";
import test from "node:test";
import { RelayRepository } from "../src/repository.js";

test("enqueues a delivery once for an idempotency key", () => {
  const repository = new RelayRepository();
  try {
    const endpoint = repository.createEndpoint({
      url: "https://hooks.example.com/orders",
      secret: "a-secure-secret-with-more-than-16-characters",
    });

    const first = repository.enqueueDelivery({
      endpointId: endpoint.id,
      eventType: "order.created",
      payload: { orderId: "ord_123" },
      idempotencyKey: "client-request-123",
    });
    const replay = repository.enqueueDelivery({
      endpointId: endpoint.id,
      eventType: "order.created",
      payload: { orderId: "ord_123" },
      idempotencyKey: "client-request-123",
    });

    assert.equal(first.created, true);
    assert.equal(replay.created, false);
    assert.equal(replay.delivery.id, first.delivery.id);
    assert.equal(repository.listDeliveries().length, 1);
  } finally {
    repository.close();
  }
});

test("rejects endpoints that point at private networks", () => {
  const repository = new RelayRepository();
  try {
    assert.throws(
      () =>
        repository.createEndpoint({
          url: "http://127.0.0.1:8080",
          secret: "a-secure-secret-with-more-than-16-characters",
        }),
      /local or private network/,
    );
  } finally {
    repository.close();
  }
});
