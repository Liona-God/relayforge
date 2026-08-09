import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import { loadConfig, type AppConfig } from "./config.js";
import {
  DeliveryWorker,
  type DeliveryWorkerOptions,
  type HttpClient,
} from "./dispatcher.js";
import { NotFoundError, UnauthorizedError, ValidationError } from "./errors.js";
import { RelayRepository } from "./repository.js";
import type { JsonValue } from "./types.js";

export interface CreateAppOptions {
  config?: Partial<AppConfig>;
  repository?: RelayRepository;
  httpClient?: HttpClient;
  now?: () => Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

function requestBody(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ValidationError("Request body must be a JSON object");
  }
  return value;
}

function requiredString(
  body: Record<string, unknown>,
  field: string,
  maxLength = 2_000,
): string {
  const value = body[field];
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength) {
    throw new ValidationError(field + " must be a non-empty string");
  }
  return value.trim();
}

function hasJsonValue(body: Record<string, unknown>, field: string): JsonValue {
  if (!Object.hasOwn(body, field)) {
    throw new ValidationError(field + " is required");
  }
  return body[field] as JsonValue;
}

export function createApp(options: CreateAppOptions = {}): FastifyInstance {
  const baseConfig = loadConfig();
  const config: AppConfig = { ...baseConfig, ...options.config };
  const repository = options.repository || new RelayRepository(config.databasePath);
  const workerOptions: DeliveryWorkerOptions = {
    repository,
    timeoutMs: config.dispatchTimeoutMs,
    retryPolicy: {
      maxAttempts: config.maxDeliveryAttempts,
      baseDelaySeconds: 5,
      maxDelaySeconds: 3_600,
    },
  };
  if (options.httpClient !== undefined) {
    workerOptions.httpClient = options.httpClient;
  }
  if (options.now !== undefined) {
    workerOptions.now = options.now;
  }
  const worker = new DeliveryWorker(workerOptions);
  const app = Fastify({
    logger: true,
    bodyLimit: 1_048_576,
    requestIdHeader: "x-request-id",
    genReqId: () => randomUUID(),
  });

  app.addHook("onClose", () => {
    if (!options.repository) {
      repository.close();
    }
  });

  app.get("/healthz", async () => ({ status: "ok" }));

  app.get("/v1/endpoints", async () => ({ data: repository.listEndpoints() }));

  app.post("/v1/endpoints", async (request, reply) => {
    const body = requestBody(request.body);
    const endpoint = repository.createEndpoint({
      url: requiredString(body, "url"),
      secret: requiredString(body, "secret"),
      now: options.now ? options.now() : new Date(),
    });
    return reply.status(201).send({ data: endpoint });
  });

  app.get("/v1/deliveries", async () => ({ data: repository.listDeliveries() }));

  app.get("/v1/deliveries/:deliveryId", async (request) => {
    const params = request.params as { deliveryId?: string };
    if (!params.deliveryId) {
      throw new ValidationError("deliveryId is required");
    }
    return { data: repository.getDelivery(params.deliveryId) };
  });

  app.post("/v1/deliveries", async (request, reply) => {
    const body = requestBody(request.body);
    const idempotencyKey =
      singleHeader(request.headers["idempotency-key"]) ||
      (typeof body.idempotencyKey === "string" ? body.idempotencyKey : "");
    const result = repository.enqueueDelivery({
      endpointId: requiredString(body, "endpointId", 100),
      eventType: requiredString(body, "eventType", 200),
      payload: hasJsonValue(body, "payload"),
      idempotencyKey: idempotencyKey.trim(),
      now: options.now ? options.now() : new Date(),
    });
    return reply.status(result.created ? 202 : 200).send({
      data: result.delivery,
      meta: { idempotentReplay: !result.created },
    });
  });

  app.post("/v1/workers/dispatch", async (request) => {
    if (config.adminToken) {
      const token = singleHeader(request.headers["x-admin-token"]);
      if (token !== config.adminToken) {
        throw new UnauthorizedError();
      }
    }
    const body = request.body === undefined ? {} : requestBody(request.body);
    const limitValue = body.limit;
    if (
      limitValue !== undefined &&
      (typeof limitValue !== "number" ||
        !Number.isInteger(limitValue) ||
        limitValue < 1 ||
        limitValue > 100)
    ) {
      throw new ValidationError("limit must be an integer between 1 and 100");
    }
    const results = await worker.processDue(typeof limitValue === "number" ? limitValue : 25);
    return { data: results, meta: { processed: results.length } };
  });

  app.setErrorHandler((error, request, reply) => {
    const appError = error instanceof Error ? error : new Error("Unknown application error");
    const statusCode =
      appError instanceof ValidationError
        ? 400
        : appError instanceof UnauthorizedError
          ? 401
          : appError instanceof NotFoundError
            ? 404
            : 500;
    if (statusCode === 500) {
      request.log.error({ err: error }, "Unhandled request error");
    }
    void reply.status(statusCode).send({
      error: {
          code:
          statusCode === 500
            ? "internal_error"
            : appError.name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase(),
        message: statusCode === 500 ? "Internal server error" : appError.message,
      },
    });
  });

  return app;
}

async function start(): Promise<void> {
  const config = loadConfig();
  const app = createApp({ config });
  await app.listen({ port: config.port, host: "0.0.0.0" });
}

const invokedFile = process.argv[1];
if (invokedFile && import.meta.url === pathToFileURL(invokedFile).href) {
  void start();
}
