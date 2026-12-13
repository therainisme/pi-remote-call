import type { LineEnding } from "./normalize.ts";
export function splitWithEndings(text: string): { lines: string[]; endings: (LineEnding | undefined)[] } {
	const lines: string[] = [];
	const endings: (LineEnding | undefined)[] = [];
	let current = "";
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index]!;
		if (char === "\r") {
			const crlf = text[index + 1] === "\n";
			endings.push(crlf ? "\r\n" : "\r");
			lines.push(current);
			current = "";
			if (crlf) index += 1;
			continue;
		}
		if (char === "\n") {
			endings.push("\n");
			lines.push(current);
			current = "";
			continue;
		}
		current += char;
	}
	lines.push(current);
	endings.push(undefined);
	return { lines, endings };
}
