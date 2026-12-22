# Common-Github-Workflows

Reusable GitHub Actions workflows shared by all repos, a daily scanner that adds them to any repo that is missing them, and one consolidated `requirements.txt` + `package.json` covering every repo.

| Workflow | What it does |
|---|---|
| [`build-apk.yml`](.github/workflows/build-apk.yml) | Lints, type checks and bundles an Expo app, builds an Android APK, verifies it, and publishes a GitHub release with the APK |
| [`collect-deps.yml`](.github/workflows/collect-deps.yml) | Fetches every Python and Node manifest from all repos, merges them into the `requirements.txt` and `package.json` in this repo, test-installs them, and commits the result |
| [`sync-callers.yml`](.github/workflows/sync-callers.yml) | Scans all repos and opens pull requests that add the APK caller; also withdraws retired callers |

## Build and release an Expo APK

Copy [`examples/build-apk.yml`](examples/build-apk.yml) to `.github/workflows/build-apk.yml` in the app repo. That is the whole setup:

```yaml
jobs:
  apk:
    uses: vivek09thakur/Common-Github-Workflows/.github/workflows/build-apk.yml@v1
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

[`sync-callers.yml`](.github/workflows/sync-callers.yml) scans every repo owned by `vivek09thakur` and `Ishvarax` and opens a pull request that adds `build-apk.yml` to every Expo app that does not have it yet.

It runs every day at 03:30 UTC and can be started by hand from the Actions tab (**Add shared workflows to repos** → **Run workflow**), with an optional dry run and an optional list of repos.

One-time setup: create a classic personal access token with the `repo` and `workflow` scopes and save it in this repo as the Actions secret `SYNC_TOKEN`.

A repo is skipped when it is archived, a fork, already has the workflow, or already had that pull request (open, merged or closed). The APK caller also needs an Expo app with a `package-lock.json`. Closing a pull request is how to opt a repo out.

The same run withdraws callers that have been retired. The earlier per-repo `setup-deps.yml` caller is retired: open pull requests for it are closed, their branches deleted, and copies that were merged are removed from the default branch again.

## Versioning

Callers pin `@v1`. The `v1` tag moves forward with compatible fixes; a breaking change gets a new major tag.

## One requirements.txt and package.json for every repo

[`collect-deps.yml`](.github/workflows/collect-deps.yml) downloads every Python manifest (`requirements*.txt`, `pyproject.toml`, `Pipfile`, `setup.py`) and every `package.json` from all repos of `vivek09thakur` and `IshvaraX`, merges them, test-installs the result on the runner, and commits [`requirements.txt`](requirements.txt), [`package.json`](package.json) and `package-lock.json` to this repo. These are the only copies; no other repo gets them.

After a fresh machine setup, clone this repo and run:

```bash
python -m venv .venv && .venv/bin/pip install -r requirements.txt   # Windows: .venv\Scripts\pip
npm install
```

Both files list which repo and manifest every entry came from. It runs every day at 04:00 UTC (after the repo scan) and can be started by hand (**Collect shared dependencies** → **Run workflow**, optionally with a list of `owner/repo` and a "write only" switch). It needs the same `SYNC_TOKEN` secret so that private repos are included.

How it merges:

- Python: `requirements*.txt` files are inlined (nested `-r` resolved). `pyproject.toml` `[project].dependencies` and Pipfile `[packages]`/`[dev-packages]` are read; Poetry projects are skipped with a warning. Only the package names are kept (plus extras and markers): pins from one project rarely matter to the others and often clash, so pip installs the newest release of everything. Windows-, macOS- and Linux-only packages get a `sys_platform` marker, common import-name slips (`speech_recognition`, `sklearn`, `cv2`, ...) are corrected to the PyPI name, and `pip check` runs after the test install. The test install never fails on a single package: whatever pip cannot install on the runner (Windows-only wheels, C extensions missing a system library, impossible pins) is dropped from that install, listed as a warning in the job summary, and left in `requirements.txt` for the machine it was written for. Set `KEEP_PINS=true` to keep the original versions instead; clashing pins are then reconciled (newest wins) and pins that pip proves incompatible are relaxed and retried.
- Node: `dependencies`, `devDependencies` and `optionalDependencies` of every `package.json` are merged. When two projects ask for different ranges, the newer one wins; a different major is reported as a conflict in the job summary. `file:`/`link:` paths, malformed entries and packages that are themselves one of the repos are skipped. `npm install` runs with `--legacy-peer-deps`, since the peer ranges of unrelated projects rarely all agree.

### Running the merge locally

[`scripts/setup-deps.mjs`](scripts/setup-deps.mjs) does the same for the projects under one folder on disk, creating a shared `.venv` and `node_modules` there (editable installs for local `pyproject.toml` projects with a build system; if the venv has no pip, as with `uv`, `uv pip` is used):

```bash
node path/to/scripts/setup-deps.mjs            # scans the current folder
ROOT=../apps DRY_RUN=true node path/to/scripts/setup-deps.mjs
```

Switches: `DRY_RUN`, `WRITE_ONLY` (files only, no install), `KEEP_PINS`, `VERIFY_ONLY`, `SKIP_PYTHON`, `SKIP_NODE`, `FAIL_ON_CONFLICT`, `EXCLUDE=a/b,c`, `PYTHON=path/to/python`. [`scripts/collect-deps.mjs`](scripts/collect-deps.mjs) is the GitHub side: `GH_TOKEN=... OWNERS=a,b node scripts/collect-deps.mjs` (or `ONLY_REPOS=owner/repo,...`, `SKIP_INSTALL=true`).
