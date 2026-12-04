# Changelog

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
