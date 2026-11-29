export class ExitMarkerFilter {
	private readonly marker: Buffer;
	private pending = Buffer.alloc(0);
	private completed = false;
	private code?: number;

	constructor(token: string) {
		this.marker = Buffer.from(`\n${token}:`, "utf8");
	}

	get status(): number | undefined {
		return this.code;
	}

	push(data: Buffer): Buffer {
		if (this.completed) return data;
		this.pending = this.pending.length === 0 ? Buffer.from(data) : Buffer.concat([this.pending, data]);
		const start = this.pending.indexOf(this.marker);
		if (start >= 0) {
			const before = this.pending.subarray(0, start);
			const remainder = this.pending.subarray(start);
			const newline = remainder.indexOf(0x0a, this.marker.length);
			if (newline >= 0) {
				const text = remainder.subarray(this.marker.length, newline).toString("ascii");
				if (/^[0-9]{1,3}$/.test(text) && Number(text) <= 255) {
					this.code = Number(text);
					this.completed = true;
					this.pending = Buffer.alloc(0);
					return Buffer.concat([before, remainder.subarray(newline + 1)]);
				}
			}
			if (remainder.length <= this.marker.length + 4) {
				this.pending = remainder;
				return Buffer.from(before);
			}
		}
		const maximum = Math.min(this.pending.length, this.marker.length - 1);
		let keep = 0;
		for (let length = 1; length <= maximum; length += 1) {
			if (this.pending.subarray(-length).equals(this.marker.subarray(0, length))) keep = length;
		}
		if (keep === 0) {
			const visible = this.pending;
			this.pending = Buffer.alloc(0);
			return visible;
		}
		const visible = this.pending.subarray(0, -keep);
		this.pending = this.pending.subarray(-keep);
		return Buffer.from(visible);
}

	finish(): Buffer {
		if (this.completed) return Buffer.alloc(0);
		const visible = this.pending;
		this.pending = Buffer.alloc(0);
		return visible;
	}
}
