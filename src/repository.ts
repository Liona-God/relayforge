import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { NotFoundError, ValidationError } from "./errors.js";
import type {
  Delivery,
  DeliveryStatus,
  Endpoint,
  EnqueueResult,
  JsonValue,
  RetryPolicy,
  StoredEndpoint,
} from "./types.js";

interface EndpointRow {
  id: string;
  url: string;
  secret: string;
  active: number;
  created_at: string;
}

interface DeliveryRow {
  id: string;
  endpoint_id: string;
  event_type: string;
  payload: string;
  status: DeliveryStatus;
  attempts: number;
  idempotency_key: string;
  next_attempt_at: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

const schema = [
  "PRAGMA journal_mode = WAL;",
  "PRAGMA foreign_keys = ON;",
  "CREATE TABLE IF NOT EXISTS endpoints (",
  "  id TEXT PRIMARY KEY,",
  "  url TEXT NOT NULL,",
  "  secret TEXT NOT NULL,",
  "  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)),",
  "  created_at TEXT NOT NULL",
  ");",
  "CREATE TABLE IF NOT EXISTS deliveries (",
  "  id TEXT PRIMARY KEY,",
  "  endpoint_id TEXT NOT NULL REFERENCES endpoints(id),",
  "  event_type TEXT NOT NULL,",
  "  payload TEXT NOT NULL,",
  "  status TEXT NOT NULL CHECK(status IN ('pending', 'processing', 'retry_scheduled', 'succeeded', 'dead_letter')),",
  "  attempts INTEGER NOT NULL DEFAULT 0,",
  "  idempotency_key TEXT NOT NULL,",
  "  next_attempt_at TEXT NOT NULL,",
  "  last_error TEXT,",
  "  created_at TEXT NOT NULL,",
  "  updated_at TEXT NOT NULL,",
  "  UNIQUE(endpoint_id, idempotency_key)",
  ");",
  "CREATE INDEX IF NOT EXISTS deliveries_due_idx ON deliveries(status, next_attempt_at);",
].join("\n");

function asEndpoint(row: EndpointRow): Endpoint {
  return {
    id: row.id,
    url: row.url,
    active: row.active === 1,
    createdAt: row.created_at,
  };
}

function asStoredEndpoint(row: EndpointRow): StoredEndpoint {
  return { ...asEndpoint(row), secret: row.secret };
}

function asDelivery(row: DeliveryRow): Delivery {
  return {
    id: row.id,
    endpointId: row.endpoint_id,
    eventType: row.event_type,
    payload: JSON.parse(row.payload) as JsonValue,
    status: row.status,
    attempts: row.attempts,
    idempotencyKey: row.idempotency_key,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class RelayRepository {
  private readonly database: DatabaseSync;

  public constructor(databasePath = ":memory:") {
    this.database = new DatabaseSync(databasePath);
    this.database.exec(schema);
  }

  public close(): void {
    this.database.close();
  }

  public createEndpoint(input: { url: string; secret: string; now?: Date }): Endpoint {
    assertPublicWebhookUrl(input.url);
    if (input.secret.trim().length < 16) {
      throw new ValidationError("secret must contain at least 16 characters");
    }

    const id = randomUUID();
    const createdAt = (input.now || new Date()).toISOString();
    this.database
      .prepare(
        "INSERT INTO endpoints(id, url, secret, active, created_at) VALUES (?, ?, ?, 1, ?)",
      )
      .run(id, input.url, input.secret, createdAt);

    return {
      id,
      url: input.url,
      active: true,
      createdAt,
    };
  }

  public listEndpoints(): Endpoint[] {
    const rows = this.database
      .prepare("SELECT id, url, secret, active, created_at FROM endpoints ORDER BY created_at DESC")
      .all() as unknown as EndpointRow[];
    return rows.map(asEndpoint);
  }

  public getEndpoint(id: string): StoredEndpoint {
    const row = this.database
      .prepare("SELECT id, url, secret, active, created_at FROM endpoints WHERE id = ?")
      .get(id) as unknown as EndpointRow | undefined;
    if (!row) {
      throw new NotFoundError("Endpoint " + id + " was not found");
    }
    return asStoredEndpoint(row);
  }

  public enqueueDelivery(input: {
    endpointId: string;
    eventType: string;
    payload: JsonValue;
    idempotencyKey: string;
    now?: Date;
  }): EnqueueResult {
    this.getEndpoint(input.endpointId);
    if (!input.eventType.trim()) {
      throw new ValidationError("eventType is required");
    }
    if (!input.idempotencyKey.trim()) {
      throw new ValidationError("idempotencyKey is required");
    }

    const existing = this.database
      .prepare(
        "SELECT * FROM deliveries WHERE endpoint_id = ? AND idempotency_key = ?",
      )
      .get(input.endpointId, input.idempotencyKey) as unknown as DeliveryRow | undefined;
    if (existing) {
      return { delivery: asDelivery(existing), created: false };
    }

    const id = randomUUID();
    const now = (input.now || new Date()).toISOString();
    this.database
      .prepare(
        "INSERT INTO deliveries (id, endpoint_id, event_type, payload, status, attempts, idempotency_key, next_attempt_at, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, NULL, ?, ?)",
      )
      .run(
        id,
        input.endpointId,
        input.eventType,
        JSON.stringify(input.payload),
        input.idempotencyKey,
        now,
        now,
        now,
      );

    return { delivery: this.getDelivery(id), created: true };
  }

  public getDelivery(id: string): Delivery {
    const row = this.database
      .prepare("SELECT * FROM deliveries WHERE id = ?")
      .get(id) as unknown as DeliveryRow | undefined;
    if (!row) {
      throw new NotFoundError("Delivery " + id + " was not found");
    }
    return asDelivery(row);
  }

  public listDeliveries(limit = 100): Delivery[] {
    const safeLimit = Math.min(Math.max(limit, 1), 500);
    const rows = this.database
      .prepare("SELECT * FROM deliveries ORDER BY created_at DESC LIMIT ?")
      .all(safeLimit) as unknown as DeliveryRow[];
    return rows.map(asDelivery);
  }

  public recoverStaleProcessing(now: Date, visibilityTimeoutMs: number): number {
    const cutoff = new Date(now.getTime() - visibilityTimeoutMs).toISOString();
    const result = this.database
      .prepare(
        "UPDATE deliveries SET status = 'retry_scheduled', next_attempt_at = ?, updated_at = ? WHERE status = 'processing' AND updated_at < ?",
      )
      .run(now.toISOString(), now.toISOString(), cutoff);
    return Number(result.changes);
  }

  public claimDueDeliveries(now: Date, limit: number): Delivery[] {
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const nowValue = now.toISOString();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.database
        .prepare(
          "SELECT * FROM deliveries WHERE status IN ('pending', 'retry_scheduled') AND next_attempt_at <= ? ORDER BY next_attempt_at ASC LIMIT ?",
        )
        .all(nowValue, safeLimit) as unknown as DeliveryRow[];
      const claimedIds: string[] = [];
      const claim = this.database.prepare(
        "UPDATE deliveries SET status = 'processing', updated_at = ? WHERE id = ? AND status IN ('pending', 'retry_scheduled')",
      );
      for (const row of rows) {
        const result = claim.run(nowValue, row.id);
        if (Number(result.changes) === 1) {
          claimedIds.push(row.id);
        }
      }
      this.database.exec("COMMIT");
      return claimedIds.map((id) => this.getDelivery(id));
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  public markSucceeded(deliveryId: string, now: Date): Delivery {
    this.database
      .prepare(
        "UPDATE deliveries SET status = 'succeeded', attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE id = ? AND status = 'processing'",
      )
      .run(now.toISOString(), deliveryId);
    return this.getDelivery(deliveryId);
  }

  public markFailed(
    deliveryId: string,
    reason: string,
    now: Date,
    policy: RetryPolicy,
  ): Delivery {
    const delivery = this.getDelivery(deliveryId);
    if (delivery.status !== "processing") {
      throw new ValidationError("Only processing deliveries can be marked failed");
    }

    const attempts = delivery.attempts + 1;
    const timestamp = now.toISOString();
    if (attempts >= policy.maxAttempts) {
      this.database
        .prepare(
          "UPDATE deliveries SET status = 'dead_letter', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?",
        )
        .run(attempts, reason.slice(0, 1_000), timestamp, deliveryId);
      return this.getDelivery(deliveryId);
    }

    const delaySeconds = Math.min(
      policy.maxDelaySeconds,
      policy.baseDelaySeconds * 2 ** Math.max(0, attempts - 1),
    );
    const nextAttemptAt = new Date(now.getTime() + delaySeconds * 1_000).toISOString();
    this.database
      .prepare(
        "UPDATE deliveries SET status = 'retry_scheduled', attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?",
      )
      .run(attempts, nextAttemptAt, reason.slice(0, 1_000), timestamp, deliveryId);
    return this.getDelivery(deliveryId);
  }
}

function assertPublicWebhookUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ValidationError("url must be an absolute HTTP(S) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ValidationError("url must use HTTP or HTTPS");
  }

  const hostname = url.hostname.toLowerCase();
  const privateIpv4 =
    /^127\./.test(hostname) ||
    /^10\./.test(hostname) ||
    /^192\.168\./.test(hostname) ||
    /^169\.254\./.test(hostname) ||
    /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname);
  if (
    hostname === "localhost" ||
    hostname.endsWith(".local") ||
    hostname === "::1" ||
    privateIpv4
  ) {
    throw new ValidationError("url must not target a local or private network");
  }
}
