const DESTINATION_CONCURRENCY = 8;
const MAXIMUM_DESTINATION_MILLISECONDS = 10_000;

export interface DeliveryHandlerOptions {
  readonly signal?: AbortSignal;
  readonly deadlineAt?: string;
}

export async function dispatchDestinationBatches<T>(
  items: readonly T[],
  options: DeliveryHandlerOptions | undefined,
  run: (item: T, deadlineAt?: number) => Promise<void>,
) {
  const deadline = options?.deadlineAt === undefined ? undefined : Date.parse(options.deadlineAt);
  if (deadline !== undefined && !Number.isFinite(deadline)) throw new TypeError("Delivery deadline is invalid.");
  const groups = Math.ceil(items.length / DESTINATION_CONCURRENCY);
  const interval = deadline === undefined ? undefined : Math.min(
    MAXIMUM_DESTINATION_MILLISECONDS,
    Math.max(1, Math.floor((deadline - Date.now()) / (groups + 1))),
  );
  let failure: PromiseRejectedResult | undefined;
  for (let index = 0; index < items.length && options?.signal?.aborted !== true; index += DESTINATION_CONCURRENCY) {
    const group = items.slice(index, index + DESTINATION_CONCURRENCY);
    const slotDeadline = interval === undefined ? undefined : Math.min(Date.now() + interval, deadline!);
    const settled = await Promise.allSettled(group.map((item) => run(item, slotDeadline)));
    failure ??= settled.find((result) => result.status === "rejected");
  }
  if (failure !== undefined) throw failure.reason;
}

export async function withDestinationDeadline<T>(
  deadlineAt: number | undefined,
  parent: AbortSignal | undefined,
  error: (aborted: boolean) => Error,
  run: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parent?.aborted === true) throw error(true);
  if (deadlineAt === undefined) return run(parent);
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw error(false);
  const controller = new AbortController();
  const signal = parent === undefined ? controller.signal : AbortSignal.any([parent, controller.signal]);
  let abort: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(error(parent?.aborted === true));
    signal.addEventListener("abort", abort, { once: true });
  });
  const timer = setTimeout(() => controller.abort(), remaining);
  try {
    return await Promise.race([run(signal), aborted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort!);
  }
}
