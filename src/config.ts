import { ValidationError } from "./errors.js";

export interface AppConfig {
  port: number;
  databasePath: string;
  dispatchTimeoutMs: number;
  maxDeliveryAttempts: number;
  adminToken?: string;
}

function readPositiveInteger(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ValidationError(name + " must be a positive integer");
  }

  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    port: readPositiveInteger("PORT", env.PORT, 3000),
    databasePath: env.DATABASE_PATH || "./relayforge.db",
    dispatchTimeoutMs: readPositiveInteger(
      "DISPATCH_TIMEOUT_MS",
      env.DISPATCH_TIMEOUT_MS,
      5_000,
    ),
    maxDeliveryAttempts: readPositiveInteger(
      "MAX_DELIVERY_ATTEMPTS",
      env.MAX_DELIVERY_ATTEMPTS,
      6,
    ),
    ...(env.ADMIN_TOKEN ? { adminToken: env.ADMIN_TOKEN } : {}),
  };
}
