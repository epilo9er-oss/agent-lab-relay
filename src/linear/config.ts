/**
 * Approved scope for the Linear intake.
 *
 * Every value here is registered ahead of time by whoever runs the relay.
 * The Worker has no public API for adding requests: anything not listed is
 * ignored, and nothing a comment says can widen the scope.
 */
export interface RegisteredRequest {
  /** Request ID written in the comment's first line, e.g. R-0000-0001. */
  requestId: string;
  /** Linear issue UUID the request comment must be posted on. */
  issueId: string;
  /** Reviewer named on the `target=` line. */
  target: string;
  /** The approved one-line question on the `question=` line. */
  question: string;
  /** ISO 8601 time after which the request is no longer accepted. */
  expiresAt: string;
  active: boolean;
}

export interface IntakeConfig {
  /** Webhook signing secret. Real values belong in Workers Secrets only. */
  signingSecret: string;
  /** The one Linear webhook (source) whose deliveries are accepted. */
  webhookId: string;
  /** The one Linear workspace (organization) accepted. */
  organizationId: string;
  /** Issue UUIDs where requests may be posted. */
  allowedIssueIds: readonly string[];
  requests: readonly RegisteredRequest[];
}

export const REQUEST_ID_PATTERN = /^R-\d{4}-\d{4}$/;

/**
 * Rejects a config that could not be matched safely, so a mistake in the
 * registration fails at startup instead of accepting the wrong comment.
 */
export function validateIntakeConfig(config: IntakeConfig): IntakeConfig {
  const problems: string[] = [];
  if (config.signingSecret.length < 16) problems.push("signingSecret is too short");
  if (!config.webhookId) problems.push("webhookId is empty");
  if (!config.organizationId) problems.push("organizationId is empty");
  const seen = new Set<string>();
  for (const req of config.requests) {
    const at = `request ${req.requestId}`;
    if (!REQUEST_ID_PATTERN.test(req.requestId)) problems.push(`${at}: bad request ID`);
    if (seen.has(req.requestId)) problems.push(`${at}: registered twice`);
    seen.add(req.requestId);
    if (!config.allowedIssueIds.includes(req.issueId)) problems.push(`${at}: issue is not allowed`);
    if (!req.target || /[\r\n]/.test(req.target)) problems.push(`${at}: target must be one line`);
    if (!req.question || /[\r\n]/.test(req.question)) problems.push(`${at}: question must be one line`);
    if (Number.isNaN(Date.parse(req.expiresAt))) problems.push(`${at}: expiresAt is not a date`);
  }
  if (problems.length > 0) throw new Error(`Invalid intake config: ${problems.join("; ")}`);
  return config;
}

/**
 * The exact comment text a registered request must have, after CRLF is
 * turned into LF. No other whitespace or character is changed.
 */
export function renderRequestComment(req: RegisteredRequest): string {
  return `[Agent Lab | review_request | ${req.requestId}]\ntarget=${req.target}\nquestion=${req.question}`;
}
