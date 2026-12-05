import { existsSync } from "node:fs";
import { join } from "node:path";

/** The Python the lesson tests run: tests/.venv (browser-matched packages, see requirements.txt) if set up, else python3. */
const venv = join(import.meta.dir, ".venv/bin/python");
export const PYTHON = existsSync(venv) ? venv : "python3";
