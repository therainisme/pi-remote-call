import { RemoteCallError, unknownRemoteFileOutcome } from "./errors.ts";

export function waitFor<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return pending;
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason);
		const done = () => signal.removeEventListener("abort", abort);
		signal.addEventListener("abort", abort, { once: true });
		pending.then(resolve, reject).then(done);
		if (signal.aborted) abort();
	});
}

export function validateNumber(name: string, value?: number) {
	if (value === undefined) return;
	const max = name === "timeout" ? 86400 : 2147483647;
	if (!Number.isInteger(value) || value < 1 || value > max) {
		throw new RangeError(name + " must be an integer from 1 to " + max);
	}
}

// The deadline spans connection, preparation and commit. Only the transport
// knows when the user's target can actually change.
const phases = new WeakMap<AbortSignal, () => void>();
export function markDispatched(signal?: AbortSignal) {
	if (signal) phases.get(signal)?.();
}

export async function commandDeadline<T>(seconds: number | undefined, parent: AbortSignal | undefined,
	run: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> {
	validateNumber("timeout", seconds);
	parent?.throwIfAborted();
	if (seconds === undefined) return run(parent);
	const controller = new AbortController();
	const active = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
	const timer = setTimeout(() => controller.abort(new RemoteCallError("E_TIMEOUT",
		"Command exceeded " + seconds + "s total deadline. If dispatched, inspect the result before retrying.")), seconds * 1000);
	try {
		return await waitFor(run(active), active);
	} finally {
		clearTimeout(timer);
	}
}
export async function fileDeadline<T>(host: string, operation: "read" | "edit" | "write", seconds: number | undefined,
	parent: AbortSignal | undefined, run: (signal: AbortSignal, mutating: () => void) => Promise<T>): Promise<T> {
	validateNumber("timeout", seconds);
	parent?.throwIfAborted();
	const timeout = seconds ?? 120;
	const controller = new AbortController();
	const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
	let started = false;
	const timer = setTimeout(() => controller.abort(new RemoteCallError("E_TIMEOUT", "File operation timed out after " + timeout + "s")), timeout * 1000);
	try {
		const mark = () => { started = true; };
		phases.set(signal, mark);
		return await waitFor(run(signal, mark), signal);
	} catch (error) {
		if (started && operation !== "read" && signal.aborted) throw unknownRemoteFileOutcome(host, operation, error);
		throw error;
	} finally {
		phases.delete(signal);
		clearTimeout(timer);
	}
}
