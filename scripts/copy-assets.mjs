import { copyFile, mkdir } from "node:fs/promises";

await mkdir(new URL("../dist/src/", import.meta.url), { recursive: true });
await copyFile(
	new URL("../src/remote_helper.py", import.meta.url),
	new URL("../dist/src/remote_helper.py", import.meta.url),
);
await mkdir(new URL("../dist/src/vendor/hashline/", import.meta.url), { recursive: true });
await copyFile(
	new URL("../src/vendor/hashline/anchor-table.json", import.meta.url),
	new URL("../dist/src/vendor/hashline/anchor-table.json", import.meta.url),
);
