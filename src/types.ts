export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type DeliveryStatus =
  | "pending"
  | "processing"
  | "retry_scheduled"
  | "succeeded"
  | "dead_letter";

export interface Endpoint {
  id: string;
  url: string;
  active: boolean;
  createdAt: string;
}

export interface StoredEndpoint extends Endpoint {
  secret: string;
}

export interface Delivery {
  id: string;
  endpointId: string;
  eventType: string;
  payload: JsonValue;
  status: DeliveryStatus;
  attempts: number;
  idempotencyKey: string;
  nextAttemptAt: string;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnqueueResult {
  delivery: Delivery;
  created: boolean;
}

export interface RetryPolicy {
  maxAttempts: number;
  baseDelaySeconds: number;
  maxDelaySeconds: number;
}

export interface DispatchResult {
  deliveryId: string;
  outcome: "succeeded" | "retry_scheduled" | "dead_letter";
}
