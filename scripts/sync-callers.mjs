// Finds Expo repos without the shared APK workflow and opens a pull request that adds it.
import { appendFileSync } from "node:fs";

const API = "https://api.github.com";
const token = process.env.GH_TOKEN || "";
const owners = (process.env.OWNERS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const onlyRepos = (process.env.ONLY_REPOS || "").split(",").map((s) => s.trim()).filter(Boolean);
const dryRun = process.env.DRY_RUN === "true";
const sharedRepo = process.env.GITHUB_REPOSITORY || "vivek09thakur/Expo_APK_Export_Workflow";
const sharedRef = process.env.SHARED_REF || "v1";
const BRANCH = "add-apk-workflow";
const WORKFLOW_PATH = ".github/workflows/build-apk.yml";

async function api(path, { method = "GET", body, allow = [] } = {}) {
  const res = await fetch(path.startsWith("http") ? path : API + path, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "apk-workflow-sync",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (allow.includes(res.status)) return null;
  if (!res.ok) throw new Error(`${method} ${path} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.status === 204 ? null : res.json();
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
  let repos;
  if (token) {
    repos = await paged("/user/repos?affiliation=owner,organization_member");
  } else {
    repos = (await Promise.all(owners.map((o) => paged(`/users/${o}/repos?type=owner`)))).flat();
  }
  return repos.filter((r) => owners.includes(r.owner.login.toLowerCase()));
}

async function readFile(repo, path, ref) {
  const file = await api(`/repos/${repo}/contents/${encodeURI(path)}?ref=${encodeURIComponent(ref)}`, { allow: [404] });
  return file && file.content ? Buffer.from(file.content, "base64").toString("utf8") : null;
}

function callerWorkflow(branch, appDir) {
  const lines = [
    "name: Build and release APK",
    "",
    "on:",
    "  push:",
    `    branches: [${branch}]`,
    "  workflow_dispatch:",
    "",
    "permissions:",
    "  contents: write",
    "",
    "concurrency:",
    "  group: build-apk-${{ github.ref }}",
    "  cancel-in-progress: true",
    "",
    "jobs:",
    "  apk:",
    `    uses: ${sharedRepo}/.github/workflows/build-apk.yml@${sharedRef}`,
  ];
  if (appDir !== ".") lines.push("    with:", `      app-directory: ${appDir}`);
  return lines.join("\n") + "\n";
}

async function inspect(repo) {
  const name = repo.full_name;
  const branch = repo.default_branch;
  if (repo.archived || repo.disabled) return { action: "skip", reason: "archived" };
  if (repo.fork) return { action: "skip", reason: "fork" };
  if (name.toLowerCase() === sharedRepo.toLowerCase()) return { action: "skip", reason: "shared workflow repo" };

  const tree = await api(`/repos/${name}/git/trees/${encodeURIComponent(branch)}?recursive=1`, { allow: [404, 409] });
  if (!tree) return { action: "skip", reason: "empty repo" };
  const paths = new Set(tree.tree.filter((t) => t.type === "blob").map((t) => t.path));

  const manifests = [...paths]
    .filter((p) => /(^|\/)package\.json$/.test(p) && !p.includes("node_modules/") && p.split("/").length <= 3)
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  let appDir = null;
  for (const manifest of manifests) {
    try {
      const pkg = JSON.parse((await readFile(name, manifest, branch)) || "{}");
      if ((pkg.dependencies && pkg.dependencies.expo) || (pkg.devDependencies && pkg.devDependencies.expo)) {
        appDir = manifest.includes("/") ? manifest.slice(0, manifest.lastIndexOf("/")) : ".";
        break;
      }
    } catch {
      // Unparseable package.json: not an app this pipeline can build.
    }
  }
  if (!appDir) return { action: "skip", reason: "not an Expo app" };

  if (paths.has(WORKFLOW_PATH)) return { action: "skip", reason: "already has build-apk.yml" };
  for (const wf of [...paths].filter((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p))) {
    const text = await readFile(name, wf, branch);
    if (text && text.toLowerCase().includes(sharedRepo.toLowerCase())) return { action: "skip", reason: `already calls it in ${wf}` };
  }

  const lock = appDir === "." ? "package-lock.json" : `${appDir}/package-lock.json`;
  if (!paths.has(lock)) return { action: "skip", reason: `Expo app in ${appDir} has no package-lock.json` };

  const previous = await api(`/repos/${name}/pulls?state=all&head=${repo.owner.login}:${BRANCH}`);
  if (previous.length) return { action: "skip", reason: `pull request #${previous[0].number} already ${previous[0].state}` };

  return { action: "add", appDir, branch };
}

async function openPullRequest(repo, { appDir, branch }) {
  const name = repo.full_name;
  const head = await api(`/repos/${name}/git/ref/heads/${encodeURIComponent(branch)}`);
  await api(`/repos/${name}/git/refs`, { method: "POST", body: { ref: `refs/heads/${BRANCH}`, sha: head.object.sha }, allow: [422] });
  await api(`/repos/${name}/contents/${WORKFLOW_PATH}`, {
    method: "PUT",
    body: {
      message: "Add APK build and release workflow",
      content: Buffer.from(callerWorkflow(branch, appDir)).toString("base64"),
      branch: BRANCH,
    },
  });
  const pr = await api(`/repos/${name}/pulls`, {
    method: "POST",
    body: {
      title: "Add APK build and release workflow",
      head: BRANCH,
      base: branch,
      body: [
        `This adds a workflow that builds an Android APK on every push to \`${branch}\` and publishes it as a GitHub release.`,
        "",
        `It calls the shared pipeline in https://github.com/${sharedRepo}. The app needs \`android.package\` set in its Expo config.`,
        "",
        "Close this pull request if the repo should not have it. It will not be opened again.",
      ].join("\n"),
    },
  });
  return pr.html_url;
}

if (!owners.length && !onlyRepos.length) throw new Error("Set OWNERS or ONLY_REPOS.");
if (!token && !dryRun) throw new Error("GH_TOKEN is not set. Add the SYNC_TOKEN secret, or run with DRY_RUN=true.");

const rows = [];
let failed = false;
for (const repo of await listRepos()) {
  let result;
  try {
    result = await inspect(repo);
    if (result.action === "add") {
      result.detail = dryRun ? `would add (app in ${result.appDir})` : await openPullRequest(repo, result);
    }
  } catch (error) {
    failed = true;
    result = { action: "error", reason: error.message };
  }
  const detail = result.detail || result.reason;
  console.log(`${result.action.padEnd(5)} ${repo.full_name}: ${detail}`);
  rows.push(`| ${repo.full_name} | ${result.action} | ${detail} |`);
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const header = `## APK workflow sync${dryRun ? " (dry run)" : ""}\n\n| Repo | Result | Detail |\n|---|---|---|\n`;
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, header + rows.join("\n") + "\n");
}
if (failed) process.exit(1);
