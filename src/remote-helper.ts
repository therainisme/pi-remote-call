import { readFileSync } from "node:fs";

export const PYTHON_HELPER_SOURCE = readFileSync(new URL("./remote_helper.py", import.meta.url), "utf8");
