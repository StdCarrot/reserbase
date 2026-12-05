import { StableError } from "@reserbase/core";

import type { ReserbaseExtension } from "./extension-definition.js";

export type ExtensionPreCommitValidator = ReserbaseExtension[
  "preCommitValidators"
][number];

function timeout(name: string) {
  return new StableError(
    "EXTENSION_VALIDATION_TIMEOUT",
    `Extension validator ${name} exceeded its configured time limit.`,
  );
}

async function runValidator(
  validator: ExtensionPreCommitValidator,
  value: unknown,
) {
  const controller = new AbortController();
  const deadline = performance.now() + validator.timeoutMilliseconds;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      const error = timeout(validator.name);
      reject(error);
      controller.abort(error);
    }, validator.timeoutMilliseconds);
    timeoutId.unref?.();
  });
  try {
    await Promise.race([
      Promise.resolve().then(() => validator.validate(value, controller.signal)),
      expired,
    ]);
    if (performance.now() >= deadline) {
      const error = timeout(validator.name);
      controller.abort(error);
      throw error;
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function runExtensionPreCommitValidators(
  validators: readonly ExtensionPreCommitValidator[],
  value: unknown,
) {
  for (const validator of validators) {
    await runValidator(validator, value);
  }
}
