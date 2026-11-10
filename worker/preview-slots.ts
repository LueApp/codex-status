export class PreviewSlotError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Waiting {
  start: () => void;
  fail: (error: PreviewSlotError) => void;
}

// Hold a slot until the whole response is consumed, not just its headers. This
// keeps HTTP/2 asset bursts below the PC's open-response limit and leaves relay
// capacity for response reads, WebSockets, and the independent dashboard pool.
export class PreviewSlots {
  private active = new Map<string, ReturnType<typeof setTimeout>>();
  private waiting = new Set<Waiting>();

  constructor(
    private capacity = 8,
    private queueLimit = 128,
    private waitMs = 15000,
  ) {}

  acquire(expiresAt: number, signal: AbortSignal): Promise<string> {
    if (signal.aborted)
      return Promise.reject(new PreviewSlotError(499, 'Preview request cancelled.'));
    if (expiresAt <= Date.now())
      return Promise.reject(new PreviewSlotError(410, 'Preview expired.'));
    if (this.active.size < this.capacity) return Promise.resolve(this.allocate(expiresAt));
    if (this.waiting.size >= this.queueLimit)
      return Promise.reject(
        new PreviewSlotError(429, 'Too many queued preview requests for this PC.'),
      );
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        this.waiting.delete(waiter);
      };
      const waiter: Waiting = {
        start: () => {
          cleanup();
          if (signal.aborted) reject(new PreviewSlotError(499, 'Preview request cancelled.'));
          else if (expiresAt <= Date.now()) reject(new PreviewSlotError(410, 'Preview expired.'));
          else resolve(this.allocate(expiresAt));
        },
        fail: (error) => {
          cleanup();
          reject(error);
        },
      };
      const abort = () => waiter.fail(new PreviewSlotError(499, 'Preview request cancelled.'));
      const timer = setTimeout(
        () =>
          waiter.fail(
            new PreviewSlotError(503, 'The PC is busy loading previews. Try again shortly.'),
          ),
        Math.min(this.waitMs, expiresAt - Date.now()),
      );
      this.waiting.add(waiter);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  private allocate(expiresAt: number) {
    const token = crypto.randomUUID();
    this.active.set(
      token,
      setTimeout(() => this.release(token), expiresAt - Date.now()),
    );
    return token;
  }

  release(token: string) {
    const timer = this.active.get(token);
    if (!timer) return;
    clearTimeout(timer);
    this.active.delete(token);
    while (this.active.size < this.capacity && this.waiting.size)
      this.waiting.values().next().value!.start();
  }

  closeAll() {
    for (const waiter of this.waiting)
      waiter.fail(new PreviewSlotError(503, 'The preview PC disconnected.'));
    for (const timer of this.active.values()) clearTimeout(timer);
    this.active.clear();
  }
}
