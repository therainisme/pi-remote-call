// Per-alias FIFO admission. Cancellation removes a waiter, never a running slot.
export class Slots {
	private running = 0;
	private readonly queue = new Set<() => void>();
	constructor(private limit: number) {}
	resize(limit:number) {
		this.limit = limit;
		while (this.running < limit && this.queue.size) {
			const wake = this.queue.values().next().value!;
			this.queue.delete(wake);
			this.running++;
			wake();
		}
	}

	async run<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
		signal?.throwIfAborted();
		if (this.running < this.limit) this.running++;
		else await new Promise<void>((resolve, reject) => {
			const wake = () => {
				signal?.removeEventListener("abort", abort);
				resolve();
			};
			const abort = () => {
				this.queue.delete(wake);
				reject(signal!.reason);
			};
			this.queue.add(wake);
			signal?.addEventListener("abort", abort, { once: true });
		});
		try {
			signal?.throwIfAborted();
			return await work();
		} finally {
			const next = this.queue.values().next().value;
			if (next && this.running <= this.limit) {
				this.queue.delete(next);
				next();
			} else this.running--;
		}
	}
}
