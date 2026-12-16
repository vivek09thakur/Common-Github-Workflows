// Finds every Python and Node project under a root folder and installs all of their
// dependencies into one shared .venv and one shared node_modules at that root.
//
//   node scripts/setup-deps.mjs            # install (or update) both
//   ROOT=../apps node scripts/setup-deps.mjs
//   VERIFY_ONLY=true node scripts/setup-deps.mjs   # only run pip check / npm ls
//   DRY_RUN=true node scripts/setup-deps.mjs       # report what would be installed
//   SKIP_PYTHON=true | SKIP_NODE=true | FAIL_ON_CONFLICT=true | PYTHON=path/to/python
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const flag = (name) => /^(1|true|yes)$/i.test(process.env[name] || "");
const root = path.resolve(process.env.ROOT || ".");
const dryRun = flag("DRY_RUN");
const verifyOnly = flag("VERIFY_ONLY");
const skipPython = flag("SKIP_PYTHON");
const skipNode = flag("SKIP_NODE");
const failOnConflict = flag("FAIL_ON_CONFLICT");
const isWin = process.platform === "win32";

const VENV = path.join(root, ".venv");
const VENV_PY = isWin ? path.join(VENV, "Scripts", "python.exe") : path.join(VENV, "bin", "python");
const NODE_MODULES = path.join(root, "node_modules");

const IGNORED_DIRS = new Set([
  "node_modules", ".venv", "venv", "env", ".env", ".git", ".github", ".expo", ".next", ".nuxt", ".svelte-kit",
  "android", "ios", "dist", "build", "out", "coverage", "__pycache__", ".tox", ".nox", ".mypy_cache",
  ".pytest_cache", ".ruff_cache", "site-packages", ".wrangler", ".gradle", "Pods", "vendor", ".shared-workflow",
  "python_modules", ".cache", ".turbo",
]);
const PY_FILES = /^(requirements[\w.-]*\.txt|pyproject\.toml|Pipfile|setup\.py)$/;

const notes = [];
const conflicts = [];
const warn = (msg) => {
  notes.push(msg);
  console.log(`warning: ${msg}`);
  if (process.env.GITHUB_ACTIONS) console.log(`::warning::${msg}`);
};
const rel = (p) => path.relative(root, p).split(path.sep).join("/") || ".";

// ---------- discovery ----------

function walk(dir, found) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) walk(full, found);
    } else if (entry.name === "package.json") {
      found.node.push(full);
    } else if (PY_FILES.test(entry.name)) {
      found.python.push(full);
    }
  }
  return found;
}

const found = walk(root, { python: [], node: [] });
found.python.sort();
found.node.sort();

// ---------- python ----------

