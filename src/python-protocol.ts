import { RemoteCallError } from "./errors.ts";

export function parsePythonHelperResponse(
	alias: string,
	stdout: string,
	stderr: string,
	exitCode: number | null,
): unknown {
	const output = stdout.trim();
	const diagnostic = stderr.trim().slice(0, 2000);
	let envelope: { ok?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
	try {
		envelope = JSON.parse(output) as typeof envelope;
	} catch (error) {
		throw new RemoteCallError(
			"E_REMOTE_HELPER",
			`Python helper on ${alias} returned invalid output (exit ${exitCode}): ${output.slice(0, 2000)}${diagnostic ? `\nRemote stderr: ${diagnostic}` : ""}`,
			undefined,
			{ cause: error },
		);
	}
	if (envelope.ok === true && exitCode === 0) return envelope.result;
	const code = typeof envelope.error?.code === "string" ? envelope.error.code : "E_REMOTE_HELPER";
	const message = typeof envelope.error?.message === "string"
		? envelope.error.message
		: `Python helper on ${alias} failed with exit code ${exitCode}`;
	if (code === "E_EDIT") throw new Error(message);
	if (code === "E_REMOTE_FILE_CHANGED" || code === "E_REMOTE_METADATA" || code === "E_REMOTE_HELPER") {
		throw new RemoteCallError(code, message);
	}
	throw new RemoteCallError("E_REMOTE_HELPER", message);
}
