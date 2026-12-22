// Finds repos that are missing one of the shared caller workflows and opens a pull request that adds it:
//   - build-apk.yml for Expo apps
// It also withdraws caller workflows that have been retired (see `retired` below).
import { appendFileSync } from "node:fs";

const API = "https://api.github.com";
const token = process.env.GH_TOKEN || "";
const owners = (process.env.OWNERS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const onlyRepos = (process.env.ONLY_REPOS || "").split(",").map((s) => s.trim()).filter(Boolean);
const dryRun = process.env.DRY_RUN === "true";
const sharedRepo = process.env.GITHUB_REPOSITORY || "vivek09thakur/Common-Github-Workflows";
const sharedRef = process.env.SHARED_REF || "v1";
// Earlier names of this repo, so callers that still use them are not offered a second copy.
const repoNames = [sharedRepo, "vivek09thakur/Shared_Github_Workflows", "vivek09thakur/Expo_APK_Export_Workflow"].map((s) => s.toLowerCase());

async function api(path, { method = "GET", body, allow = [] } = {}) {
  const res = await fetch(path.startsWith("http") ? path : API + path, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "shared-workflow-sync",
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

// ---------- the two caller workflows ----------

const apkFeature = {
  id: "apk",
  title: "Add APK build and release workflow",
  branch: "add-apk-workflow",
  path: ".github/workflows/build-apk.yml",
  sharedWorkflow: "build-apk.yml",
  async detect(ctx) {
    const manifests = [...ctx.paths]
      .filter((p) => /(^|\/)package\.json$/.test(p) && !p.includes("node_modules/") && p.split("/").length <= 3)
      .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
    for (const manifest of manifests) {
      try {
        const pkg = JSON.parse((await readFile(ctx.name, manifest, ctx.branch)) || "{}");
        if ((pkg.dependencies && pkg.dependencies.expo) || (pkg.devDependencies && pkg.devDependencies.expo)) {
          const appDir = manifest.includes("/") ? manifest.slice(0, manifest.lastIndexOf("/")) : ".";
          const lock = appDir === "." ? "package-lock.json" : `${appDir}/package-lock.json`;
          if (!ctx.paths.has(lock)) return { skip: `Expo app in ${appDir} has no package-lock.json` };
          return { appDir };
        }
      } catch {
        // Unparseable package.json: not an app this pipeline can build.
      }
    }
    return { skip: "not an Expo app" };
  },
  describe: (d) => `app in ${d.appDir}`,
  workflow(ctx, { appDir }) {
    const lines = [
      "name: Build and release APK",
      "",
      "on:",
      "  push:",
      `    branches: [${ctx.branch}]`,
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
  },
  prBody: (ctx) => [
    `This adds a workflow that builds an Android APK on every push to \`${ctx.branch}\` and publishes it as a GitHub release.`,
    "",
    `It calls the shared pipeline in https://github.com/${sharedRepo}. The app needs \`android.package\` set in its Expo config.`,
  ],
};

const features = [apkFeature];

// ---------- retired caller workflows ----------
// The per-repo "setup-deps" caller was replaced by collect-deps.yml in this repo, which gathers
// the manifests of every repo itself. Any copy that was pushed out earlier is withdrawn here:
// open pull requests are closed, their branches deleted, and merged files removed again.

const retired = [
  {
    id: "deps",
    branch: "add-setup-deps-workflow",
    path: ".github/workflows/setup-deps.yml",
    sharedWorkflow: "setup-deps.yml",
    note: `The shared dependency check now runs centrally from https://github.com/${sharedRepo} (collect-deps.yml), so this repo no longer needs its own copy.`,
  },
];

async function retire(ctx, item) {
  const done = [];
  const open = await api(`/repos/${ctx.name}/pulls?state=open&head=${ctx.repo.owner.login}:${item.branch}`);
  for (const pr of open) {
    if (!dryRun) {
      await api(`/repos/${ctx.name}/issues/${pr.number}/comments`, { method: "POST", body: { body: item.note } });
      await api(`/repos/${ctx.name}/pulls/${pr.number}`, { method: "PATCH", body: { state: "closed" } });
    }
    done.push(`closed #${pr.number}`);
  }
  const branch = await api(`/repos/${ctx.name}/git/ref/heads/${encodeURIComponent(item.branch)}`, { allow: [404] });
  if (branch) {
    if (!dryRun) await api(`/repos/${ctx.name}/git/refs/heads/${encodeURIComponent(item.branch)}`, { method: "DELETE", allow: [422] });
    done.push(`deleted branch ${item.branch}`);
  }
  const text = ctx.workflows[item.path];
  if (text !== undefined && repoNames.some((n) => text.includes(n)) && text.includes(item.sharedWorkflow)) {
    if (!dryRun) {
      const file = await api(`/repos/${ctx.name}/contents/${item.path}?ref=${encodeURIComponent(ctx.branch)}`);
      await api(`/repos/${ctx.name}/contents/${item.path}`, {
        method: "DELETE",
        body: { message: `Remove shared dependency check workflow\n\n${item.note}`, sha: file.sha, branch: ctx.branch },
      });
    }
    done.push(`removed ${item.path} from ${ctx.branch}`);
  }
  if (!done.length) return { action: "skip", reason: "nothing to withdraw" };
  return { action: dryRun ? "would" : "done", reason: done.join(", ") };
}

// ---------- scanning ----------

async function repoContext(repo) {
  const name = repo.full_name;
  const branch = repo.default_branch;
  const tree = await api(`/repos/${name}/git/trees/${encodeURIComponent(branch)}?recursive=1`, { allow: [404, 409] });
  if (!tree) return null;
  const paths = new Set(tree.tree.filter((t) => t.type === "blob").map((t) => t.path));
  const workflows = {};
  for (const wf of [...paths].filter((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p))) {
    workflows[wf] = ((await readFile(name, wf, branch)) || "").toLowerCase();
  }
  return { repo, name, branch, paths, workflows };
}

async function inspect(ctx, feature) {
  if (ctx.paths.has(feature.path)) return { action: "skip", reason: `already has ${feature.path}` };
  for (const [wf, text] of Object.entries(ctx.workflows)) {
    if (repoNames.some((n) => text.includes(n)) && text.includes(feature.sharedWorkflow)) {
      return { action: "skip", reason: `already calls it in ${wf}` };
    }
  }
  const detected = await feature.detect(ctx);
  if (detected.skip) return { action: "skip", reason: detected.skip };

  const previous = await api(`/repos/${ctx.name}/pulls?state=all&head=${ctx.repo.owner.login}:${feature.branch}`);
  if (previous.length) return { action: "skip", reason: `pull request #${previous[0].number} already ${previous[0].state}` };

  return { action: "add", detected };
}

async function openPullRequest(ctx, feature, detected) {
  const head = await api(`/repos/${ctx.name}/git/ref/heads/${encodeURIComponent(ctx.branch)}`);
  await api(`/repos/${ctx.name}/git/refs`, { method: "POST", body: { ref: `refs/heads/${feature.branch}`, sha: head.object.sha }, allow: [422] });
  await api(`/repos/${ctx.name}/contents/${feature.path}`, {
    method: "PUT",
    body: {
      message: feature.title,
      content: Buffer.from(feature.workflow(ctx, detected)).toString("base64"),
      branch: feature.branch,
    },
  });
  const pr = await api(`/repos/${ctx.name}/pulls`, {
    method: "POST",
    body: {
      title: feature.title,
      head: feature.branch,
      base: ctx.branch,
      body: [...feature.prBody(ctx), "", "Close this pull request if the repo should not have it. It will not be opened again."].join("\n"),
    },
  });
  return pr.html_url;
}

if (!owners.length && !onlyRepos.length) throw new Error("Set OWNERS or ONLY_REPOS.");
if (!token && !dryRun) throw new Error("GH_TOKEN is not set. Add the SYNC_TOKEN secret, or run with DRY_RUN=true.");

const rows = [];
let failed = false;
const record = (name, feature, result) => {
  const detail = result.detail || result.reason;
  console.log(`${feature.padEnd(4)} ${result.action.padEnd(5)} ${name}: ${detail}`);
  rows.push(`| ${name} | ${feature} | ${result.action} | ${detail} |`);
};

for (const repo of await listRepos()) {
  const name = repo.full_name;
  let skip = null;
  if (repo.archived || repo.disabled) skip = "archived";
  else if (repo.fork) skip = "fork";
  else if (name.toLowerCase() === sharedRepo.toLowerCase()) skip = "shared workflow repo";

  let ctx = null;
  if (!skip) {
    try {
      ctx = await repoContext(repo);
      if (!ctx) skip = "empty repo";
    } catch (error) {
      failed = true;
      record(name, "-", { action: "error", reason: error.message });
      continue;
    }
  }
  if (skip) {
    record(name, "-", { action: "skip", reason: skip });
    continue;
  }

  for (const feature of features) {
    let result;
    try {
      result = await inspect(ctx, feature);
      if (result.action === "add") {
        result.detail = dryRun
          ? `would add (${feature.describe(result.detected)})`
          : await openPullRequest(ctx, feature, result.detected);
      }
    } catch (error) {
      failed = true;
      result = { action: "error", reason: error.message };
    }
    record(name, feature.id, result);
  }

  for (const item of retired) {
    let result;
    try {
      result = await retire(ctx, item);
    } catch (error) {
      failed = true;
      result = { action: "error", reason: error.message };
    }
    if (result.action !== "skip") record(name, `${item.id} (retired)`, result);
  }
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const header = `## Shared workflow sync${dryRun ? " (dry run)" : ""}\n\n| Repo | Workflow | Result | Detail |\n|---|---|---|---|\n`;
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, header + rows.join("\n") + "\n");
}
if (failed) process.exit(1);