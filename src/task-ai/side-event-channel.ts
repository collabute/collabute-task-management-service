/**
 * Events a tool emits while it runs (createArtifact progress). The chat
 * stream merges them in as they happen instead of after the tool returns.
 */
export class SideEventChannel<T> {
  private queue: T[] = [];
  private wake: (() => void) | null = null;

  push(event: T): void {
    this.queue.push(event);
    this.wake?.();
    this.wake = null;
  }

  drain(): T[] {
    const events = this.queue;
    this.queue = [];
    return events;
  }

  waitForEvent(): Promise<void> {
    if (this.queue.length > 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.wake = resolve;
    });
  }
}

/** Yields `main`'s events with `side`'s in between; side events go first. */
export async function* mergeSideEvents<T>(
  main: AsyncIterable<T>,
  side: SideEventChannel<T>,
): AsyncGenerator<T> {
  const iterator = main[Symbol.asyncIterator]();
  let next = iterator.next();
  try {
    while (true) {
      const winner = await Promise.race([
        next.then((result) => ({ from: 'main' as const, result })),
        side.waitForEvent().then(() => ({ from: 'side' as const })),
      ]);
      yield* side.drain();
      if (winner.from === 'main') {
        if (winner.result.done) break;
        yield winner.result.value;
        next = iterator.next();
      }
    }
    yield* side.drain();
  } finally {
    await iterator.return?.();
  }
}
