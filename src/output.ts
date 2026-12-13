import type { BashOperations } from "@earendil-works/pi-coding-agent";

// Bound both ends even when a process produces an unterminated line.
export function headTail(ops: BashOperations): BashOperations {
	return { async exec(command, cwd, options) {
		const cap = 20 * 1024;
		let head = Buffer.alloc(0), tail = Buffer.alloc(0), size = 0;
		try {
			return await ops.exec(command,cwd,{...options, onData(chunk) {
				size += chunk.length;
				const take = Math.min(cap-head.length,chunk.length);
				if (take) head = Buffer.concat([head,chunk.subarray(0,take)]);
				if (take < chunk.length) tail = Buffer.concat([tail,chunk.subarray(take)]).subarray(-cap);
			}});
		} finally {
			const all = Buffer.concat([head,tail]);
			const lines = all.toString().split("\n");
			if (size === all.length && lines.length <= 2000) options.onData(all);
			else {
				const a = head.toString().split("\n").slice(0,20).join("\n");
				const b = (size === all.length ? lines : tail.toString().split("\n")).slice(-80).join("\n");
				options.onData(Buffer.from(a + "\n[Middle omitted; " + size + " bytes total]\n" + b));
			}
		}
	} };
}
