import type { OperationScope, OutboxReplayAuthorizer, OutboxStore } from "@reserbase/core";

export function createDeadLetterReplayService(config: Readonly<{
  authorize: OutboxReplayAuthorizer;
  outboxStore: OutboxStore;
}>) {
  if (typeof config !== "object" || config === null || typeof config.authorize !== "function" || typeof config.outboxStore?.replayDeadLetter !== "function") {
    throw new TypeError("Dead-letter replay configuration is invalid.");
  }
  return Object.freeze({
    replay(scope: OperationScope, eventId: string) {
      return config.outboxStore.replayDeadLetter(scope, eventId, config.authorize);
    },
  });
}
