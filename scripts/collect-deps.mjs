// Downloads every Python and Node manifest from all repos of the given owners into a
// scratch folder, then runs setup-deps.mjs on it so this repo ends up with one
// requirements.txt and one package.json covering every project.
//
//   GH_TOKEN=... OWNERS=vivek09thakur,IshvaraX node scripts/collect-deps.mjs
//   ONLY_REPOS=owner/repo,owner/other   # instead of OWNERS
//   SKIP_INSTALL=true                   # only write the files, do not test-install them
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const scratch = path.join(repoRoot, ".collected");
const API = "https://api.github.com";
const token = process.env.GH_TOKEN || "";
const owners = (process.env.OWNERS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const onlyRepos = (process.env.ONLY_REPOS || "").split(",").map((s) => s.trim()).filter(Boolean);
const thisRepo = (process.env.GITHUB_REPOSITORY || "vivek09thakur/Shared_Github_Workflows").toLowerCase();

const MANIFEST = /(^|\/)(requirements[\w.-]*\.txt|pyproject\.toml|Pipfile|setup\.py|package\.json)$/;
const IGNORED = /(^|\/)(node_modules|\.venv|venv|env|\.git|\.github|\.expo|\.next|android|ios|dist|build|out|__pycache__|site-packages|\.wrangler|python_modules|vendor|Pods)\//;

async function api(path, { allow = [] } = {}) {
  const res = await fetch(path.startsWith("http") ? path : API + path, {
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "collect-deps",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (allow.includes(res.status)) return null;
  if (!res.ok) throw new Error(`GET ${path} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function paged(path) {
  const all = [];
  for (let page = 1; ; page++) {
    const items = await api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    all.push(...items);
    if (items.length < 100) return all;
  }
}

async function listRepos() {
  if (onlyRepos.length) return Promise.all(onlyRepos.map((r) => api(`/repos/${r}`)));
  const repos = token
    ? await paged("/user/repos?affiliation=owner,organization_member")
    : (await Promise.all(owners.map((o) => paged(`/users/${o}/repos?type=owner`)))).flat();
  return repos.filter((r) => owners.includes(r.owner.login.toLowerCase()));
}

if (!owners.length && !onlyRepos.length) throw new Error("Set OWNERS or ONLY_REPOS.");

rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });

const rows = [];
let total = 0;
for (const repo of await listRepos()) {
  const name = repo.full_name;
  if (repo.archived || repo.disabled || repo.fork || name.toLowerCase() === thisRepo) continue;
  const tree = await api(`/repos/${name}/git/trees/${encodeURIComponent(repo.default_branch)}?recursive=1`, { allow: [404, 409] });
  if (!tree) continue;
  const files = tree.tree.filter((t) => t.type === "blob" && MANIFEST.test(t.path) && !IGNORED.test(t.path));
  for (const file of files) {
    const blob = await api(`/repos/${name}/git/blobs/${file.sha}`);
    const target = path.join(scratch, name, file.path);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, Buffer.from(blob.content, "base64"));
  }
  total += files.length;
  console.log(`${name}: ${files.length} manifest(s)`);
  if (files.length) rows.push(`| ${name} | ${files.map((f) => `\`${f.path}\``).join(", ")} |`);
}
console.log(`\n${total} manifest(s) collected into ${path.relative(repoRoot, scratch)}\n`);

if (process.env.GITHUB_STEP_SUMMARY) {
  const header = "## Collected manifests\n\n| Repo | Files |\n|---|---|\n";
  writeFileSync(process.env.GITHUB_STEP_SUMMARY, header + rows.join("\n") + "\n\n", { flag: "a" });
}

const res = spawnSync(process.execPath, [path.join(here, "setup-deps.mjs")], {
  stdio: "inherit",
  env: {
    ...process.env,
    ROOT: scratch,
    MANIFEST_DIR: repoRoot,
    NO_EDITABLE: "true",
    MANIFEST_TITLE: `across the repos of ${[...new Set((onlyRepos.length ? onlyRepos.map((r) => r.split("/")[0]) : owners))].join(", ")}`,
    VERIFY_ONLY: "",
    DRY_RUN: "",
    WRITE_ONLY: /^(1|true|yes)$/i.test(process.env.SKIP_INSTALL || "") ? "true" : "",
  },
});
process.exit(res.status ?? 1);
