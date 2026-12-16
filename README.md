# Shared_Github_Workflows

Reusable GitHub Actions workflows shared by all repos, plus a daily scanner that adds them to any repo that is missing them.

| Workflow | What it does |
|---|---|
| [`build-apk.yml`](.github/workflows/build-apk.yml) | Lints, type checks and bundles an Expo app, builds an Android APK, verifies it, and publishes a GitHub release with the APK |
| [`setup-deps.yml`](.github/workflows/setup-deps.yml) | Finds every Python and Node project in a repo and installs them into one shared `.venv` and `node_modules`, cached and conflict-checked |
| [`sync-callers.yml`](.github/workflows/sync-callers.yml) | Scans all repos and opens pull requests that add the two callers above |

## Build and release an Expo APK

Copy [`examples/build-apk.yml`](examples/build-apk.yml) to `.github/workflows/build-apk.yml` in the app repo. That is the whole setup:

```yaml
jobs:
  apk:
    uses: vivek09thakur/Shared_Github_Workflows/.github/workflows/build-apk.yml@v1
```

The caller must grant `permissions: contents: write`, which the release stage needs.

## Requirements

- An Expo app with `android.package` set in its app config
- npm with a committed `package-lock.json`
- In an organisation, Actions settings must allow workflows from this repository

## Inputs

| Input | Default | Purpose |
|---|---|---|
| `app-directory` | `.` | Folder that contains the Expo app |
| `apk-name` | `<expo slug>.apk` | File name of the released APK |
| `architectures` | `arm64-v8a,armeabi-v7a` | Android ABIs to build |
| `max-apk-mb` | `100` | Size budget; a larger APK raises a warning |
| `node-version` | `22` | Node.js version |
| `java-version` | `17` | JDK version |

## Stages

| Row | Stages |
|---|---|
| Checks | Lint and type check (with an advisory `expo-doctor`), then Bundle JS |
| APK | Build APK, then Verify APK (signature, package name, ABIs, size, checksum) |
| Publish | Release, then Download links |

Lint runs only if the app has a `lint` script, and the type check only if it has a `tsconfig.json`.

## Output

Each run creates a release tagged `v<expo version>-build.<run number>` with the APK and its `.sha256` file. The newest APK is always at `https://github.com/<owner>/<repo>/releases/latest/download/<apk-name>`.

The APK is signed with the debug keystore, so it is for testing and sideloading, not for Google Play.

## Adding the workflows to every repo automatically

[`sync-callers.yml`](.github/workflows/sync-callers.yml) scans every repo owned by `vivek09thakur` and `Ishvarax` and opens a pull request per missing caller file:

- `build-apk.yml` for every Expo app
- `setup-deps.yml` (with `fail-on-conflict: true`, running on push and pull requests) for every repo that has a Python or Node manifest

It runs every day at 03:30 UTC and can be started by hand from the Actions tab (**Add shared workflows to repos** → **Run workflow**), with an optional dry run and an optional list of repos.

One-time setup: create a classic personal access token with the `repo` and `workflow` scopes and save it in this repo as the Actions secret `SYNC_TOKEN`.

A repo is skipped when it is archived, a fork, already has the workflow, or already had that pull request (open, merged or closed). The APK caller also needs an Expo app with a `package-lock.json`. Closing a pull request is how to opt a repo out.

## Versioning

Callers pin `@v1`. The `v1` tag moves forward with compatible fixes; a breaking change gets a new major tag.

## Shared dependencies for Python and Node projects

[`setup-deps.yml`](.github/workflows/setup-deps.yml) scans a repo for every Python project (`requirements*.txt`, `pyproject.toml`, `Pipfile`, `setup.py`) and every Node project (`package.json`), installs all of them into **one `.venv` and one `node_modules` at the root**, and caches both folders keyed on a hash of the manifests. The same script also runs locally.

Use it from another repo (see [`examples/setup-deps.yml`](examples/setup-deps.yml)):

```yaml
jobs:
  deps:
    uses: vivek09thakur/Shared_Github_Workflows/.github/workflows/setup-deps.yml@v1
```

Later jobs restore the folders with `actions/cache/restore` and the `cache-key` output. From the Actions tab it can also be run by hand on this or any other repo (**Set up shared dependencies** → **Run workflow**, optionally with `owner/repo` and a ref; a private repo needs the `SYNC_TOKEN` secret).

| Input | Default | Purpose |
|---|---|---|
| `root` | `.` | Folder to scan; the shared folders are created here |
| `python-version` | `3.12` | Python for the `.venv` |
| `node-version` | `22` | Node.js for `node_modules` |
| `fail-on-conflict` | `false` | Fail when two projects need different majors of the same package |
| `dry-run` | `false` | Only report what would be installed |

Outputs: `cache-key`, `cache-hit` and `conflicts`. The job summary lists the manifests, the result per ecosystem and every conflict.

How it merges:

- It writes one consolidated `requirements.txt` and one `package.json` at the root (marked as generated, and ignored on the next scan), then installs from those two files. After a fresh machine setup that is one `pip install -r requirements.txt` and one `npm install` instead of one per project.
- Python: `requirements*.txt` files are inlined (nested `-r` resolved, relative paths rewritten). `pyproject.toml` with a `[build-system]` is installed editable; otherwise its `[project].dependencies` are used. Pipfile `[packages]` and `[dev-packages]` are read; Poetry projects are skipped with a warning. If the venv has no pip (created by `uv`), `uv pip` is used. `pip check` runs afterwards.
- Node: `dependencies`, `devDependencies` and `optionalDependencies` of every `package.json` are merged. When two projects ask for different ranges, the newer one wins; a different major is reported as a conflict. `file:`/`link:` paths, malformed entries and packages that are themselves in the repo are skipped. `npm install` runs with `--legacy-peer-deps`, since the peer ranges of unrelated projects rarely all agree. No project `package.json` or lockfile is touched.
- `EXCLUDE=path,path` leaves out folders or files, e.g. an old `requirements.txt` that no longer installs.

Run it locally from any folder:

```bash
node path/to/scripts/setup-deps.mjs            # scans the current folder
ROOT=../apps DRY_RUN=true node path/to/scripts/setup-deps.mjs
```

Other switches: `VERIFY_ONLY`, `SKIP_PYTHON`, `SKIP_NODE`, `FAIL_ON_CONFLICT`, `EXCLUDE=a/b,c`, `PYTHON=path/to/python`.
