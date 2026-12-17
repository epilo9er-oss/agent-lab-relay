import type { DispatchRef, DispatchSender, SendOutcome } from "../dispatch";

/**
 * How the relay reaches each bot, by the registered target label.
 *
 * This is about connections only. Organisational roles (who is PM, who
 * reviews) live in the role table and the approval records, not here: a
 * bot keeps its connection when its role changes, and a label with no
 * connection is never sent to.
 *
 * - `webhook`: the relay calls the bot (Grok Bot, through its adapter).
 * - `signal`: the bot reads the public sequence itself (Muse, through
 *   GET /v1/muse/signal). Nothing is ever sent to it.
 *
 * Adding a bot means adding one label here and, for `webhook`, one adapter
 * that implements `DispatchSender`. Nothing else changes.
 */
export const BOT_CONNECTIONS = {
  Grok: "webhook",
  Muse: "signal",
} as const satisfies Record<string, "webhook" | "signal">;

/**
 * Sends each reference with the adapter registered for its target label.
 * A label that is not a `webhook` connection above, or has no adapter, is
 * refused (held), so nothing is sent to a bot whose route is not set up,
 * and one bot's adapter is never used for another label. `connections`
 * defaults to BOT_CONNECTIONS; tests pass their own table.
 */
export function routeByTarget(
  adapters: Readonly<Record<string, DispatchSender>>,
  connections: Readonly<Record<string, "webhook" | "signal">> = BOT_CONNECTIONS,
): DispatchSender {
  return {
    async send(ref: DispatchRef): Promise<SendOutcome> {
      const connection = Object.hasOwn(connections, ref.target) ? connections[ref.target] : undefined;
      const adapter = Object.hasOwn(adapters, ref.target) ? adapters[ref.target] : undefined;
      if (connection !== "webhook" || !adapter) return { kind: "refused", reason: "no_connection" };
      return adapter.send(ref);
    },
  };
}
