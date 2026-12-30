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

That is all for the default native UI: a check on startup, a check when the main window gains focus (at most every 30 minutes), a confirmation dialog, a progress window and a restart prompt. Critical releases download without asking, with a red progress window and a warning restart prompt. Releases without an electron-builder feed open the installer download in the browser, and so does a download that failed because of the network. Only `https` links from the server are used. Any of these dialogs can be replaced, see [Custom dialogs](#custom-dialogs).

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
| `downloadToken` | | Download token of a private app in `strict` mode. A token is valid for one channel, so with `channels.beta` pass one per channel: `{ stable: '...', beta: '...' }`. Without `beta` no token is sent on the beta channel; a plain string is sent on both. Sent as `X-Download-Token` with the check and with electron-updater requests to the feed's origin; a redirect to another host does not get it. |
| `owner`, `appName` | required | App owner and name in faynoSync. |
| `version` | `app.getVersion()` | Version reported to faynoSync. |
| `channels` | `{ stable: 'stable' }` | Channel names. Setting `beta` adds a "Receive Beta Updates" checkbox to the menu; the choice is stored in `userData`. Switching drops the update of the previous channel and checks again; on macOS an update already handed to Squirrel.Mac still installs. |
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
| `dialogs` | | Replaces individual native dialogs. See [Custom dialogs](#custom-dialogs). |
| `productName` | `app.getName()` | Name used in dialogs. |
| `logger` | `console` | Any `{ info, warn, error }` logger, e.g. `electron-log`. |
| `timeoutMs` | `15000` | faynoSync request timeout. |

## Custom dialogs

With the default `ui: 'native'`, `dialogs` replaces only the dialogs you pass; the rest, the progress window and all update logic stay as they are. Use it for your own texts and translations, a rendered changelog, or a modal in your own window.

| Hook | Called when | Return |
| --- | --- | --- |
| `confirmDownload(info)` | An update is available and is not downloaded automatically. | `true` downloads it. |
| `confirmInstall({ version, critical })` | The update is downloaded, and again on every `checkForUpdates()` call until it is installed. | `true` restarts now; otherwise it installs on quit. |
| `confirmManualDownload(info)` | The release has no electron-builder feed, or electron-updater cannot update this installation (on Linux, an app installed without a package). | `true` opens `info.manualDownloadUrl`. |
| `upToDate({ version, unsupportedVersion })` | A user-initiated check finds nothing to install. `unsupportedVersion` is set when a newer version needs a newer OS. | |
| `busy({ phase })` | The user asks for a check while one is running or an update waits for a decision (`'check'`), or an update is downloading (`'download'`). | |
| `error({ error, phase, manualDownloadUrl })` | A download, an installation or a user-initiated check fails. `manualDownloadUrl` is the installer to offer, set only when a download failed because of the network. | |

Hooks may return a value or a promise. A hook that throws or rejects counts as "Later".

A modal in the renderer, through your own IPC:

```ts
const askRenderer = (channel: string, payload: unknown): Promise<boolean> =>
  new Promise((resolve) => {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return resolve(false);
    ipcMain.once(`${channel}:reply`, (_event, answer: boolean) => resolve(answer === true));
    win.webContents.send(channel, payload);
  });

const updater = initFaynoSync({
  ...options,
  getWindow: () => mainWindow,
  dialogs: {
    confirmDownload: (info) => askRenderer('update:confirm-download', info),
    confirmInstall: (context) => askRenderer('update:confirm-install', context),
  },
});
```

Always settle the promise: until `confirmDownload` returns, the update waits for a decision and background checks are skipped.

## Custom UI

For a fully custom flow, set `ui: 'none'` and drive your own UI from events. `dialogs` is not used then:

```ts
const updater = initFaynoSync({ ...options, ui: 'none', checkOnStartup: false });

updater.on('update-available', (info) => {
  // info: { currentVersion, version, changelog, critical, source, downloadable, manualDownloadUrl }
  // downloadable === false: electron-updater cannot install it, offer info.manualDownloadUrl instead (may be null).
});
updater.on('update-not-available', ({ manual, unsupportedVersion }) => {});
updater.on('download-progress', ({ percent, transferred, total, bytesPerSecond }) => {});
updater.on('update-downloaded', ({ version }) => {});
updater.on('update-error', ({ error, phase, manual }) => {}); // phase: 'check' | 'download' | 'install'

// Actions for your buttons:
updater.checkForUpdates(true); // true = user-initiated
updater.downloadUpdate();
updater.dismissUpdate();       // "Later"
updater.quitAndInstall();
```

With `checkOnStartup: false`, run the first check once your renderer listens, e.g. on `did-finish-load`.

An update the user has not decided on blocks background checks; a manual check re-emits `update-available`. A manual check during a check or a download emits nothing, so show the state from the events you already have. A downloaded update is also installed when the app quits; until then every check, background ones included, emits `update-downloaded` again.

After an `install` error on macOS the update is gone and the next check starts over. On Windows and Linux it stays downloaded, and `quitAndInstall()` can be called again.

## Testing in development

By default nothing is checked while the app is not packaged (`electron .`). Set `allowDevChecks: !app.isPackaged` to try the flow against a real faynoSync server:

- `http://localhost` links from the server are accepted too.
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
