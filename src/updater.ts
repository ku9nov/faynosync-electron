import { EventEmitter } from 'node:events';
import {
  app,
  autoUpdater as nativeUpdater,
  dialog,
  shell,
  type BrowserWindow,
  type MenuItemConstructorOptions,
  type MessageBoxOptions,
  type MessageBoxReturnValue,
} from 'electron';
// Named import keeps `autoUpdater` a lazy property access in the CJS output.
import { autoUpdater, CancellationToken, type UpdateInfo as FeedInfo } from 'electron-updater';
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
  DownloadTokens,
  FaynoSyncUpdaterEvents,
  FaynoSyncUpdaterOptions,
  Logger,
  InstallPromptContext,
  ReportEventOptions,
  UpdateErrorContext,
  UpdateErrorPhase,
  UpdateInfo,
  UpToDateContext,
} from './types';
import {
  feedBaseURL,
  firstLine,
  formatDetail,
  hasFeed,
  isNetworkError,
  manualDownloadURL,
  resolveArch,
} from './utils';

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

// Electron adds the NSError domain to errors of the native macOS updater.
const isSquirrelError = (error: Error): boolean => typeof (error as { domain?: unknown }).domain === 'string';

export class FaynoSyncUpdater extends EventEmitter<FaynoSyncUpdaterEvents> {
  // Shared with the app so reportEvent and other calls reuse the same configuration.
  readonly client: Client;
  private readonly logger: Logger;
  private readonly productName: string;
  private readonly version: string;
  private readonly nativeUI: boolean;
  private readonly downloadTokens: Partial<DownloadTokens>;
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
  private installing = false;
  // Changes on every reset, so answers and events of a dropped update can be told apart.
  private round = 0;
  // The round electron-updater works for: its events carry no id.
  private activeRound: number | null = null;
  private activeCheck: Promise<void> | null = null;
  private activeDownload: Promise<void> | null = null;
  private cancellation: CancellationToken | null = null;
  private installOnQuitSuspended = false;
  private restartListeners: (() => void)[] = [];
  private feedOrigin: string | null = null;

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
    const { downloadToken } = options;
    this.downloadTokens =
      typeof downloadToken === 'string' ? { stable: downloadToken, beta: downloadToken } : (downloadToken ?? {});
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
    if (this.hasDownloadToken()) app.whenReady().then(this.keepTokenOnFeedOrigin);
    this.registerUpdaterEvents();

