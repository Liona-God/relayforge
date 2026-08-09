import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/server.js";

test("creates an endpoint and accepts an idempotent delivery", async () => {
  const app = createApp({ config: { databasePath: ":memory:" } });
  try {
    const endpointResponse = await app.inject({
      method: "POST",
      url: "/v1/endpoints",
      payload: {
        url: "https://hooks.example.com/orders",
        secret: "a-secure-secret-with-more-than-16-characters",
      },
    });
    assert.equal(endpointResponse.statusCode, 201);
    const endpoint = endpointResponse.json().data as { id: string };

    const first = await app.inject({
      method: "POST",
      url: "/v1/deliveries",
      headers: { "idempotency-key": "request-1" },
      payload: {
        endpointId: endpoint.id,
        eventType: "order.created",
        payload: { orderId: "ord_123" },
      },
    });
    const replay = await app.inject({
      method: "POST",
      url: "/v1/deliveries",
      headers: { "idempotency-key": "request-1" },
      payload: {
        endpointId: endpoint.id,
        eventType: "order.created",
        payload: { orderId: "ord_123" },
      },
    });

    assert.equal(first.statusCode, 202);
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json().meta.idempotentReplay, true);
  } finally {
    await app.close();
  }
});
