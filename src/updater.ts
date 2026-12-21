import { EventEmitter } from 'node:events';
import {
  app,
  dialog,
  shell,
  type BrowserWindow,
  type MenuItemConstructorOptions,
  type MessageBoxOptions,
  type MessageBoxReturnValue,
} from 'electron';
// Named import keeps `autoUpdater` a lazy property access in the CJS output.
import { autoUpdater } from 'electron-updater';
import ProgressBar from 'electron-progressbar';
import {
  Client,
  DOWNLOAD_TOKEN_HEADER,
  systemArch,
  systemPlatform,
  type ReportResponse,
  type UpdateResponse,
} from '@faynosync/sdk-js';
import { readDeviceId, readSettings, writeSettings, type UpdateSettings } from './storage';
import type {
  BusyContext,
  FaynoSyncUpdaterEvents,
  FaynoSyncUpdaterOptions,
  Logger,
  InstallPromptContext,
  ReportEventOptions,
  UpdateErrorContext,
  UpdateErrorPhase,
  UpdateInfo,
} from './types';
import { feedBaseURL, formatDetail, manualDownloadURL, resolveArch } from './utils';

const DEFAULT_FOCUS_CHECK_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 15_000;
// Raised by Squirrel.Mac when a check races an install; not actionable for the user.
const IGNORED_ERROR = 'The command is disabled and cannot be executed';
const CRITICAL_PROGRESS_STYLE = {
  text: { color: '#b71c1c' },
  bar: { background: '#f6cccc' },
  value: { background: '#d32f2f' },
};

type UpdateState = 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded';

export class FaynoSyncUpdater extends EventEmitter<FaynoSyncUpdaterEvents> {
  // Shared with the app so reportEvent and other calls reuse the same configuration.
  readonly client: Client;
  private readonly logger: Logger;
  private readonly productName: string;
  private readonly version: string;
  private readonly nativeUI: boolean;
  private deviceId: string | null;
  private settings: UpdateSettings | null = null;
  private state: UpdateState = 'idle';
  private isManualCheck = false;
  private pendingResponse: UpdateResponse | null = null;
  private availableInfo: UpdateInfo | null = null;
  private downloadedVersion: string | null = null;
  private downloadedCritical = false;
  private progressBar: ProgressBar | null = null;
  private lastCheckAt = 0;
  private started = false;