    if (this.focusCheckIntervalMs() > 0) {
      // The first window focus comes right after launch; the startup check (or the app's own) covers it.
      this.lastCheckAt = Date.now();
      app.on('browser-window-focus', (_event, window) => {
        const main = this.mainWindow();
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
    const manual = this.state === 'checking' && this.isManualCheck;
    this.dropUpdate();
    this.checkForUpdates(manual);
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
    this.logger.info('[faynoSync] check for updates', { interactive });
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
      this.notify('update-downloaded', { version: this.downloadedVersion });
      if (this.nativeUI) await this.promptInstall({ version: this.downloadedVersion, critical: this.downloadedCritical }, false);
      return;
    }

    // An announced update waits for the user's decision; a manual check only re-announces it.
    if (this.state === 'available' && this.availableInfo) {
      if (interactive) {
        this.notify('update-available', this.availableInfo);
        if (this.nativeUI) await this.showBusy({ phase: 'check' });
      }
      return;
    }

    if (this.state === 'checking' || this.state === 'downloading') {
      if (interactive && this.nativeUI) await this.showBusy({ phase: this.state === 'downloading' ? 'download' : 'check' });
      return;
    }

    this.state = 'checking';
    this.isManualCheck = interactive;
    this.lastCheckAt = Date.now();
    const round = this.round;
    this.notify('checking', { manual: interactive });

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
        downloadToken: this.currentDownloadToken(),
      });
    } catch (error) {
      if (round === this.round) this.fail('check', error);
      return;
    }
    if (round !== this.round) return;

    this.logger.info('[faynoSync] check result', {
      updateAvailable: response.updateAvailable,
      critical: response.critical,
      source: response.source,
    });
    this.logger.info('[faynoSync] package URLs', response.packageUrls);

    if (!response.updateAvailable) {
      this.notAvailable();
      return;
    }

    const feedURL = feedBaseURL(response, this.allowLoopback());
    this.logger.info('[faynoSync] feed', feedURL);
    if (!feedURL) {
      if (hasFeed(response)) this.logger.warn('[faynoSync] ignoring the feed: its link is not a valid https URL');
      await this.offerManualDownload(response);
      return;
    }

    // electron-updater joins a check that is still running, and that one reads the previous feed.
    if (this.activeCheck) await this.activeCheck;
    if (round !== this.round) return;

    this.pendingResponse = response;
    this.activeRound = round;
    this.feedOrigin = new URL(feedURL).origin;
    if (this.hasDownloadToken()) this.setTokenHeader(this.currentDownloadToken());
    // Object storage answers a multi-range request with the whole file, and electron-updater only knows that
    // for s3.amazonaws.com URLs; a private app's URL is the faynoSync API, so differential download fell back to full.
    autoUpdater.setFeedURL({ provider: 'generic', url: feedURL, useMultipleRangeRequest: false });
    // The outcome is handled by the listeners in registerUpdaterEvents.
    this.activeCheck = autoUpdater
      .checkForUpdates()
      .then(
        (result) => {
          // `null` means the updater is inactive (on Linux, an app installed without a package) and no event will follow.
          if (!result && round === this.round) void this.offerManualDownload(response);
        },
        () => undefined
      )
      .finally(() => {
        this.activeCheck = null;
      });
  };

  // Starts the download of an update announced by 'update-available'. Needed only when it was not started
  // automatically (autoDownload, critical update or the native confirmation dialog).
  downloadUpdate = (): void => {
    if (this.state !== 'available') {
      this.logger.warn(`[faynoSync] downloadUpdate ignored in state '${this.state}'`);
      return;
    }
    this.state = 'downloading';
    if (!this.activeDownload) {
      this.startDownload();
      return;
    }
    // electron-updater would join the previous download, which is still being cancelled after a channel switch.
    const round = this.round;
    this.activeRound = null;
    this.activeDownload.then(() => {
      if (round === this.round) this.startDownload();
    });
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
    // On Windows and Linux a repeated call makes electron-updater run the installer again when the app quits.
    // On macOS it is harmless, and needed when a window refused to close the first time.
    if (this.installing && process.platform !== 'darwin') {
      this.logger.warn('[faynoSync] quitAndInstall ignored: the installation has already started');
      return;
    }
    this.installing = true;
    try {
      this.options.onBeforeQuitAndInstall?.();
    } catch (error) {
      this.logger.error('[faynoSync] onBeforeQuitAndInstall failed:', error);
    }
    const round = this.round;
    setImmediate(() => {
      if (round === this.round) this.restart();
      else this.logger.warn('[faynoSync] quitAndInstall ignored: the update has been dropped');
    });
  };

  // MacUpdater restarts the app from a Squirrel.Mac listener that it never removes: a later update would trigger it too.
  private restart = (): void => {
    if (process.platform !== 'darwin') {
      // Silent, otherwise an NSIS installer with oneClick: false shows its whole wizard on every update.
      autoUpdater.quitAndInstall(true, true);
      return;
    }
    const before = nativeUpdater.listeners('update-downloaded');
    autoUpdater.quitAndInstall();
    const added = nativeUpdater.listeners('update-downloaded').filter((listener) => !before.includes(listener));
    this.restartListeners.push(...(added as (() => void)[]));
  };

  private startDownload = (): void => {
    this.activeRound = this.round;
    this.cancellation = new CancellationToken();
    try {
      if (this.nativeUI) this.createProgressBar(this.availableInfo?.critical === true);
      // Failures are reported through the 'error' listener.
      this.activeDownload = autoUpdater
        .downloadUpdate(this.cancellation)
        .then(
          () => undefined,
          () => undefined
        )
        .finally(() => {
          this.activeDownload = null;
        });
    } catch (error) {
      // On Windows and Linux a feed without files or checksums throws right here and emits no 'error'.
      this.fail('download', error);
    }
  };

  private registerUpdaterEvents = (): void => {
    autoUpdater.on('error', this.onUpdaterError);

    autoUpdater.on('update-available', async (updateInfo) => {
      this.logger.info('[faynoSync] update-available', updateInfo.version);
      if (!this.isActive('checking') || !this.pendingResponse) return;

      const round = this.round;
      const awaitsDecision = (): boolean => round === this.round && this.state === 'available';
      const info = this.toUpdateInfo(this.pendingResponse, updateInfo.version, true);
      this.state = 'available';
      this.availableInfo = info;
      this.notify('update-available', info);
      if (!awaitsDecision()) return;

      if (info.critical || this.options.autoDownload) {
        this.downloadUpdate();
      } else if (this.nativeUI) {
        const download = await this.confirmDownload(info);
        // The update may have been downloaded, dismissed or dropped while the dialog was open.
        if (!awaitsDecision()) return;
        if (download) this.downloadUpdate();
        else this.reset();
      }
    });

    autoUpdater.on('update-not-available', async (updateInfo) => {
      this.logger.info('[faynoSync] update-not-available');
      if (!this.isActive('checking')) return;

      const round = this.round;
      const unsupported = await this.needsNewerOS(updateInfo);
      if (round === this.round) this.notAvailable(unsupported ? updateInfo.version : undefined);
    });

    autoUpdater.on('download-progress', ({ percent, transferred, total, bytesPerSecond }) => {
      if (!this.isActive('downloading')) return;
      this.notify('download-progress', { percent, transferred, total, bytesPerSecond });
      if (!this.nativeUI) return;
      this.mainWindow()?.setProgressBar(percent / 100);
      if (this.progressBar?.isInProgress()) this.progressBar.value = Math.round(percent);
    });

    autoUpdater.on('update-downloaded', (updateInfo) => {
      this.logger.info('[faynoSync] update-downloaded', updateInfo.version);
      if (!this.isActive('downloading')) {
        this.logger.warn(`[faynoSync] ignoring a downloaded update in state '${this.state}'`);
        // Otherwise MacUpdater hands it to Squirrel.Mac, and if Squirrel.Mac could not be set up, downloadUpdate() never settles.
        if (this.state !== 'downloaded') this.suspendInstallOnQuit();
        return;
      }
      // electron-updater reads the flag right after this event, so the update installs on quit again.
      if (this.installOnQuitSuspended) {
        autoUpdater.autoInstallOnAppQuit = true;
        this.installOnQuitSuspended = false;
      }
      this.progressBar?.setCompleted();
      const critical = this.availableInfo?.critical === true;
      this.reset();
      this.state = 'downloaded';
      this.downloadedVersion = updateInfo.version;
      this.downloadedCritical = critical;
      this.notify('update-downloaded', { version: updateInfo.version });
      if (this.nativeUI) this.promptInstall({ version: updateInfo.version, critical }, true);
    });
  };

  private onUpdaterError = (cause: unknown): void => {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    // Squirrel.Mac is still busy with the update, which stays installable.
    if (error.message.includes(IGNORED_ERROR)) {
      this.logger.warn(`[faynoSync] ignoring '${IGNORED_ERROR}'`);
      return;
    }
    if (this.state === 'downloaded') {
      this.installFailed(error);
      return;
    }
    // An early Squirrel.Mac error comes twice, forwarded as is and through the rejected download; the second one ends here.
    const running = this.isActive('checking') || this.isActive('downloading');
    if (!running || isSquirrelError(error)) {
      this.logger.warn(`[faynoSync] ignoring an error in state '${this.state}':`, error);
      return;
    }
    this.fail(this.state === 'downloading' ? 'download' : 'check', error);
  };

  private onAppFocus = (): void => {
    // Focus returns whenever an update dialog closes, so checking on every focus would re-prompt right after "Later".
    if (this.state === 'downloaded') {
      this.logger.info('[faynoSync] skipping the focus check: an update is downloaded', this.downloadedVersion);
      return;
    }
    if (Date.now() - this.lastCheckAt < this.focusCheckIntervalMs()) {
      this.logger.info('[faynoSync] skipping the focus check: the last one was too recent', this.lastCheckAt);
      return;
    }
    this.checkForUpdates();
  };

  private notAvailable = (unsupportedVersion?: string): void => {
    const manual = this.isManualCheck;
    const unsupported = unsupportedVersion ? { unsupportedVersion } : {};
    this.reset();
    this.notify('update-not-available', { manual, ...unsupported });
    if (manual && this.nativeUI) this.showUpToDate({ version: this.version, ...unsupported });
  };

  // electron-updater reports such a release as "not available", without the reason.
  private needsNewerOS = async (feed: FeedInfo): Promise<boolean> => {
    if (!feed.minimumSystemVersion) return false;
    try {
      const newer = autoUpdater.currentVersion.compare(feed.version) < 0;
      return newer && !(await autoUpdater.isUpdateSupported(feed));
    } catch {
      return false;
    }
  };

  private fail = (phase: UpdateErrorPhase, cause: unknown): void => {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    const manual = this.isManualCheck;
    const offerInstaller = phase === 'download' && isNetworkError(error);
    const manualDownloadUrl = offerInstaller ? (this.availableInfo?.manualDownloadUrl ?? null) : null;
    this.logger.error(`[faynoSync] ${phase} failed:`, error);
    this.reset();
    this.notify('update-error', { error, phase, manual });

    // A failed download is always reported: the user explicitly asked for it.
    if (this.nativeUI && (phase === 'download' || manual)) this.showError({ error, phase, manualDownloadUrl });
  };

  private installFailed = (error: Error): void => {
    const isMac = process.platform === 'darwin';
    // On Windows and Linux the installer is already on disk: this is a failed cache write or a cancelled install on quit.
    if (!isMac && !this.installing) {
      this.logger.warn('[faynoSync] keeping the downloaded update after an error:', error);
      return;
    }
    this.logger.error('[faynoSync] install failed:', error);
    this.installing = false;
    // Squirrel.Mac dropped the update and quitAndInstall would wait for it forever. Elsewhere it can be retried.
    if (isMac) this.reset();
    this.notify('update-error', { error, phase: 'install', manual: false });
    if (this.nativeUI) this.showError({ error, phase: 'install', manualDownloadUrl: null });
  };

  // An update of the previous channel must be neither offered nor installed on quit.
  private dropUpdate = (): void => {
    this.cancellation?.cancel();
    if (this.state === 'downloading' || this.state === 'downloaded') this.suspendInstallOnQuit();
    this.reset();
  };

  // Lasts until the next update is downloaded.
  private suspendInstallOnQuit = (): void => {
    if (!autoUpdater.autoInstallOnAppQuit) return;
    autoUpdater.autoInstallOnAppQuit = false;
    this.installOnQuitSuspended = true;
  };

  private reset = (): void => {
    // A completed bar closes itself once its finish animation is done.
    if (this.progressBar && !this.progressBar.isCompleted()) this.progressBar.close();
    this.progressBar = null;
    this.round += 1;
    this.state = 'idle';
    this.installing = false;
    this.restartListeners.forEach((listener) => nativeUpdater.removeListener('update-downloaded', listener));
    this.restartListeners = [];
    this.cancellation = null;
    this.isManualCheck = false;
    this.pendingResponse = null;
    this.availableInfo = null;
    this.downloadedVersion = null;
    this.downloadedCritical = false;
    if (this.nativeUI) this.mainWindow()?.setProgressBar(-1);
  };

  private isActive = (state: UpdateState): boolean => this.state === state && this.activeRound === this.round;

  // An exception in the app's listener must not leave the updater in the middle of a transition.
  private notify = <K extends keyof FaynoSyncUpdaterEvents>(event: K, payload: FaynoSyncUpdaterEvents[K][0]): void => {
    try {
      (this as EventEmitter).emit(event, payload);
    } catch (error) {
      this.logger.error(`[faynoSync] '${event}' listener failed:`, error);
    }
  };

  private mainWindow = (): BrowserWindow | null => {
    const window = this.options.getWindow?.();
    return window && !window.isDestroyed() ? window : null;
  };

  private allowLoopback = (): boolean => this.options.allowDevChecks === true;

  private hasDownloadToken = (): boolean => Boolean(this.downloadTokens.stable || this.downloadTokens.beta);

  // electron-updater keeps the headers between checks, so the token of the previous channel has to be removed.
  private setTokenHeader = (token: string | undefined): void => {
    const { [DOWNLOAD_TOKEN_HEADER]: _previous, ...headers } = autoUpdater.requestHeaders ?? {};
    autoUpdater.requestHeaders = token ? { ...headers, [DOWNLOAD_TOKEN_HEADER]: token } : headers;
  };

  // On a redirect to another host electron-updater drops only the credential headers it knows, and a private app's
  // download redirects to the storage.
  private keepTokenOnFeedOrigin = (): void => {
    autoUpdater.netSession.webRequest.onBeforeSendHeaders(({ url, requestHeaders }, callback) => {
      if (new URL(url).origin === this.feedOrigin) {
        callback({ requestHeaders });
        return;
      }
      const headers = Object.entries(requestHeaders).filter(
        ([name]) => name.toLowerCase() !== DOWNLOAD_TOKEN_HEADER.toLowerCase()
      );
      callback({ requestHeaders: Object.fromEntries(headers) });
    });
  };

  private toUpdateInfo = (response: UpdateResponse, version: string | undefined, downloadable: boolean): UpdateInfo => ({
    currentVersion: this.version,
    version,
    changelog: response.changelog,
    critical: response.critical,
    source: response.source,
    downloadable,
    manualDownloadUrl: manualDownloadURL(response, process.platform, this.allowLoopback()),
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

  private offerManualDownload = async (response: UpdateResponse): Promise<void> => {
    const manual = this.isManualCheck;
    const info = this.toUpdateInfo(response, undefined, false);
    this.reset();
    this.notify('update-available', info);
    if (this.nativeUI) await this.promptManualDownload(info, manual);
  };

  private promptManualDownload = async (info: UpdateInfo, manual: boolean): Promise<void> => {
    const url = info.manualDownloadUrl;
    if (!url) {
      this.logger.warn('[faynoSync] update is available but has no download URL');
      const error = new Error('An update is available, but it has no valid download link.');
      if (manual) await this.showError({ error, phase: 'check', manualDownloadUrl: null });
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

  private showUpToDate = (context: UpToDateContext): Promise<void> => {
    const custom = this.options.dialogs?.upToDate;
    return this.ask('upToDate', () => (custom ? custom(context) : this.nativeUpToDate(context)), undefined);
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

  private nativeUpToDate = async ({ unsupportedVersion }: UpToDateContext): Promise<void> => {
    if (unsupportedVersion) {
      await this.showMessage({
        type: 'info',
        message: `${this.productName} ${unsupportedVersion} needs a newer operating system.`,
        detail: `Update the operating system to install it. You are using ${this.productName} ${this.version}.`,
      });
      return;
    }
    await this.showMessage({
      type: 'info',
      message: "You're up to date!",
      detail: `${this.productName} ${this.version} is the latest version.`,
    });
  };

  private nativeBusy = async (): Promise<void> => {
    // On macOS a second sheet waits until the open download dialog is answered, and a message without a window
    // blocks the main process, so bring the open dialog to the front instead.
    const win = this.mainWindow();
    if (process.platform === 'darwin' && this.state === 'available' && !this.options.dialogs?.confirmDownload && win) {
      win.show();
      return;
    }
    await this.showMessage({
      type: 'info',
      message: "An update is already in progress. Please wait until it's finished.",
    });
  };

  private nativeError = async ({ error, phase, manualDownloadUrl }: UpdateErrorContext): Promise<void> => {
    // The full message is in the log.
    const reason = firstLine(error.message);
    if (phase === 'check') {
      await this.showMessage({ type: 'error', message: 'Unable to check for updates.', detail: reason });
      return;
    }
    if (phase === 'install') {
      await this.showMessage({ type: 'error', message: 'The update could not be installed.', detail: reason });
      return;
    }
    if (!manualDownloadUrl) {
      dialog.showErrorBox('Update failed', `The update could not be downloaded. Please try again.\n\n${reason}`);
      return;
    }
    const { response } = await this.showMessage({
      type: 'error',
      message: 'The update could not be downloaded.',
      detail: `You can download the installer and install it manually.\n\n${reason}`,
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
    const win = this.mainWindow();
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

  private currentDownloadToken = (): string | undefined =>
    this.isBetaChannel() && this.options.channels?.beta ? this.downloadTokens.beta : this.downloadTokens.stable;

  private currentArch = (): string => resolveArch(process.platform, systemArch(), this.options.archOverrides);

  private changelogFor = (info: UpdateInfo): string => (this.options.showChangelog === false ? '' : info.changelog);

  private focusCheckIntervalMs = (): number =>
    this.options.focusCheckIntervalMs ?? DEFAULT_FOCUS_CHECK_INTERVAL_MS;
}