// Minimal TOML helpers: enough for [project].dependencies and [packages] in a Pipfile.
function tomlSection(text, header) {
  const re = new RegExp(`^\\[${header.replace(/\./g, "\\.")}\\]\\s*$`, "m");
  const start = text.search(re);
  if (start < 0) return null;
  const rest = text.slice(start).split("\n").slice(1);
  const end = rest.findIndex((l) => /^\s*\[/.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

function tomlStringArray(section, key) {
  const m = section && section.match(new RegExp(`^\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, "m"));
  if (!m) return null;
  return [...m[1].matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((x) => (x[1] ?? x[2]).trim()).filter(Boolean);
}

function pipfilePackages(text) {
  const specs = [];
  for (const header of ["packages", "dev-packages"]) {
    const section = tomlSection(text, header);
    if (!section) continue;
    for (const line of section.split("\n")) {
      const m = line.match(/^\s*("?)([\w.\-\[\]]+)\1\s*=\s*(.+?)\s*$/);
      if (!m || m[2].startsWith("#")) continue;
      const name = m[2];
      let value = m[3];
      if (value.startsWith("{")) {
        const v = value.match(/version\s*=\s*"([^"]*)"/);
        if (!v) {
          warn(`Pipfile: skipped ${name} (only version pins are supported)`);
          continue;
        }
        value = `"${v[1]}"`;
      }
      const version = value.replace(/^["']|["']$/g, "");
      specs.push(version === "*" || !version ? name : `${name}${version}`);
    }
  }
  return specs;
}

// Turn the discovered Python manifests into a single set of pip arguments so one
// resolver run sees everything at once.
function pipArgs() {
  const args = [];
  const seen = new Set();
  const editable = (dir) => {
    if (!seen.has(dir)) {
      seen.add(dir);
      args.push("-e", dir);
    }
  };
  for (const file of found.python) {
    const name = path.basename(file);
    const dir = path.dirname(file);
    const text = readFileSync(file, "utf8");
    if (name.startsWith("requirements")) {
      args.push("-r", file);
    } else if (name === "setup.py") {
      editable(dir);
    } else if (name === "Pipfile") {
      args.push(...pipfilePackages(text));
    } else if (name === "pyproject.toml") {
      const project = tomlSection(text, "project");
      const deps = tomlStringArray(project, "dependencies");
      if (/^\[build-system\]/m.test(text) && project) {
        editable(dir);
      } else if (deps) {
        args.push(...deps);
      } else if (/^\[tool\.poetry\]/m.test(text)) {
        warn(`${rel(file)}: Poetry projects are not supported; export a requirements.txt (poetry export) to include it`);
      } else if (/^\[tool\.uv\]|^\[dependency-groups\]/m.test(text) && !project) {
        warn(`${rel(file)}: no [project] table, nothing to install`);
      }
    }
  }
  return args;
}

function run(cmd, args, { cwd = root, capture = false, check = true } = {}) {
  const shown = [cmd, ...args].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ");
  console.log(`$ ${shown}`);
  if (dryRun && !capture) return { status: 0, stdout: "" };
  const res = spawnSync(cmd, args, { cwd, stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit", encoding: "utf8" });
  if (res.error) throw res.error;
  if (check && res.status !== 0) throw new Error(`${shown} exited with ${res.status}${capture ? `\n${res.stderr || res.stdout}` : ""}`);
  return res;
}

function findPython() {
  const candidates = process.env.PYTHON ? [[process.env.PYTHON, []]] : isWin ? [["py", ["-3"]], ["python", []], ["python3", []]] : [["python3", []], ["python", []]];
  for (const [cmd, pre] of candidates) {
    const r = spawnSync(cmd, [...pre, "-c", "import sys; print(sys.version.split()[0])"], { encoding: "utf8" });
    if (r.status === 0) return { cmd, pre, version: r.stdout.trim() };
  }
  throw new Error("No Python interpreter found. Install Python or set PYTHON=path/to/python.");
}

function setupPython() {
  const result = { manifests: found.python.map(rel), status: "skipped" };
  if (skipPython || !found.python.length) return result;
  const args = pipArgs();
  if (!args.length) {
    result.status = "nothing to install";
    return result;
  }
  if (!existsSync(VENV_PY)) {
    if (verifyOnly) throw new Error(`VERIFY_ONLY is set but ${rel(VENV)} does not exist`);
    const py = findPython();
    console.log(`Creating ${rel(VENV)} with Python ${py.version}`);
    run(py.cmd, [...py.pre, "-m", "venv", VENV]);
  }
  if (dryRun) {
    console.log(`Would install into ${rel(VENV)}: ${args.join(" ")}`);
    result.status = "dry run";
    return result;
  }
  if (!verifyOnly) {
    run(VENV_PY, ["-m", "pip", "install", "--upgrade", "pip", "--quiet"]);
    run(VENV_PY, ["-m", "pip", "install", ...args]);
  }
  const check = run(VENV_PY, ["-m", "pip", "check"], { capture: true, check: false });
  if (check.status !== 0) {
    for (const line of check.stdout.trim().split("\n")) conflicts.push(`python: ${line}`);
  }
  const count = run(VENV_PY, ["-m", "pip", "list", "--format=freeze"], { capture: true }).stdout.trim().split("\n").filter(Boolean).length;
  result.status = `${count} packages in ${rel(VENV)}`;
  return result;
}

// ---------- node ----------

function npmCommand() {
  // Calling npm-cli.js through the current node avoids a shell, so version ranges
  // such as ^1.2.3 are passed through untouched on Windows as well.
  const dir = path.dirname(process.execPath);
  for (const cli of [
    path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    process.env.npm_execpath || "",
  ]) {
    if (cli && existsSync(cli)) return { cmd: process.execPath, pre: [cli] };
  }
  return { cmd: isWin ? "npm.cmd" : "npm", pre: [] };
}

// Lowest version a range can resolve to, e.g. "^1.2.3" -> [1,2,3]; null for "*", tags or URLs.
function minVersion(range) {
  const m = range.match(/\d+(?:\.\d+){0,2}/);
  if (!m) return null;
  const parts = m[0].split(".").map(Number);
  while (parts.length < 3) parts.push(0);
  return parts;
}
const compareVersions = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function nodeSpecs() {
  const chosen = new Map(); // name -> { range, from }
  let merged = 0;
  const localNames = new Set();
  const manifests = [];
  for (const file of found.node) {
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      warn(`${rel(file)}: not valid JSON, skipped`);
      continue;
    }
    manifests.push({ file, pkg });
    if (pkg.name) localNames.add(pkg.name);
    if (pkg.workspaces) warn(`${rel(file)}: declares npm workspaces; its members are installed flat into the shared node_modules`);
  }
  for (const { file, pkg } of manifests) {
    for (const group of ["dependencies", "devDependencies", "optionalDependencies"]) {
      for (const [name, range] of Object.entries(pkg[group] || {})) {
        if (localNames.has(name)) continue;
        if (/^(file|link|workspace):|^\.{0,2}\//.test(range)) {
          warn(`${rel(file)}: skipped ${name}@${range} (local path dependencies are not installed into the shared node_modules)`);
          continue;
        }
        const prev = chosen.get(name);
        if (!prev || prev.range === range) {
          if (!prev) chosen.set(name, { range, from: rel(file) });
          continue;
        }
        // Keep whichever range asks for the newer version; a different major is a real conflict.
        const a = minVersion(prev.range);
        const b = minVersion(range);
        const newer = a && b && compareVersions(b, a) > 0;
        const winner = newer ? { range, from: rel(file) } : prev;
        const loser = newer ? prev : { range, from: rel(file) };
        if (!a || !b || a[0] !== b[0]) {
          conflicts.push(`node: ${name} wants "${loser.range}" in ${loser.from} but "${winner.range}" in ${winner.from}; installing "${winner.range}"`);
        } else {
          merged++;
        }
        chosen.set(name, winner);
      }
    }
  }
  if (merged) console.log(`node: ${merged} version range(s) differed only within the same major; the newest was kept`);
  return [...chosen].map(([name, { range }]) => `${name}@${range}`);
}

function setupNode() {
  const result = { manifests: found.node.map(rel), status: "skipped" };
  if (skipNode || !found.node.length) return result;
  const specs = nodeSpecs();
  if (!specs.length) {
    result.status = "nothing to install";
    return result;
  }
  if (dryRun) {
    console.log(`Would install into ${rel(NODE_MODULES)}: ${specs.join(" ")}`);
    result.status = "dry run";
    return result;
  }
  const npm = npmCommand();
  if (!verifyOnly) {
    // --no-save keeps every project's package.json untouched; the root package-lock is not written either.
    run(npm.cmd, [...npm.pre, "install", "--prefix", root, "--no-save", "--no-package-lock", "--no-audit", "--no-fund", "--loglevel=error", ...specs]);
  } else if (!existsSync(NODE_MODULES)) {
    throw new Error(`VERIFY_ONLY is set but ${rel(NODE_MODULES)} does not exist`);
  }
  const missing = specs.filter((spec) => !existsSync(path.join(NODE_MODULES, spec.slice(0, spec.lastIndexOf("@")))));
  if (missing.length) conflicts.push(`node: not present in ${rel(NODE_MODULES)}: ${missing.join(", ")}`);
  const count = readdirSync(NODE_MODULES).filter((d) => !d.startsWith(".")).length;
  result.status = `${count} top-level packages in ${rel(NODE_MODULES)}`;
  return result;
}

// ---------- main ----------

console.log(`Root: ${root}`);
console.log(`Python manifests (${found.python.length}): ${found.python.map(rel).join(", ") || "none"}`);
console.log(`Node manifests (${found.node.length}): ${found.node.map(rel).join(", ") || "none"}`);

let failure = null;
const results = {};
for (const [key, fn] of [["python", setupPython], ["node", setupNode]]) {
  try {
    results[key] = fn();
  } catch (error) {
    failure = failure || error;
    results[key] = { manifests: found[key].map(rel), status: `failed: ${error.message.split("\n")[0]}` };
    console.error(error.message);
  }
}

console.log("\nSummary");
console.log(`  python: ${results.python.status}`);
console.log(`  node:   ${results.node.status}`);
for (const c of conflicts) console.log(`  conflict: ${c}`);

if (process.env.GITHUB_STEP_SUMMARY) {
  const list = (items) => (items.length ? items.map((i) => `\`${i}\``).join(", ") : "none");
  const lines = [
    `## Shared dependencies${dryRun ? " (dry run)" : verifyOnly ? " (verify only)" : ""}`,
    "",
    "| Ecosystem | Manifests | Result |",
    "|---|---|---|",
    `| Python | ${list(results.python.manifests)} | ${results.python.status} |`,
    `| Node | ${list(results.node.manifests)} | ${results.node.status} |`,
    "",
  ];
  if (conflicts.length) lines.push("### Conflicts", "", ...conflicts.map((c) => `- ${c}`), "");
  if (notes.length) lines.push("### Notes", "", ...notes.map((n) => `- ${n}`), "");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n"));
}
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `python-manifests=${found.python.length}\nnode-manifests=${found.node.length}\nconflicts=${conflicts.length}\n`
  );
}
if (conflicts.length && process.env.GITHUB_ACTIONS) for (const c of conflicts) console.log(`::warning::${c}`);

if (failure) process.exit(1);
if (failOnConflict && conflicts.length) {
  console.error(`${conflicts.length} dependency conflict(s) and FAIL_ON_CONFLICT is set.`);
  process.exit(1);
}
