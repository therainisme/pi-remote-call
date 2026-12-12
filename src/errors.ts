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
	| "E_CLOSED";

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
