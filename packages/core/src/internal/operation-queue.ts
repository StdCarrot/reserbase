const operationTails = new WeakMap<object, Promise<void>>();

export function runExclusiveOperation<T>(
  owner: object,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = operationTails.get(owner) ?? Promise.resolve();
  const current = previous.then(operation);
  const tail = current.then(
    () => undefined,
    () => undefined,
  );
  operationTails.set(owner, tail);
  return current.finally(() => {
    if (operationTails.get(owner) === tail) {
      operationTails.delete(owner);
    }
  });
}
