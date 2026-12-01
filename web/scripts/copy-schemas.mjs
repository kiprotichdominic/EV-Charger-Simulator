// Refresh src/schemas from the Python `ocpp` package, so both simulators validate against the same files.
// Usage: npm run schemas [-- /path/to/site-packages/ocpp]
// Without a path it asks the repo's .venv (or python3) where the package is.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const web = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const venvPython = resolve(web, "../.venv/bin/python");

let pkg = process.argv[2];
if (!pkg) {
  const python = existsSync(venvPython) ? venvPython : "python3";
  pkg = execFileSync(python, ["-c", "import ocpp, os; print(os.path.dirname(ocpp.__file__))"], { encoding: "utf8" }).trim();
}

for (const version of ["v16", "v201", "v21"]) {
  const from = join(pkg, version, "schemas");
  const to = join(web, "src", "schemas", version);
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true });
  console.log(`${version}: ${readdirSync(to).length} schemas from ${from}`);
}