  constructor(private readonly options: FaynoSyncUpdaterOptions) {
    super();
    if (!options.baseURL) throw new Error('faynoSync: baseURL is required');
    if (!options.owner) throw new Error('faynoSync: owner is required');
    if (!options.appName) throw new Error('faynoSync: appName is required');

    this.logger = options.logger ?? console;
    this.productName = options.productName ?? app.getName();
    this.version = options.version ?? app.getVersion();
    this.nativeUI = (options.ui ?? 'native') === 'native';
    this.deviceId = options.deviceId || null;
    this.client = new Client({
      baseURL: options.baseURL,
      edgeURL: options.edgeURL,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
  }

  start = (): void => {
    if (this.started) return;
    this.started = true;

    autoUpdater.logger = this.logger;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    if (this.options.allowDevChecks) autoUpdater.forceDevUpdateConfig = true;
    if (this.options.downloadToken) {
      autoUpdater.requestHeaders = { ...autoUpdater.requestHeaders, [DOWNLOAD_TOKEN_HEADER]: this.options.downloadToken };
    }
    this.registerUpdaterEvents();

    if (this.focusCheckIntervalMs() > 0) {
      // The first window focus comes right after launch; the startup check (or the app's own) covers it.
      this.lastCheckAt = Date.now();
      app.on('browser-window-focus', (_event, window) => {
        const main = this.options.getWindow?.();
        if (!main || window === main) this.onAppFocus();
      });
    }

    if (this.options.checkOnStartup !== false) {
      app.whenReady().then(() => this.checkForUpdates());
    }
  };

  // Use this id for reportEvent too, so update checks and reports count as the same device.
  getDeviceId = (): string => {
    if (!this.deviceId) this.deviceId = readDeviceId(this.logger);
    return this.deviceId;
  };

  isBetaChannel = (): boolean => this.getSettings().betaChannel;

  setBetaChannel = (enabled: boolean): void => {
    if (!this.options.channels?.beta || enabled === this.isBetaChannel()) return;
    this.settings = { ...this.getSettings(), betaChannel: enabled };
    writeSettings(this.settings, this.logger);
    if (this.state === 'downloaded') this.reset();
    this.checkForUpdates();
  };

  menuItems = (): MenuItemConstructorOptions[] => {
    const items: MenuItemConstructorOptions[] = [
      { label: 'Check for Updates…', click: () => this.checkForUpdates(true) },
    ];
    if (this.options.channels?.beta) {
      items.push({
        label: 'Receive Beta Updates',
        type: 'checkbox',
        checked: this.isBetaChannel(),
        click: (item) => this.setBetaChannel(item.checked),
      });
    }
    return items;
  };

  // A complete application menu: update items in the app menu on macOS, in Help elsewhere. Extend it before building.
  menuTemplate = (): MenuItemConstructorOptions[] => {
    const updateItems = this.menuItems();
    const standard: MenuItemConstructorOptions[] = [
      { role: 'fileMenu' },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
    ];
    if (process.platform !== 'darwin') {
      return [...standard, { label: 'Help', role: 'help', submenu: updateItems }];
    }
    return [
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          ...updateItems,
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      ...standard,
    ];
  };

  // reportEvent with the same app, channel, platform, arch and device id as update checks.
  report = ({ reportKey, event, details }: ReportEventOptions): Promise<ReportResponse> =>
    this.client.reportEvent({
      reportKey,
      event,
      details,
      deviceId: this.getDeviceId(),
      appName: this.options.appName,
      version: this.version,
      channel: this.currentChannel(),
      platform: systemPlatform(),
      arch: this.currentArch(),
    });

  checkForUpdates = async (interactive = false): Promise<void> => {
    if (!app.isPackaged && !this.options.allowDevChecks) {
      this.logger.info('[faynoSync] skipping check: app is not packaged');
      if (interactive && this.nativeUI) {
        await this.showMessage({
          type: 'info',
          message: 'Updates are only available in the installed application.',
        });
      }
      return;
    }

    if (this.state === 'downloaded' && this.downloadedVersion) {
      this.emit('update-downloaded', { version: this.downloadedVersion });
      if (this.nativeUI) await this.promptInstall({ version: this.downloadedVersion, critical: this.downloadedCritical }, false);
      return;
    }

    // An announced update waits for the user's decision; a manual check only re-announces it.
    if (this.state === 'available' && this.availableInfo) {
      if (interactive) this.emit('update-available', this.availableInfo);
      return;
    }

    if (this.state === 'checking' || this.state === 'downloading') {
      if (interactive && this.nativeUI) await this.showBusy({ phase: this.state === 'downloading' ? 'download' : 'check' });
      return;
    }

    this.state = 'checking';
    this.isManualCheck = interactive;
    this.lastCheckAt = Date.now();
    this.emit('checking', { manual: interactive });

    let response: UpdateResponse;
    try {
      response = await this.client.checkForUpdates({
        owner: this.options.owner,
        appName: this.options.appName,
        version: this.version,
        channel: this.currentChannel(),
        platform: systemPlatform(),
        arch: this.currentArch(),
        deviceId: this.getDeviceId(),
        downloadToken: this.options.downloadToken,
      });
    } catch (error) {
      this.fail('check', error);
      return;
    }

    this.logger.info('[faynoSync] check result', {
      updateAvailable: response.updateAvailable,
      critical: response.critical,
      source: response.source,
    });

    if (!response.updateAvailable) {
      this.notAvailable();
      return;
    }

    const feedURL = feedBaseURL(response);
    if (!feedURL) {
      const info = this.toUpdateInfo(response, undefined, false);
      this.reset();
      this.emit('update-available', info);
      if (this.nativeUI) await this.promptManualDownload(info);
      return;
    }

    this.pendingResponse = response;
    // Object storage answers a multi-range request with the whole file, and electron-updater only knows that
    // for s3.amazonaws.com URLs; a private app's URL is the faynoSync API, so differential download fell back to full.
    autoUpdater.setFeedURL({ provider: 'generic', url: feedURL, useMultipleRangeRequest: false });
    // The outcome is handled by the listeners in registerUpdaterEvents.
    autoUpdater
      .checkForUpdates()
      .then((result) => {
        // `null` means the updater is inactive and no event will follow.
        if (!result) this.reset();
      })
      .catch(() => undefined);
  };

  // Starts the download of an update announced by 'update-available'. Needed only when it was not started
  // automatically (autoDownload, critical update or the native confirmation dialog).
  downloadUpdate = (): void => {
    if (this.state !== 'available') {
      this.logger.warn(`[faynoSync] downloadUpdate ignored in state '${this.state}'`);
      return;
    }
    this.state = 'downloading';
    if (this.nativeUI) this.createProgressBar(this.availableInfo?.critical === true);
    // Failures are reported through the 'error' listener.
    autoUpdater.downloadUpdate().catch(() => undefined);
  };

  // Drops an announced update the user postponed, so the next check starts clean.
  dismissUpdate = (): void => {
    if (this.state === 'available') this.reset();
  };

  quitAndInstall = (): void => {
    if (this.state !== 'downloaded') {
      this.logger.warn(`[faynoSync] quitAndInstall ignored in state '${this.state}'`);
      return;
    }
    this.options.onBeforeQuitAndInstall?.();
    setImmediate(() => autoUpdater.quitAndInstall());
  };

  private registerUpdaterEvents = (): void => {
    autoUpdater.on('error', (error) => {
      if (error.message.includes(IGNORED_ERROR)) {
        this.logger.warn(`[faynoSync] ignoring '${IGNORED_ERROR}'`);
        this.reset();
        return;
      }
      this.fail(this.state === 'downloading' ? 'download' : 'check', error);
    });

    autoUpdater.on('update-available', async (updateInfo) => {
      this.logger.info('[faynoSync] update-available', updateInfo.version);
      if (!this.pendingResponse) return;

      const info = this.toUpdateInfo(this.pendingResponse, updateInfo.version, true);
      this.state = 'available';
      this.availableInfo = info;
      this.emit('update-available', info);

      if (info.critical || this.options.autoDownload) {
        this.downloadUpdate();
      } else if (this.nativeUI) {
        if (await this.confirmDownload(info)) this.downloadUpdate();
        else this.reset();
      }
    });

    autoUpdater.on('update-not-available', () => {
      this.logger.info('[faynoSync] update-not-available');
      this.notAvailable();
    });

    autoUpdater.on('download-progress', ({ percent, transferred, total, bytesPerSecond }) => {
      this.emit('download-progress', { percent, transferred, total, bytesPerSecond });
      if (!this.nativeUI) return;
      this.options.getWindow?.()?.setProgressBar(percent / 100);
      if (this.progressBar?.isInProgress()) this.progressBar.value = Math.round(percent);
    });

    autoUpdater.on('update-downloaded', (updateInfo) => {
      this.logger.info('[faynoSync] update-downloaded', updateInfo.version);
      this.progressBar?.setCompleted();
      const critical = this.availableInfo?.critical === true;
      this.reset();
      this.state = 'downloaded';
      this.downloadedVersion = updateInfo.version;
      this.downloadedCritical = critical;
      this.emit('update-downloaded', { version: updateInfo.version });
      if (this.nativeUI) this.promptInstall({ version: updateInfo.version, critical }, true);
    });
  };

  private onAppFocus = (): void => {
    // Focus returns whenever an update dialog closes, so checking on every focus would re-prompt right after "Later".
    if (this.state === 'downloaded') return;
    if (Date.now() - this.lastCheckAt < this.focusCheckIntervalMs()) return;
    this.checkForUpdates();
  };

  private notAvailable = (): void => {
    const manual = this.isManualCheck;
    this.reset();
    this.emit('update-not-available', { manual });
    if (manual && this.nativeUI) this.showUpToDate();
  };

  private fail = (phase: UpdateErrorPhase, cause: unknown): void => {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    const manual = this.isManualCheck;
    const manualDownloadUrl = phase === 'download' ? (this.availableInfo?.manualDownloadUrl ?? null) : null;
    this.logger.error(`[faynoSync] ${phase} failed:`, error);
    this.reset();
    this.emit('update-error', { error, phase, manual });

    // A failed download is always reported: the user explicitly asked for it.
    if (this.nativeUI && (phase === 'download' || manual)) this.showError({ error, phase, manualDownloadUrl });
  };

  private reset = (): void => {
    // A completed bar closes itself once its finish animation is done.
    if (this.progressBar && !this.progressBar.isCompleted()) this.progressBar.close();
    this.progressBar = null;
    this.state = 'idle';
    this.isManualCheck = false;
    this.pendingResponse = null;
    this.availableInfo = null;
    this.downloadedVersion = null;
    this.downloadedCritical = false;
    if (this.nativeUI) this.options.getWindow?.()?.setProgressBar(-1);
  };

  private toUpdateInfo = (response: UpdateResponse, version: string | undefined, downloadable: boolean): UpdateInfo => ({
    currentVersion: this.version,
    version,
    changelog: response.changelog,
    critical: response.critical,
    source: response.source,
    downloadable,
    manualDownloadUrl: manualDownloadURL(response, process.platform),
  });

  private createProgressBar = (critical: boolean): void => {
    if (this.options.showProgressBar === false) return;
    this.progressBar?.close();

    const progressBar = new ProgressBar({
      indeterminate: false,
      title: `${this.productName} update`,
      text: critical ? 'Downloading critical update...' : 'Downloading update...',
      detail: '0 %',
      ...(critical ? { style: CRITICAL_PROGRESS_STYLE } : {}),
    });
    progressBar
      .on('completed', () => {
        progressBar.detail = 'Completed';
      })
      .on('progress', (value: number) => {
        progressBar.detail = `${value} %`;
      });

    this.progressBar = progressBar;
  };

  // A dialog that throws counts as "Later", so the updater never stays stuck in 'available'.
  private ask = async <T>(name: string, show: () => T | Promise<T>, fallback: T): Promise<T> => {
    try {
      return await show();
    } catch (error) {
      this.logger.error(`[faynoSync] ${name} dialog failed:`, error);
      return fallback;
    }
  };

  private confirmDownload = (info: UpdateInfo): Promise<boolean> => {
    const custom = this.options.dialogs?.confirmDownload;
    return this.ask('confirmDownload', () => (custom ? custom(info) : this.nativeConfirmDownload(info)), false);
  };

  private promptInstall = async (context: InstallPromptContext, justDownloaded: boolean): Promise<void> => {
    const custom = this.options.dialogs?.confirmInstall;
    const install = await this.ask(
      'confirmInstall',
      () => (custom ? custom(context) : this.nativeConfirmInstall(context, justDownloaded)),
      false
    );
    if (install) this.quitAndInstall();
  };

  private promptManualDownload = async (info: UpdateInfo): Promise<void> => {
    const url = info.manualDownloadUrl;
    if (!url) {
      this.logger.warn('[faynoSync] update is available but has no download URL');
      return;
    }
    const custom = this.options.dialogs?.confirmManualDownload;
    const open = await this.ask(
      'confirmManualDownload',
      () => (custom ? custom(info) : this.nativeConfirmManualDownload(info)),
      false
    );
    if (open) await this.openExternal(url);
  };

  private showUpToDate = (): Promise<void> => {
    const custom = this.options.dialogs?.upToDate;
    const context = { version: this.version };
    return this.ask('upToDate', () => (custom ? custom(context) : this.nativeUpToDate()), undefined);
  };

  private showBusy = (context: BusyContext): Promise<void> => {
    const custom = this.options.dialogs?.busy;
    return this.ask('busy', () => (custom ? custom(context) : this.nativeBusy()), undefined);
  };

  private showError = (context: UpdateErrorContext): Promise<void> => {
    const custom = this.options.dialogs?.error;
    return this.ask('error', () => (custom ? custom(context) : this.nativeError(context)), undefined);
  };

  private nativeConfirmDownload = async (info: UpdateInfo): Promise<boolean> => {
    const { response } = await this.showMessage({
      type: 'info',
      message: `${this.productName} ${info.version} is available.`,
      detail: formatDetail(
        'Would you like to download it now? You will be asked to restart once it is ready.',
        this.changelogFor(info)
      ),
      buttons: ['Download', 'Later'],
      defaultId: 0,
      cancelId: 1,
    });
    return response === 0;
  };

  private nativeConfirmInstall = async (
    { version, critical }: InstallPromptContext,
    justDownloaded: boolean
  ): Promise<boolean> => {
    const subject = critical ? `A critical update to ${this.productName} ${version}` : `${this.productName} ${version}`;
    const { response } = await this.showMessage({
      type: critical ? 'warning' : 'info',
      message: justDownloaded ? `${subject} has been downloaded.` : `${subject} is ready to install.`,
      detail: critical
        ? 'This update is critical. Restart the application now to apply it. Otherwise, it will be installed the next time you quit.'
        : 'Restart the application to apply the update. Otherwise, it will be installed the next time you quit.',
      buttons: ['Restart Now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    });
    return response === 0;
  };

  private nativeConfirmManualDownload = async (info: UpdateInfo): Promise<boolean> => {
    const { response } = await this.showMessage({
      type: 'info',
      message: `A new version of ${this.productName} is available.`,
      detail: formatDetail(
        'This update has to be installed manually. Would you like to download it now?',
        this.changelogFor(info)
      ),
      buttons: ['Download', 'Later'],
      defaultId: 0,
      cancelId: 1,
    });
    return response === 0;
  };

  private nativeUpToDate = async (): Promise<void> => {
    await this.showMessage({
      type: 'info',
      message: "You're up to date!",
      detail: `${this.productName} ${this.version} is the latest version.`,
    });
  };

  private nativeBusy = async (): Promise<void> => {
    await this.showMessage({
      type: 'info',
      message: "An update is already in progress. Please wait until it's finished.",
    });
  };

  private nativeError = async ({ error, phase, manualDownloadUrl }: UpdateErrorContext): Promise<void> => {
    if (phase === 'check') {
      await this.showMessage({ type: 'error', message: 'Unable to check for updates.', detail: error.message });
      return;
    }
    if (!manualDownloadUrl) {
      dialog.showErrorBox('Update failed', `The update could not be downloaded. Please try again.\n\n${error.message}`);
      return;
    }
    const { response } = await this.showMessage({
      type: 'error',
      message: 'The update could not be downloaded.',
      detail: `You can download the installer and install it manually.\n\n${error.message}`,
      buttons: ['Download Manually', 'Close'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) await this.openExternal(manualDownloadUrl);
  };

  private openExternal = async (url: string): Promise<void> => {
    try {
      await shell.openExternal(url);
    } catch (error) {
      this.logger.error('[faynoSync] unable to open the download URL:', error);
    }
  };

  private showMessage = (options: Omit<MessageBoxOptions, 'title'>): Promise<MessageBoxReturnValue> => {
    const win: BrowserWindow | null | undefined = this.options.getWindow?.();
    const fullOptions = { title: this.productName, ...options };
    // A sheet attached to a hidden window (macOS) would never be seen.
    return win?.isVisible() ? dialog.showMessageBox(win, fullOptions) : dialog.showMessageBox(fullOptions);
  };

  private getSettings = (): UpdateSettings => {
    if (!this.settings) this.settings = readSettings(this.logger);
    return this.settings;
  };

  private currentChannel = (): string => {
    const channels = this.options.channels ?? { stable: 'stable' };
    return this.isBetaChannel() && channels.beta ? channels.beta : channels.stable;
  };

  private currentArch = (): string => resolveArch(process.platform, systemArch(), this.options.archOverrides);

  private changelogFor = (info: UpdateInfo): string => (this.options.showChangelog === false ? '' : info.changelog);

  private focusCheckIntervalMs = (): number =>
    this.options.focusCheckIntervalMs ?? DEFAULT_FOCUS_CHECK_INTERVAL_MS;
}
