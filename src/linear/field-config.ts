import { validateIntakeConfig, type IntakeConfig, type RegisteredRequest } from "./config";
import { MOCK_INTAKE_CONFIG } from "./mock-fixture";

/**
 * Intake scope for the field-observe mode (AGE-31), read from Workers
 * Secrets only:
 *
 * - `LINEAR_WEBHOOK_SECRET`: the signing secret shown on the Linear webhook.
 * - `RELAY_INTAKE_SCOPE`: JSON with exactly these keys
 *   `{ webhookId, organizationId, allowedIssueIds: string[], requests: [
 *      { requestId, issueId, target, question, expiresAt, active } ] }`.
 *
 * Nothing here falls back to the local mock fixture or to a default. A
 * missing, malformed, or invalid value makes the whole scope unusable, and
 * the Worker then refuses deliveries (503) before reading their body. The
 * problems list names only which check failed, never a value.
 */
export type FieldConfigResult =
  | { ok: true; config: IntakeConfig }
  | { ok: false; problems: string[] };

export interface FieldSecrets {
  LINEAR_WEBHOOK_SECRET?: unknown;
  RELAY_INTAKE_SCOPE?: unknown;
}

const SCOPE_KEYS = ["allowedIssueIds", "organizationId", "requests", "webhookId"];
const REQUEST_KEYS = ["active", "expiresAt", "issueId", "question", "requestId", "target"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value).sort();
  return own.length === keys.length && own.every((k, i) => k === keys[i]);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value === value.trim();
}

/** The registration must not reuse any value of the synthetic fixture. */
function reusesMockFixture(config: IntakeConfig): boolean {
  const mockIssues = new Set(MOCK_INTAKE_CONFIG.allowedIssueIds);
  return (
    config.signingSecret === MOCK_INTAKE_CONFIG.signingSecret ||
    config.webhookId === MOCK_INTAKE_CONFIG.webhookId ||
    config.organizationId === MOCK_INTAKE_CONFIG.organizationId ||
    config.allowedIssueIds.some((id) => mockIssues.has(id))
  );
}

export function loadFieldIntakeConfig(secrets: FieldSecrets): FieldConfigResult {
  const secret = secrets.LINEAR_WEBHOOK_SECRET;
  const rawScope = secrets.RELAY_INTAKE_SCOPE;
  const problems: string[] = [];
  if (typeof secret !== "string" || secret === "") problems.push("LINEAR_WEBHOOK_SECRET is missing");
  if (typeof rawScope !== "string" || rawScope === "") problems.push("RELAY_INTAKE_SCOPE is missing");
  if (problems.length > 0) return { ok: false, problems };

  let scope: unknown;
  try {
    scope = JSON.parse(rawScope as string);
  } catch {
    return { ok: false, problems: ["RELAY_INTAKE_SCOPE is not JSON"] };
  }
  if (!isRecord(scope) || !hasExactKeys(scope, SCOPE_KEYS)) {
    return { ok: false, problems: ["RELAY_INTAKE_SCOPE must have exactly webhookId, organizationId, allowedIssueIds, requests"] };
  }
  const { webhookId, organizationId, allowedIssueIds, requests } = scope;
  if (!isNonEmptyString(webhookId)) problems.push("webhookId must be a non-empty string");
  if (!isNonEmptyString(organizationId)) problems.push("organizationId must be a non-empty string");
  if (
    !Array.isArray(allowedIssueIds) ||
    allowedIssueIds.length === 0 ||
    !allowedIssueIds.every(isNonEmptyString) ||
    new Set(allowedIssueIds).size !== allowedIssueIds.length
  ) {
    problems.push("allowedIssueIds must be a non-empty list of distinct strings");
  }
  if (!Array.isArray(requests) || requests.length === 0) {
    problems.push("requests must be a non-empty list");
  } else {
    requests.forEach((r, i) => {
      const at = `requests[${i}]`;
      if (!isRecord(r) || !hasExactKeys(r, REQUEST_KEYS)) {
        problems.push(`${at} must have exactly requestId, issueId, target, question, expiresAt, active`);
        return;
      }
      for (const key of ["requestId", "issueId", "target", "question", "expiresAt"] as const) {
        if (!isNonEmptyString(r[key])) problems.push(`${at}.${key} must be a non-empty string`);
      }
      if (typeof r.active !== "boolean") problems.push(`${at}.active must be true or false`);
      // An expiry must name its time zone, so it cannot be read in the
      // Worker's zone by accident.
      if (typeof r.expiresAt === "string" && !/(Z|[+-]\d{2}:\d{2})$/.test(r.expiresAt)) {
        problems.push(`${at}.expiresAt must end in Z or a UTC offset`);
      }
    });
  }
  if (problems.length > 0) return { ok: false, problems };

  const config: IntakeConfig = {
    signingSecret: secret as string,
    webhookId: webhookId as string,
    organizationId: organizationId as string,
    allowedIssueIds: [...(allowedIssueIds as string[])],
    requests: (requests as Record<string, unknown>[]).map(
      (r): RegisteredRequest => ({
        requestId: r.requestId as string,
        issueId: r.issueId as string,
        target: r.target as string,
        question: r.question as string,
        expiresAt: r.expiresAt as string,
        active: r.active as boolean,
      }),
    ),
  };
  if (reusesMockFixture(config)) return { ok: false, problems: ["scope reuses a value of the local mock fixture"] };
  try {
    validateIntakeConfig(config);
  } catch (err) {
    // validateIntakeConfig names request IDs, not secret values.
    return { ok: false, problems: [err instanceof Error ? err.message : "invalid intake config"] };
  }
  return { ok: true, config };
}
