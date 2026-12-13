import { waitFor } from "./deadline.ts";
import type { SshConnection } from "./transport.ts";
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { RemoteCallError, unknownRemoteFileOutcome } from "./errors.ts";
import type { PythonFileRequest } from "./python-files.ts";
import { parsePythonHelperResponse } from "./python-protocol.ts";
import { shellQuote } from "./remote-path.ts";
import { PYTHON_HELPER_SOURCE } from "./remote-helper.ts";
import { HelperCache } from "./helper-cache.ts";
import { sftpUnlink, sftpWriteNewFile } from "./sftp.ts";

export class PythonRunner {
	private readonly cache: HelperCache;
	private cleaned = false;

	constructor(private readonly connection: SshConnection) {
		this.cache = new HelperCache(connection);
	}

	async run(request: PythonFileRequest, signal?: AbortSignal): Promise<unknown> {
		const python = this.connection.facts.python;
		if (!python) throw new RemoteCallError("E_REMOTE_HELPER", `Python 3 is not available for ${this.connection.facts.alias}`);
		if (!this.connection.isOpen) throw new RemoteCallError("E_CLOSED", `SSH connection is closed for ${this.connection.facts.alias}`);
		if (signal?.aborted) throw new Error("Operation aborted");
		const helperPath = await this.cache.prepare();
		if (signal?.aborted) throw new Error("Operation aborted");
		const cleanCache = helperPath && !this.cleaned;
		const payload = JSON.stringify(cleanCache ? { ...request, cleanCache: true } : request);
		if (cleanCache) this.cleaned = true;
		const stream = Buffer.byteLength(payload) <= 32768;
		const requestPath = stream ? "-" : posix.join("/tmp", `pi-remote-call-${process.pid}-${randomBytes(12).toString("hex")}.json`);
		let requestCreated = false;
		let remoteCleanup = false;
		try {
			if (!stream) {
				await sftpWriteNewFile(this.connection.sftp, requestPath, payload);
				requestCreated = true;
			}
			if (signal?.aborted) throw new Error("Operation aborted");
			const stdoutChunks: Buffer[] = [];
			const stderrChunks: Buffer[] = [];
			const helperCommand = helperPath
				? `${shellQuote(python.path)} ${shellQuote(helperPath)} ${shellQuote(requestPath)}`
				: `${shellQuote(python.path)} -c ${shellQuote(PYTHON_HELPER_SOURCE)} ${shellQuote(requestPath)}`;
			const command = stream ? helperCommand : `${helperCommand}; helper_status=$?; rm -f -- ${shellQuote(requestPath)}; exit "$helper_status"`;
			const { exitCode, missingExitStatus } = await this.connection.exec(command, this.connection.facts.home, {
				input: stream ? payload : undefined,
				onData: (data) => stdoutChunks.push(Buffer.from(data)),
				onStderr: (data) => stderrChunks.push(Buffer.from(data)),
				signal,
				allowMissingExitStatus: true,
				fileOperation: request.operation,
			});
			remoteCleanup = !missingExitStatus;
			try {
				return parsePythonHelperResponse(
					this.connection.facts.alias,
					Buffer.concat(stdoutChunks).toString("utf8"),
					Buffer.concat(stderrChunks).toString("utf8"),
					exitCode,
					missingExitStatus,
				);
			} catch (error) {
				const untrustworthy = error instanceof RemoteCallError
					&& (error.code === "E_DISCONNECTED" || (error.code === "E_REMOTE_HELPER" && /returned invalid output/.test(error.message)));
				if (request.operation !== "read" && untrustworthy) {
					throw unknownRemoteFileOutcome(this.connection.facts.alias, request.operation, error);
				}
				throw error;
			}
		} finally {
			// A dead SFTP channel may never acknowledge unlink. Cleanup must not
			// hide an interrupted mutation or turn its error into a hung request.
			if (requestCreated && !remoteCleanup && this.connection.isOpen) {
				await waitFor(sftpUnlink(this.connection.sftp, requestPath), AbortSignal.timeout(2000)).catch(() => undefined);
			}
		}
	}
}
