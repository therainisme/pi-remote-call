export type RemoteCallErrorCode =
	| "E_CONFIG"
	| "E_UNKNOWN_HOST"
	| "E_SSH_CONFIG"
	| "E_UNSUPPORTED_SSH_OPTION"
	| "E_HOST_KEY_UNKNOWN"
	| "E_HOST_KEY_CHANGED"
	| "E_AUTH"
	| "E_CONNECT"
	| "E_DISCONNECTED"
	| "E_REMOTE_HELPER"
	| "E_REMOTE_FILE_CHANGED"
	| "E_REMOTE_FILE_UNKNOWN"
	| "E_REMOTE_ENCODING"
	| "E_REMOTE_SIZE"
	| "E_TIMEOUT"
	| "E_REMOTE_METADATA"
	| "E_CLOSED"
	| "E_UNSUPPORTED_MODE"
	| "E_OPERATION";

export class RemoteCallError extends Error {
	readonly code: RemoteCallErrorCode;
	readonly hint?: string;
	readonly outcome?: "unknown";

	constructor(code: RemoteCallErrorCode, message: string, hint?: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "RemoteCallError";
		this.code = code;
		this.hint = hint;
		this.outcome = code === "E_REMOTE_FILE_UNKNOWN" ? "unknown" : undefined;
	}

	toString(): string {
		return `[${this.code}] ${this.message}${this.hint ? `\nFix: ${this.hint}` : ""}`;
	}
}

export function unknownRemoteFileOutcome(alias: string | undefined, operation: "write" | "edit", cause: unknown): RemoteCallError {
	if (cause instanceof RemoteCallError && cause.code === "E_REMOTE_FILE_UNKNOWN") return cause;
	const location = alias ? ` on ${alias}` : "";
	const detail = cause instanceof Error ? cause.message : String(cause);
	return new RemoteCallError(
		"E_REMOTE_FILE_UNKNOWN",
		`Remote ${operation}${location} did not produce a trustworthy result; its outcome is unknown`,
		`Inspect the target file before retrying. The operation was not replayed. Last error: ${detail}`,
		{ cause },
	);
}

export function asRemoteCallError(error: unknown, fallbackCode: RemoteCallErrorCode, prefix: string): RemoteCallError {
	if (error instanceof RemoteCallError) return error;
	const message = error instanceof Error ? error.message : String(error);
	return new RemoteCallError(fallbackCode, `${prefix}: ${message}`, undefined, { cause: error });
}

export function guideFailure(value: unknown): unknown {
	if (!(value instanceof Error) || value.name === "AbortError") return value;
	const mode = /require[s]? Python|requires text/i.test(value.message);
	const err = value instanceof RemoteCallError ? value : new RemoteCallError(mode ? "E_UNSUPPORTED_MODE" : "E_OPERATION", value.message, undefined, {cause:value});
	const hint = err.hint ?? (err.code === "E_REMOTE_FILE_CHANGED" ? "Re-read with anchors:true before editing." :
		mode ? "Use plain remote_read without optional modes." :
		/unknown|timeout|timed out|deadline|disconnect/i.test(err.message) ? "Inspect the remote result before retrying." :
		/edits\[/.test(err.message) ? "Read the matching lines and choose a unique range." :
		/^E_(HOST|AUTH|CONNECT|SSH)/.test(err.code) ? "Run remote_hosts diagnose for this alias." : "Check the operation arguments and remote state.");
	return new RemoteCallError(err.code,"[" + err.code + "] " + err.message + "\nNext: " + hint, hint, {cause:err});
}
