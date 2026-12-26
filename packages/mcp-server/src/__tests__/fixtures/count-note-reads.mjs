/**
 * Preloaded into the real server (`node --import`): appends the path of every
 * note the process opens to the file named by CTX_TEST_READ_LOG.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const log = process.env.CTX_TEST_READ_LOG;
const { appendFileSync } = fs;

function watch(target, method) {
  const real = target[method];
  target[method] = function (path, ...rest) {
    if (typeof path === "string" && path.endsWith(".md")) appendFileSync(log, `${path}\n`);
    return real.call(this, path, ...rest);
  };
}
for (const method of ["readFile", "open"]) watch(fs.promises, method);
for (const method of ["readFile", "open", "readFileSync", "openSync", "createReadStream"]) watch(fs, method);
syncBuiltinESMExports();
