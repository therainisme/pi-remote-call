import type { SshConnection } from "./transport.ts";
import { RemoteCallError, unknownRemoteFileOutcome } from "./errors.ts";
import type { PythonFileRequest } from "./python-files.ts";
import { parsePythonHelperResponse } from "./python-protocol.ts";
import { shellQuote } from "./remote-path.ts";
import { PYTHON_HELPER_SOURCE } from "./remote-helper.ts";
import { HelperCache } from "./helper-cache.ts";

export class PythonRunner {
	private readonly cache: HelperCache;
	private cleaned = false;

	constructor(private readonly connection: SshConnection) {
		this.cache = new HelperCache(connection);
	}

	async run(request: PythonFileRequest, signal?: AbortSignal): Promise<unknown> {
		const { alias, python } = this.connection.facts;
		if (!python) throw new RemoteCallError("E_REMOTE_HELPER", "No Python on " + alias);
		if (!this.connection.isOpen) throw new RemoteCallError("E_CLOSED", "SSH closed for " + alias);
		signal?.throwIfAborted();
		const helper = await this.cache.prepare();
		signal?.throwIfAborted();
		const payload = JSON.stringify(helper && !this.cleaned ? { ...request, cleanCache: true } : request);
		if (helper) this.cleaned = true;
		const command = shellQuote(python.path) + " " + (helper ? shellQuote(helper) : "-c " + shellQuote(PYTHON_HELPER_SOURCE)) + " -";
		const stdout: Buffer[] = [], stderr: Buffer[] = [];
		let out = 0, err = 0, overflow = false;
		const stop = new AbortController();
		const collect = (diagnostic: boolean) => (part: Buffer) => {
			if (overflow) return;
			if (diagnostic ? (err += part.length) > 65536 : (out += part.length) > 16 * 1024 * 1024) {
				overflow = true;
				stop.abort();
				return;
			}
			(diagnostic ? stderr : stdout).push(Buffer.from(part));
		};
		// Dispatch tracking must remain on the original deadline signal.
		try {
			const status = await this.connection.exec(command, this.connection.facts.home, {
				input: payload, onData: collect(false), onStderr: collect(true), signal,
				stop: stop.signal, allowMissingExitStatus: true, fileOperation: request.operation,
			});
			if (overflow) throw new Error("Response too large");
			return parsePythonHelperResponse(alias, Buffer.concat(stdout).toString(), Buffer.concat(stderr).toString(), status.exitCode, status.missingExitStatus);
		} catch (error) {
			const failure = overflow ? new RemoteCallError("E_REMOTE_SIZE", "Helper response exceeded stdout/stderr limit") : error;
			if (request.operation !== "read" && (overflow || (error instanceof RemoteCallError &&
				(error.code === "E_DISCONNECTED" || /returned invalid output/.test(error.message))))) {
				throw unknownRemoteFileOutcome(alias, request.operation, failure);
			}
			throw failure;
		}
	}
}
