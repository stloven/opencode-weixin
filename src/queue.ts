/**
 * Runs async work one at a time. Used to serialize state file writes and
 * per-session WeChat turns.
 */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve()

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work, work)
    this.tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}

export class KeyedQueue {
  private readonly queues = new Map<string, SerialQueue>()

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    let queue = this.queues.get(key)
    if (!queue) {
      queue = new SerialQueue()
      this.queues.set(key, queue)
    }
    return queue.run(work)
  }
}
