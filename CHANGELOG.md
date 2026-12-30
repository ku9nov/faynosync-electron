# Changelog

## 0.6.0

### Added

- `downloadToken` also accepts a token per channel, `{ stable, beta }`, so `channels.beta` works in a private faynoSync app in `strict` mode. The check and electron-updater requests use the token of the current channel, also after `setBetaChannel()`. A plain string works as before. Type `DownloadTokens` is exported.

### Changed

- `X-Download-Token` is sent to the storage again when a download of a private app redirects there, as before 0.5.1.

### Fixed

- Electron no longer crashes on a differential download in a private app with `downloadToken`. The header listener added in 0.5.1 caused it.

## 0.5.3

### Changed

- On Windows "Restart Now" installs the update silently and starts the app again. The NSIS wizard of an installer with `oneClick: false` no longer opens on every update.

## 0.5.2

### Fixed

- On macOS the app no longer restarts by itself after "Later" when "Restart Now" was clicked for an earlier update that Squirrel.Mac rejected, or that was dropped by switching the beta channel.

## 0.5.1

### Added

- `install` phase in `update-error` and in the `error` dialog hook: Squirrel.Mac or the installer refused a downloaded update.
- `unsupportedVersion` in `update-not-available` and in the `upToDate` hook: a newer version exists, but its `minimumSystemVersion` is above this OS. The native dialog says so instead of "You're up to date!".
- Log lines for the kind of the check, the package URLs, the feed and the reason of a skipped focus check.

### Changed

- Only `https` links from the server are used for the feed and for manual downloads. `http` on localhost works with `allowDevChecks`.
- `manualDownloadUrl` is passed to the `error` hook only when the download failed because of the network.
- Native error dialogs show the first line of the error. The full text is in the log.

### Fixed

- After a failed checksum or signature check the native UI no longer offers to download the same installer manually.
- An error after `update-downloaded` no longer drops the update silently: on macOS it is reported, on Windows and Linux the update stays installable.
- The updater no longer gets stuck in a download when the yml has no files or checksums, or in a check when the yml link is empty or invalid.
- A repeated `quitAndInstall()` on Windows and Linux no longer runs the installer twice.
- Switching the beta channel drops the update of the previous channel in every state, cancels its download and does not install it on quit.
- A destroyed main window, or an exception in an event listener or in `onBeforeQuitAndInstall`, no longer breaks the update.
- A manual check while the download dialog is open shows the busy message; on macOS it brings the window with that dialog to the front.
- Late events and answers in outdated dialogs no longer change the state of a newer check or download.
- Manual download on Linux offers the installed package format (deb, rpm, pacman or AppImage) and skips empty links.
- A Linux app installed without a package gets a manual download offer instead of no answer.
- `X-Download-Token` is no longer sent to another host after a redirect.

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
