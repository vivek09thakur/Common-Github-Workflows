# APK_Export_Workflow

A reusable GitHub Actions pipeline for Expo apps. On every run it lints, type checks and bundles the app, builds an Android APK, verifies it, and publishes a GitHub release with the APK and download links.

## Use it in an app

Copy [`examples/build-apk.yml`](examples/build-apk.yml) to `.github/workflows/build-apk.yml` in the app repo. That is the whole setup:

```yaml
jobs:
  apk:
    uses: vivek09thakur/APK_Export_Workflow/.github/workflows/build-apk.yml@v1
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

## Versioning

Callers pin `@v1`. The `v1` tag moves forward with compatible fixes; a breaking change gets a new major tag.
