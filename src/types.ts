import type { BrowserWindow } from 'electron';
import type { ReportOptions, UpdateSource } from '@faynosync/sdk-js';

export interface Logger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug?(...args: unknown[]): void;
}

export interface UpdateChannels {
  readonly stable: string;
  // Enables the "Receive Beta Updates" menu checkbox when set.
  readonly beta?: string;
}

// 'native' shows Electron dialogs and a progress window; 'none' only emits events for the app's own UI.
export type UpdaterUI = 'native' | 'none';

export interface FaynoSyncUpdaterOptions {
  readonly baseURL: string;
  readonly edgeURL?: string;
  // Private faynoSync apps: sent with the check and with every electron-updater request (feed, installer, blockmaps).
  readonly downloadToken?: string;
  readonly owner: string;
  readonly appName: string;
  // Defaults to app.getVersion().
  readonly version?: string;
  // Overrides the device id persisted in userData, e.g. when the app already tracks one.
  readonly deviceId?: string;
  // Defaults to { stable: 'stable' }.
  readonly channels?: UpdateChannels;
  // Arch to report per platform instead of process.arch, e.g. { darwin: 'universal' }.
  readonly archOverrides?: Partial<Record<NodeJS.Platform, string>>;
  // Defaults to 'native'.
  readonly ui?: UpdaterUI;
  // Download without asking. Critical updates are always downloaded. Defaults to false.
  readonly autoDownload?: boolean;
  // Minimum gap between checks triggered by window focus. 0 disables focus checks. Defaults to 30 minutes.
  readonly focusCheckIntervalMs?: number;
  // Defaults to true.
  readonly checkOnStartup?: boolean;
  // Check for updates when the app is not packaged (electron .). Installing still needs a packaged app. Defaults to false.
  readonly allowDevChecks?: boolean;
  // Native UI only. Defaults to true.
  readonly showProgressBar?: boolean;
  // Native UI only: include the release changelog in update dialogs. Defaults to true.
  readonly showChangelog?: boolean;
  // Defaults to app.getName().
  readonly productName?: string;
  readonly timeoutMs?: number;
  readonly logger?: Logger;
  // Main window: dialogs attach to it, its focus triggers checks and it shows the taskbar/dock progress.
  readonly getWindow?: () => BrowserWindow | null;
  // Runs right before quitAndInstall, e.g. to bypass a hide-on-close handler.
  readonly onBeforeQuitAndInstall?: () => void;
  // Native UI only: replaces individual dialogs, the rest stay native.
  readonly dialogs?: UpdateDialogs;
}

export interface InstallPromptContext {
  readonly version: string;
  readonly critical: boolean;
}

export interface BusyContext {
  // What is still running when the user asks for a check.
  readonly phase: 'check' | 'download';
}

export interface UpToDateContext {
  readonly version: string;
}

export interface UpdateErrorContext {
  readonly error: Error;
  readonly phase: UpdateErrorPhase;
  // Installer to offer instead, known only when a download failed.
  readonly manualDownloadUrl: string | null;
}

// Each hook replaces one native dialog. A hook that throws or rejects counts as "Later".
export interface UpdateDialogs {
  // true starts the download.
  readonly confirmDownload?: (info: UpdateInfo) => boolean | Promise<boolean>;
  // true restarts and installs now; otherwise the update is installed on quit.
  readonly confirmInstall?: (context: InstallPromptContext) => boolean | Promise<boolean>;
  // For releases without an electron-builder feed; true opens info.manualDownloadUrl in the browser.
  readonly confirmManualDownload?: (info: UpdateInfo) => boolean | Promise<boolean>;
  // After a user-initiated check finds nothing.
  readonly upToDate?: (context: UpToDateContext) => void | Promise<void>;
  // When the user asks for a check while one is running or an update is downloading.
  readonly busy?: (context: BusyContext) => void | Promise<void>;
  // After a failed download or a failed user-initiated check.
  readonly error?: (context: UpdateErrorContext) => void | Promise<void>;
}

export interface UpdateInfo {
  readonly currentVersion: string;
  // Known only for downloadable updates: it comes from the electron-builder feed.
  readonly version?: string;
  readonly changelog: string;
  readonly critical: boolean;
  readonly source: UpdateSource;
  // False when the release has no electron-builder feed and has to be installed by hand.
  readonly downloadable: boolean;
  readonly manualDownloadUrl: string | null;
}

export interface DownloadProgress {
  readonly percent: number;
  readonly transferred: number;
  readonly total: number;
  readonly bytesPerSecond: number;
}

export type UpdateErrorPhase = 'check' | 'download';

export interface CheckContext {
  // True when the user asked for the check (menu item, button), false for startup and focus checks.
  readonly manual: boolean;
}

export interface FaynoSyncUpdaterEvents {
  checking: [CheckContext];
  'update-available': [UpdateInfo];
  'update-not-available': [CheckContext];
  'download-progress': [DownloadProgress];
  'update-downloaded': [{ readonly version: string }];
  // Not named 'error' on purpose: an unhandled EventEmitter 'error' would crash the main process.
  'update-error': [{ readonly error: Error; readonly phase: UpdateErrorPhase; readonly manual: boolean }];
}

// The rest of ReportOptions is filled by FaynoSyncUpdater.report().
export type ReportEventOptions = Pick<ReportOptions, 'reportKey' | 'event' | 'details'>;
