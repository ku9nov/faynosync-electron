# Changelog

## 0.5.0

### Added

- `downloadToken` option for private faynoSync apps in `strict` mode: sent as `X-Download-Token` with the update check and every electron-updater request.

### Fixed

- Differential download no longer falls back to a full download when the update URL is not on `s3.amazonaws.com` (private apps, other S3-compatible storage): ranges are requested one at a time.

## 0.4.0

### Added

- `dialogs` option: replace individual native dialogs (`confirmDownload`, `confirmInstall`, `confirmManualDownload`, `upToDate`, `busy`, `error`) while keeping the rest of the native UI. A hook that throws or rejects counts as "Later". Types `UpdateDialogs`, `InstallPromptContext`, `UpToDateContext`, `BusyContext` and `UpdateErrorContext` are exported.
- After a failed download, the native UI offers the release installer ("Download Manually") when there is one, instead of only an error box.

## 0.3.0

### Added

- `menuTemplate()`: a complete application menu with the update items in the app menu on macOS and in Help on Windows and Linux, plus the standard File, Edit, View and Window menus.
- `report({ reportKey, event, details })`: `reportEvent` with the app name, version, current channel, platform, arch (including `archOverrides`) and device id that update checks use. `ReportEvent`, `ReportEventType` and `ReportResponse` are re-exported.
- `showChangelog` option to leave the changelog out of native dialogs.
- Critical updates in the native UI: red progress window and a warning restart prompt that says the update is critical.

### Changed

- The beta toggle is labelled "Receive Beta Updates" instead of "Beta Channel".

## 0.2.0

### Added

- `allowDevChecks`: check for updates while the app is not packaged, to try the flow with `electron .` against a real faynoSync server.

### Changed

- The `electron` peer dependency is lowered from `>=28` to `>=23`, the first Electron on Node 18 that `@faynosync/sdk-js` needs.

## 0.1.1

### Changed

- Added `homepage` and `bugs` links to the package metadata.
- Releases are now published from CI with npm trusted publishing (provenance attached).

## 0.1.0

Initial release.

### Added

- `initFaynoSync` and `FaynoSyncUpdater`: update checks through `@faynosync/sdk-js` (edge first, API fallback), download and install through `electron-updater` with the electron-builder feed from faynoSync.
- Checks on startup and on window focus (at most every 30 minutes by default), plus manual checks from `menuItems()` or `checkForUpdates(true)`.
- `ui: 'native'` (dialogs, progress window, restart prompt) and `ui: 'none'` with events: `checking`, `update-available`, `update-not-available`, `download-progress`, `update-downloaded`, `update-error`.
- Actions for custom UI: `downloadUpdate`, `dismissUpdate`, `quitAndInstall`.
- `autoDownload`; critical releases always download without asking.
- Releases without an electron-builder feed are reported with `downloadable: false` and a `manualDownloadUrl`.
- Optional beta channel toggle persisted in `userData`, per-platform `archOverrides`.
- `client` and `getDeviceId()` for `reportEvent` with the same device id as update checks.
