# @faynosync/electron

Drop-in auto-update for Electron apps served by [faynoSync](https://faynosync.com). It asks faynoSync whether an update exists (edge first, API fallback, telemetry included), then hands the electron-builder feed to `electron-updater` for download, differential download and install.

## Install

```bash
npm install @faynosync/electron electron-updater
```

`electron` and `electron-updater` are peer dependencies.

## Quick start

```ts
import { app, Menu } from 'electron';
import { initFaynoSync } from '@faynosync/electron';

const updater = initFaynoSync({
  baseURL: 'https://faynosync.example.com',
  edgeURL: 'https://cdn.example.com',
  owner: 'admin',
  appName: 'my-app',
  channels: { stable: 'stable', beta: 'nightly' },
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(Menu.buildFromTemplate(updater.menuTemplate()));
});
```

That is all for the default native UI: a check on startup, a check when the main window gains focus (at most every 30 minutes), a confirmation dialog, a progress window and a restart prompt. Critical releases download without asking, with a red progress window and a warning restart prompt. Releases without an electron-builder feed open the installer download in the browser.

## Menu

`updater.menuTemplate()` returns a complete application menu:

- macOS: the app menu holds About, "Check for Updates…" and "Receive Beta Updates", then Services, Hide, Hide Others, Show All and Quit.
- Windows and Linux: the update items go into the Help menu.
- Both: the standard File, Edit, View and Window menus.

It is a plain template, so add your own menus before building it:

```ts
const template = updater.menuTemplate();
template.splice(template.length - 1, 0, { label: 'Tools', submenu: [...] });
Menu.setApplicationMenu(Menu.buildFromTemplate(template));
```

For a menu you build yourself, `updater.menuItems()` returns just the update items.

## Options

| Option | Default | Description |
| --- | --- | --- |
| `baseURL` | required | faynoSync API URL. |
| `edgeURL` | | CDN edge URL, tried before the API. |
| `owner`, `appName` | required | App owner and name in faynoSync. |
| `version` | `app.getVersion()` | Version reported to faynoSync. |
| `channels` | `{ stable: 'stable' }` | Channel names. Setting `beta` adds a "Receive Beta Updates" checkbox to the menu; the choice is stored in `userData`. |
| `archOverrides` | | Arch to report per platform, e.g. `{ darwin: 'universal' }` for universal macOS builds. |
| `ui` | `'native'` | `'none'` shows nothing and only emits events. |
| `autoDownload` | `false` | Download without asking. |
| `checkOnStartup` | `true` | Check once the app is ready. |
| `allowDevChecks` | `false` | Check for updates when the app is not packaged. See [Testing in development](#testing-in-development). |
| `focusCheckIntervalMs` | 30 minutes | Minimum gap between focus-triggered checks, counted from startup. `0` disables them. |
| `showProgressBar` | `true` | Native progress window during download. |
| `showChangelog` | `true` | Include the release changelog in native update dialogs. |
| `deviceId` | persisted UUID | Device id for telemetry and staged rollouts. |
| `getWindow` | | Main window: dialogs attach to it, its focus triggers checks, it shows dock/taskbar progress. |
| `onBeforeQuitAndInstall` | | Runs before the restart, e.g. to bypass a hide-on-close handler. |
| `productName` | `app.getName()` | Name used in dialogs. |
| `logger` | `console` | Any `{ info, warn, error }` logger, e.g. `electron-log`. |
| `timeoutMs` | `15000` | faynoSync request timeout. |

## Custom UI

Set `ui: 'none'` and drive your own UI from events:

```ts
const updater = initFaynoSync({ ...options, ui: 'none', checkOnStartup: false });

updater.on('update-available', (info) => {
  // info: { currentVersion, version, changelog, critical, source, downloadable, manualDownloadUrl }
  // downloadable === false: the release has no feed, offer info.manualDownloadUrl instead.
});
updater.on('update-not-available', ({ manual }) => {});
updater.on('download-progress', ({ percent, transferred, total, bytesPerSecond }) => {});
updater.on('update-downloaded', ({ version }) => {});
updater.on('update-error', ({ error, phase, manual }) => {}); // phase: 'check' | 'download'

// Actions for your buttons:
updater.checkForUpdates(true); // true = user-initiated
updater.downloadUpdate();
updater.dismissUpdate();       // "Later"
updater.quitAndInstall();
```

With `checkOnStartup: false`, run the first check once your renderer listens, e.g. on `did-finish-load`.

An update the user has not decided on blocks background checks; a manual check re-emits `update-available`. A downloaded update is also installed when the app quits.

## Testing in development

By default nothing is checked while the app is not packaged (`electron .`). Set `allowDevChecks: !app.isPackaged` to try the flow against a real faynoSync server:

- The check, the dialogs and the events work. faynoSync compares against `version`, which defaults to `version` in your `package.json`.
- Downloading also needs `dev-app-update.yml` next to your `package.json`, because electron-updater reads its cache directory from it:

  ```yaml
  provider: generic
  url: https://localhost
  updaterCacheDirName: my-app-updater
  ```

- Installing needs a packaged (and on macOS, signed) app. Test "Restart Now" with a real build.

## Reports and device id

`updater.report()` sends a faynoSync report with the same app name, version, current channel (stable or beta), platform, arch (including `archOverrides`) and device id as update checks, so reports and checks count as the same device:

```ts
await updater.report({
  reportKey,
  event: { type: 'crash', reason: 'renderer gone' },
  details: { exitCode: 1 },
});
```

The `ReportEvent`, `ReportEventType` and `ReportResponse` types are re-exported from this package. `updater.client` (the underlying `@faynosync/sdk-js` client) and `updater.getDeviceId()` stay available for other calls.

## Build and upload requirements

- electron-builder must emit `latest.yml` / `latest-mac.yml`, which it does only with a `publish` config. The URL is not used, faynoSync provides the feed at runtime:

  ```js
  publish: { provider: 'generic', url: 'https://localhost' },
  ```

- macOS needs the `zip` target next to `dmg` (Squirrel.Mac installs from the zip) and a signed app.
- Upload the installer, its `.blockmap` and the yml in one call with the `electron-builder` updater:

  ```bash
  faynosync upload --app my-app --version 1.2.3 --channel stable \
    --platform darwin --arch universal --updater electron-builder --publish \
    --file dist/my-app-1.2.3.dmg --file dist/my-app-1.2.3.zip \
    --file dist/my-app-1.2.3.zip.blockmap --file dist/latest-mac.yml
  ```

- Versions must be valid semver that grows with every build (e.g. `MAJOR.MINOR.BUILD_NUMBER`).
- Differential downloads need storage that answers multi-range requests with `multipart/byteranges` (S3 does). Otherwise electron-updater falls back to a full download.

## Bundled main process

If the packaged app ships only bundled output (electron-vite with `files: ['out/**']`), `node_modules` is not packaged and these packages must be bundled into the main process instead of externalized:

```ts
externalizeDepsPlugin({
  exclude: ['@faynosync/electron', '@faynosync/sdk-js', 'electron-updater', 'electron-progressbar'],
})
```

Otherwise the app fails at startup with `ERR_MODULE_NOT_FOUND`.

## License

Apache-2.0
