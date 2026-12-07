# Build the Android APK and Windows x64 installer

The installers package the ezBookkeeping v2.2.0 mobile interface in Capacitor and desktop interface in Tauri. They bundle the upstream engine and MIT notices. You can build before setting up your sheet. The deployment URL and token are provided only inside the installed apps.

## GitHub Actions

Extract the source archive and commit the contents to a repository with Actions enabled. Run **Build ezBookkeeping installers** in the **Actions** tab. Download the Android APK and Windows x64 setup EXE from the run's artifacts. [Installer workflow](../.github/workflows/native.yml)

The Android job produces a sideloadable debug APK by default. To sign a release for distribution and repeat upgrades, set the Actions secrets `ANDROID_SIGNING_KEYSTORE_B64`, `ANDROID_SIGNING_STORE_PASSWORD`, `ANDROID_SIGNING_KEY_ALIAS`, and `ANDROID_SIGNING_KEY_PASSWORD`. Use the same key for each update. The Windows installer is unsigned. It uses the installed Microsoft WebView2 runtime, with a bootstrapper for systems that need it.

## Local builds

Use Go 1.27.4 and Node.js 26.10.0. Install npm dependencies from the source root.

```powershell
npm.cmd ci --prefix upstream
npm.cmd ci --prefix native
```

| Target | Additional prerequisites | Command | Output |
| --- | --- | --- | --- |
| Android | JDK 21, Android SDK Platform 36, Build Tools 35.0.0 and 36.0.0, NDK 28.2.13676358 and `ANDROID_HOME` set | `npm.cmd run build:android --prefix native` | `native/android/app/build/outputs/apk/debug/app-debug.apk` |
| Windows x64 | Rust 1.100.0 MSVC target, Visual Studio C++ Build Tools and Windows SDK, a Windows x64 MinGW/UCRT C compiler on PATH or set in `CC` | `npm.cmd run build:windows --prefix native` | `native/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/*-setup.exe` |

The Android APK supports ARM64 and x86-64 on Android 7 and later. For a local Android release, set `ANDROID_SIGNING_STORE_FILE` to an absolute keystore path, along with the store password, alias and key password variables listed above. The result will be `native/android/app/build/outputs/apk/release/app-release.apk`.

## Automated checks

Run `node --test apps-script/test/*.test.mjs` from the source root. The script tests execute the production Apps Script with a local Sheets model. The engine integration tests use `native/src-tauri/ledger-engine.exe` when its absolute path is set in `EZBK_TEST_ENGINE`. These checks use synthetic data and do not contact Google.

For live install and cross-device checks, follow [the owner setup and verification steps](../README.md) with a private test spreadsheet.
