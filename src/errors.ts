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
	| "E_REMOTE_METADATA"
	| "E_CLOSED";

export class RemoteCallError extends Error {
	readonly code: RemoteCallErrorCode;
	readonly hint?: string;

	constructor(code: RemoteCallErrorCode, message: string, hint?: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "RemoteCallError";
		this.code = code;
		this.hint = hint;
	}

	toString(): string {
		return `[${this.code}] ${this.message}${this.hint ? `\nFix: ${this.hint}` : ""}`;
	}
}

export function asRemoteCallError(error: unknown, fallbackCode: RemoteCallErrorCode, prefix: string): RemoteCallError {
	if (error instanceof RemoteCallError) return error;
	const message = error instanceof Error ? error.message : String(error);
	return new RemoteCallError(fallbackCode, `${prefix}: ${message}`, undefined, { cause: error });
}
