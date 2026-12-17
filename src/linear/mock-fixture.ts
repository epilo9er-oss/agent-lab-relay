import { validateIntakeConfig, type IntakeConfig } from "./config";

/**
 * Synthetic intake scope for local mock mode and tests.
 *
 * Every value is fake. The secret is not a credential, the UUIDs do not
 * exist in any Linear workspace, and the request is the example from the
 * design. A real deployment registers its own scope privately and never
 * uses this fixture.
 */
export const MOCK_ISSUE_ID = "00000000-0000-4000-8000-0000000000a1";
export const MOCK_OTHER_ALLOWED_ISSUE_ID = "00000000-0000-4000-8000-0000000000a2";

export const MOCK_INTAKE_CONFIG: IntakeConfig = validateIntakeConfig({
  signingSecret: "fake-linear-signing-secret-for-local-mock",
  webhookId: "00000000-0000-4000-8000-0000000000b1",
  organizationId: "00000000-0000-4000-8000-0000000000c1",
  allowedIssueIds: [MOCK_ISSUE_ID, MOCK_OTHER_ALLOWED_ISSUE_ID],
  requests: [
    {
      requestId: "R-0000-0001",
      issueId: MOCK_ISSUE_ID,
      target: "Grok",
      question: "Propose checks that color and sort order stay when only the price filter is reset.",
      // Far in the future so the local mock keeps working; real
      // registrations are short-lived. Tests that need expiry use a clock.
      expiresAt: "2099-12-31T23:59:00+09:00",
      active: true,
    },
    {
      requestId: "R-0000-0002",
      issueId: MOCK_ISSUE_ID,
      target: "Grok",
      question: "This request is registered but switched off.",
      expiresAt: "2099-12-31T23:59:00+09:00",
      active: false,
    },
  ],
});
