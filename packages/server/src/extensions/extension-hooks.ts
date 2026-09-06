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
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => reject(timeout(validator.name)), (
      validator.timeoutMilliseconds
    ));
    timeoutId.unref?.();
  });
  try {
    await Promise.race([
      Promise.resolve().then(() => validator.validate(value)),
      expired,
    ]);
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
