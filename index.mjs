// Entry point GitHub runs (action.yml: runs.main). The logic is in main.mjs.
import { appendFile, readFile } from "node:fs/promises";

import { run } from "./main.mjs";

const code = await run({
  env: process.env,
  fetch: (url, init) => fetch(url, init),
  log: (line) => console.log(line),
  readFile: (path) => readFile(path, "utf8"),
  appendFile: (path, data) => appendFile(path, data, "utf8"),
});
process.exitCode = code;
