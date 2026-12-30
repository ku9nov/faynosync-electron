import { EventEmitter } from 'node:events';
import { Client, type ReportResponse, type UpdateResponse } from '@faynosync/sdk-js';

jest.mock('electron', () => ({
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  autoUpdater: new (require('node:events').EventEmitter)(),
  app: {
    isPackaged: true,
    name: 'Test',
    getName: () => 'Test',
    getVersion: () => '1.0.0',
    getPath: () => '/tmp',
    on: jest.fn(),
    whenReady: () => new Promise(() => undefined),
  },
  dialog: { showMessageBox: jest.fn(), showErrorBox: jest.fn() },
  shell: { openExternal: jest.fn() },
}));
jest.mock('electron-updater', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter: Emitter } = require('node:events');
  const updater = new Emitter();
  Object.assign(updater, {
    setFeedURL: jest.fn(),
    checkForUpdates: jest.fn(() => Promise.resolve({})),
    downloadUpdate: jest.fn(() => Promise.resolve([])),
    quitAndInstall: jest.fn(),
    currentVersion: { compare: jest.fn(() => -1) },
    isUpdateSupported: jest.fn(() => Promise.resolve(true)),
    netSession: { webRequest: { onBeforeSendHeaders: jest.fn() } },
  });
  class CancellationToken extends Emitter {
    cancelled = false;
    cancel() {
      this.cancelled = true;
    }
  }
  return { autoUpdater: updater, CancellationToken };
});
jest.mock('electron-progressbar', () =>
  jest.fn().mockImplementation(() => ({
    on: jest.fn().mockReturnThis(),
    close: jest.fn(),
    isCompleted: () => false,
    isInProgress: () => true,
    setCompleted: jest.fn(),
  }))
);
jest.mock('../src/storage', () => ({
  readDeviceId: jest.fn(() => 'stored-id'),
  readSettings: jest.fn(() => ({ betaChannel: false })),
  writeSettings: jest.fn(),
}));

import { app, autoUpdater as nativeUpdater, dialog, shell } from 'electron';
import { autoUpdater } from 'electron-updater';
import ProgressBar from 'electron-progressbar';
import { readDeviceId, readSettings } from '../src/storage';
import { FaynoSyncUpdater } from '../src/updater';
import type { FaynoSyncUpdaterOptions } from '../src/types';

const updaterMock = autoUpdater as unknown as EventEmitter & Record<string, jest.Mock>;
const base = 'https://cdn.example.com/app/1.1.0/stable/darwin/arm64';
const options = { baseURL: 'https://api.example.com', owner: 'admin', appName: 'App' };

const response = (overrides: Partial<UpdateResponse> = {}): UpdateResponse => ({
  updateAvailable: true,
  updateUrl: '',
  changelog: '- fixes',
  critical: false,
  isIntermediateRequired: false,
  possibleRollback: false,
  packageUrls: [
    { package: 'yml', url: `${base}/latest-mac.yml` },
    { package: 'dmg', url: `${base}/app.dmg` },
  ],
  source: 'api',
  ...overrides,
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

const feedOnlyResponse = (updateUrl: string) =>
  response({ packageUrls: [{ package: 'yml', url: `${base}/latest-mac.yml` }], updateUrl });

const withPlatform = (platform: NodeJS.Platform, fn: () => void) => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
};

const messageBoxCalls = () =>
  (jest.mocked(dialog.showMessageBox).mock.calls as unknown as [Electron.MessageBoxOptions][]).map(([opts]) => opts);

const itemKeys = (items: Electron.MenuItemConstructorOptions[]) => items.map((item) => item.role ?? item.label ?? item.type);

const setup = (extra: Partial<FaynoSyncUpdaterOptions> = {}, res: UpdateResponse | Error = response()) => {
  const updater = new FaynoSyncUpdater({ ...options, logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }, ...extra });
  updater.start();
  const check = jest.spyOn(updater.client, 'checkForUpdates');
  if (res instanceof Error) check.mockRejectedValue(res);
  else check.mockResolvedValue(res);
  const events: [string, unknown][] = [];
  for (const name of ['checking', 'update-available', 'update-not-available', 'download-progress', 'update-downloaded', 'update-error'] as const) {
    updater.on(name, (payload: unknown) => events.push([name, payload]));
  }
  return { updater, events, check };
};

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const usePlatform = (platform: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value: platform });

const reachDownloading = async (updater: FaynoSyncUpdater, version = '1.1.0') => {
  await updater.checkForUpdates();
  updaterMock.emit('update-available', { version });
  await flush();
};

const reachDownloaded = async (updater: FaynoSyncUpdater, version = '1.1.0') => {
  await reachDownloading(updater, version);
  updaterMock.emit('update-downloaded', { version });
  await flush();
};

const named = (events: [string, unknown][], name: string) => events.filter(([event]) => event === name).map(([, payload]) => payload);

const answerDialogs = (button: number) =>
  jest.mocked(dialog.showMessageBox).mockResolvedValue({ response: button, checkboxChecked: false });

const testLogger = () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() });

beforeEach(() => {
  jest.clearAllMocks();
  updaterMock.removeAllListeners();
  nativeUpdater.removeAllListeners();
});

afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform);
});

describe('FaynoSyncUpdater basics', () => {
  it('exposes the configured client', () => {
    expect(new FaynoSyncUpdater(options).client).toBeInstanceOf(Client);
  });

  it('reads the persisted device id once', () => {
    const updater = new FaynoSyncUpdater(options);
    expect(updater.getDeviceId()).toBe('stored-id');
    expect(updater.getDeviceId()).toBe('stored-id');
    expect(readDeviceId).toHaveBeenCalledTimes(1);
  });

  it('prefers the deviceId option over the persisted one', () => {
    const updater = new FaynoSyncUpdater({ ...options, deviceId: 'app-id' });
    expect(updater.getDeviceId()).toBe('app-id');
    expect(readDeviceId).not.toHaveBeenCalled();
  });

  it.each(['baseURL', 'owner', 'appName'] as const)('requires %s', (key) => {
    expect(() => new FaynoSyncUpdater({ ...options, [key]: '' })).toThrow(key);
  });

  it('does not check on the first window focus after launch', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      const { check } = setup({ ui: 'none', checkOnStartup: false });
      const calls = (app.on as unknown as jest.Mock).mock.calls as [string, () => void][];
      const onFocus = calls.find(([name]) => name === 'browser-window-focus')![1];

      onFocus();
      expect(check).not.toHaveBeenCalled();

      jest.advanceTimersByTime(30 * 60 * 1000 + 1);
      onFocus();
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('sends the arch override and device id to faynoSync', async () => {
    const { updater, check } = setup({ archOverrides: { [process.platform]: 'universal' }, ui: 'none' });
    await updater.checkForUpdates();
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ arch: 'universal', deviceId: 'stored-id', version: '1.0.0' }));
  });

  it('sends the download token with the check and with electron-updater requests', async () => {
    const mock = updaterMock as unknown as Record<string, unknown>;
    mock.requestHeaders = { 'X-Existing': '1' };
    const { updater, check } = setup({ ui: 'none', downloadToken: 'fnd_secret' });
    await updater.checkForUpdates();
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ downloadToken: 'fnd_secret' }));
    expect(mock.requestHeaders).toEqual({ 'X-Existing': '1', 'X-Download-Token': 'fnd_secret' });
    delete mock.requestHeaders;
  });

  it('leaves electron-updater headers alone without a download token', () => {
    setup({ ui: 'none' });
    expect((updaterMock as unknown as Record<string, unknown>).requestHeaders).toBeUndefined();
  });

  describe('unpacked app', () => {
    const electronApp = app as { isPackaged: boolean };

    beforeEach(() => {
      electronApp.isPackaged = false;
      delete (updaterMock as unknown as Record<string, unknown>).forceDevUpdateConfig;
    });
    afterEach(() => {
      electronApp.isPackaged = true;
    });

    it('skips the check by default', async () => {
      const { updater, check } = setup({ ui: 'none' });
      await updater.checkForUpdates();
      expect(check).not.toHaveBeenCalled();
      expect((updaterMock as unknown as Record<string, unknown>).forceDevUpdateConfig).toBeUndefined();
    });

    it('checks with allowDevChecks and forces the dev config in electron-updater', async () => {
      const { updater, check } = setup({ ui: 'none', allowDevChecks: true });
      await updater.checkForUpdates();
      expect(check).toHaveBeenCalledTimes(1);
      expect((updaterMock as unknown as Record<string, unknown>).forceDevUpdateConfig).toBe(true);
    });
  });
});

describe('menus', () => {
  const betaOptions = { ...options, channels: { stable: 'stable', beta: 'nightly' } };

  it('offers the beta toggle only when a beta channel is set', () => {
    expect(itemKeys(new FaynoSyncUpdater(options).menuItems())).toEqual(['Check for Updates…']);
    expect(itemKeys(new FaynoSyncUpdater(betaOptions).menuItems())).toEqual(['Check for Updates…', 'Receive Beta Updates']);
  });

  it('puts the update items in the app menu on macOS', () => {
    withPlatform('darwin', () => {
      const [appMenu, ...rest] = new FaynoSyncUpdater(betaOptions).menuTemplate();
      expect(appMenu.label).toBe('Test');
      expect(itemKeys(appMenu.submenu as Electron.MenuItemConstructorOptions[])).toEqual([
        'about', 'Check for Updates…', 'Receive Beta Updates', 'separator', 'services', 'separator',
        'hide', 'hideOthers', 'unhide', 'separator', 'quit',
      ]);
      expect(itemKeys(rest)).toEqual(['fileMenu', 'editMenu', 'viewMenu', 'windowMenu']);
    });
  });

  it('puts the update items in Help on Windows and Linux', () => {
    withPlatform('win32', () => {
      const template = new FaynoSyncUpdater(betaOptions).menuTemplate();
      expect(itemKeys(template)).toEqual(['fileMenu', 'editMenu', 'viewMenu', 'windowMenu', 'help']);
      const help = template[template.length - 1];
      expect(help.label).toBe('Help');
      expect(itemKeys(help.submenu as Electron.MenuItemConstructorOptions[])).toEqual(['Check for Updates…', 'Receive Beta Updates']);
    });
  });
});

describe('report', () => {
  it('fills the fields an update check uses, including the current channel and arch override', async () => {
    jest.mocked(readSettings).mockReturnValueOnce({ betaChannel: true });
    const updater = new FaynoSyncUpdater({
      ...options,
      channels: { stable: 'stable', beta: 'nightly' },
      archOverrides: { [process.platform]: 'universal' },
    });
    const reportEvent = jest.spyOn(updater.client, 'reportEvent').mockResolvedValue({} as ReportResponse);

    await updater.report({ reportKey: 'key', event: { type: 'crash', reason: 'boom' }, details: { a: 1 } });

    expect(reportEvent).toHaveBeenCalledWith({
      reportKey: 'key',
      event: { type: 'crash', reason: 'boom' },
      details: { a: 1 },
      deviceId: 'stored-id',
      appName: 'App',
      version: '1.0.0',
      channel: 'nightly',
      platform: process.platform,
      arch: 'universal',
    });
  });
});

describe("ui: 'none'", () => {
  it('announces an update and waits for downloadUpdate', async () => {
    const { updater, events } = setup({ ui: 'none' });
    await updater.checkForUpdates(true);
    expect(updaterMock.setFeedURL).toHaveBeenCalledWith({ provider: 'generic', url: `${base}/`, useMultipleRangeRequest: false });

    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();

    expect(events).toContainEqual([
      'update-available',
      expect.objectContaining({ version: '1.1.0', currentVersion: '1.0.0', downloadable: true, changelog: '- fixes' }),
    ]);
    expect(updaterMock.downloadUpdate).not.toHaveBeenCalled();
    expect(dialog.showMessageBox).not.toHaveBeenCalled();

    updater.downloadUpdate();
    expect(updaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it('downloads right away with autoDownload', async () => {
    const { updater } = setup({ ui: 'none', autoDownload: true });
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();
    expect(updaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it('downloads a critical update without asking', async () => {
    const { updater } = setup({ ui: 'none' }, response({ critical: true }));
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();
    expect(updaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it('blocks background checks while an update awaits a decision', async () => {
    const { updater, events, check } = setup({ ui: 'none' });
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();

    await updater.checkForUpdates();
    expect(check).toHaveBeenCalledTimes(1);

    await updater.checkForUpdates(true);
    expect(check).toHaveBeenCalledTimes(1);
    expect(events.filter(([name]) => name === 'update-available')).toHaveLength(2);

    updater.dismissUpdate();
    await updater.checkForUpdates();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('forwards progress and allows install only once downloaded', async () => {
    const onBefore = jest.fn();
    const { updater, events } = setup({ ui: 'none', autoDownload: true, onBeforeQuitAndInstall: onBefore });
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();

    updater.quitAndInstall();
    expect(onBefore).not.toHaveBeenCalled();

    updaterMock.emit('download-progress', { percent: 50, transferred: 5, total: 10, bytesPerSecond: 1 });
    updaterMock.emit('update-downloaded', { version: '1.1.0' });
    expect(events).toContainEqual(['download-progress', { percent: 50, transferred: 5, total: 10, bytesPerSecond: 1 }]);
    expect(events).toContainEqual(['update-downloaded', { version: '1.1.0' }]);

    updater.quitAndInstall();
    await flush();
    expect(onBefore).toHaveBeenCalledTimes(1);
    expect(updaterMock.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('announces a manual-only update when there is no feed', async () => {
    const { updater, events, check } = setup({ ui: 'none' }, response({ packageUrls: [{ package: 'dmg', url: `${base}/app.dmg` }] }));
    await updater.checkForUpdates();
    const platformUrl = process.platform === 'darwin' ? `${base}/app.dmg` : null;
    expect(events).toContainEqual(['update-available', expect.objectContaining({ downloadable: false, manualDownloadUrl: platformUrl })]);
    expect(updaterMock.setFeedURL).not.toHaveBeenCalled();

    await updater.checkForUpdates();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('reports not-available with the manual flag', async () => {
    const { updater, events } = setup({ ui: 'none' }, response({ updateAvailable: false }));
    await updater.checkForUpdates(true);
    expect(events).toContainEqual(['update-not-available', { manual: true }]);
  });

  it('reports a failed check', async () => {
    const { updater, events } = setup({ ui: 'none' }, new Error('offline'));
    await updater.checkForUpdates();
    expect(events).toContainEqual(['update-error', expect.objectContaining({ phase: 'check', manual: false })]);
    expect(dialog.showErrorBox).not.toHaveBeenCalled();
  });

  it('reports a failed download', async () => {
    const { updater, events } = setup({ ui: 'none', autoDownload: true });
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();
    updaterMock.emit('error', new Error('socket hang up'));
    expect(events).toContainEqual(['update-error', expect.objectContaining({ phase: 'download' })]);
  });
});

describe("ui: 'native'", () => {
  it('drops the update when the user picks Later', async () => {
    jest.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false });
    const { updater, check } = setup();
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();

    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
    expect(updaterMock.downloadUpdate).not.toHaveBeenCalled();
    await updater.checkForUpdates();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('downloads after Download and shows an error box when it fails without an installer to offer', async () => {
    jest.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false });
    const { updater } = setup({}, feedOnlyResponse(''));
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();
    expect(updaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(jest.mocked(ProgressBar).mock.calls[0][0]).not.toHaveProperty('style');

    updaterMock.emit('error', new Error('socket hang up'));
    expect(dialog.showErrorBox).toHaveBeenCalledTimes(1);
  });

  it('offers the installer when a download fails', async () => {
    jest.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false });
    const { updater } = setup({ autoDownload: true }, feedOnlyResponse('https://example.com/download'));
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();

    updaterMock.emit('error', new Error('socket hang up'));
    await flush();

    expect(dialog.showErrorBox).not.toHaveBeenCalled();
    expect(messageBoxCalls()[0]).toEqual(expect.objectContaining({ type: 'error', buttons: ['Download Manually', 'Close'] }));
    expect(shell.openExternal).toHaveBeenCalledWith('https://example.com/download');
  });

  it.each([
    [undefined, true],
    [false, false],
  ])('showChangelog %s shows the changelog: %s', async (showChangelog, shown) => {
    jest.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false });
    const { updater } = setup({ showChangelog });
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();
    expect(messageBoxCalls()[0].detail?.includes('- fixes')).toBe(shown);
  });

  it('marks a critical update in the progress window and the restart prompt', async () => {
    jest.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false });
    const { updater } = setup({}, response({ critical: true }));
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();

    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(jest.mocked(ProgressBar).mock.calls[0][0]).toEqual(
      expect.objectContaining({ text: 'Downloading critical update...', style: expect.objectContaining({ value: { background: '#d32f2f' } }) })
    );

    updaterMock.emit('update-downloaded', { version: '1.1.0' });
    await flush();
    await updater.checkForUpdates();

    const prompts = messageBoxCalls();
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      expect(prompt).toEqual(expect.objectContaining({ type: 'warning', message: expect.stringContaining('critical') }));
    }
  });

  it('opens the installer for a manual-only update', async () => {
    jest.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false });
    const { updater } = setup({}, response({ packageUrls: [], updateUrl: 'https://example.com/download' }));
    await updater.checkForUpdates();
    expect(shell.openExternal).toHaveBeenCalledWith('https://example.com/download');
  });

  it('tells a manual check that a download is running', async () => {
    const { updater } = setup({ autoDownload: true });
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();

    await updater.checkForUpdates(true);
    expect(messageBoxCalls()[0].message).toContain('already in progress');
  });

  it('ignores the Squirrel.Mac race error', async () => {
    const { updater, events } = setup();
    await updater.checkForUpdates();
    updaterMock.emit('error', new Error('The command is disabled and cannot be executed'));
    expect(events.some(([name]) => name === 'update-error')).toBe(false);
    expect(dialog.showErrorBox).not.toHaveBeenCalled();
  });
});

describe('dialogs hooks', () => {
  it('replaces the download confirmation', async () => {
    const confirmDownload = jest.fn().mockResolvedValue(true);
    const { updater } = setup({ dialogs: { confirmDownload } });
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();

    expect(confirmDownload).toHaveBeenCalledWith(expect.objectContaining({ version: '1.1.0', changelog: '- fixes' }));
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(updaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it('treats a failing hook as Later', async () => {
    const confirmDownload = jest.fn().mockRejectedValue(new Error('renderer gone'));
    const { updater, check } = setup({ dialogs: { confirmDownload } });
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();

    expect(updaterMock.downloadUpdate).not.toHaveBeenCalled();
    await updater.checkForUpdates();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('replaces the restart prompt and installs on true', async () => {
    const confirmInstall = jest.fn().mockReturnValue(true);
    const { updater } = setup({ autoDownload: true, dialogs: { confirmInstall } }, response({ critical: true }));
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();
    updaterMock.emit('update-downloaded', { version: '1.1.0' });
    await flush();
    await flush();

    expect(confirmInstall).toHaveBeenCalledWith({ version: '1.1.0', critical: true });
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(updaterMock.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('replaces the manual download prompt', async () => {
    const confirmManualDownload = jest.fn().mockResolvedValue(true);
    const { updater } = setup({ dialogs: { confirmManualDownload } }, response({ packageUrls: [], updateUrl: 'https://example.com/download' }));
    await updater.checkForUpdates();

    expect(confirmManualDownload).toHaveBeenCalledWith(expect.objectContaining({ downloadable: false }));
    expect(shell.openExternal).toHaveBeenCalledWith('https://example.com/download');
  });

  it('replaces the up-to-date message for manual checks only', async () => {
    const upToDate = jest.fn();
    const { updater } = setup({ dialogs: { upToDate } }, response({ updateAvailable: false }));
    await updater.checkForUpdates();
    expect(upToDate).not.toHaveBeenCalled();

    await updater.checkForUpdates(true);
    expect(upToDate).toHaveBeenCalledWith({ version: '1.0.0' });
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it('replaces the error dialog and passes the installer URL', async () => {
    const error = jest.fn();
    const { updater } = setup({ autoDownload: true, dialogs: { error } }, feedOnlyResponse('https://example.com/download'));
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();
    updaterMock.emit('error', new Error('socket hang up'));

    expect(error).toHaveBeenCalledWith({
      error: expect.objectContaining({ message: 'socket hang up' }),
      phase: 'download',
      manualDownloadUrl: 'https://example.com/download',
    });
    expect(dialog.showErrorBox).not.toHaveBeenCalled();
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it('replaces the busy message for manual checks only', async () => {
    const busy = jest.fn();
    const { updater } = setup({ autoDownload: true, dialogs: { busy } });
    await updater.checkForUpdates();

    await updater.checkForUpdates();
    expect(busy).not.toHaveBeenCalled();
    await updater.checkForUpdates(true);
    expect(busy).toHaveBeenLastCalledWith({ phase: 'check' });

    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();
    await updater.checkForUpdates(true);
    expect(busy).toHaveBeenLastCalledWith({ phase: 'download' });
    expect(busy).toHaveBeenCalledTimes(2);
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it("is not used with ui: 'none'", async () => {
    const confirmDownload = jest.fn().mockResolvedValue(true);
    const { updater } = setup({ ui: 'none', dialogs: { confirmDownload } });
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();
    expect(confirmDownload).not.toHaveBeenCalled();
  });
});

describe('manual download after a failed download', () => {
  const failed = async (error: Error) => {
    answerDialogs(0);
    const { updater } = setup({ autoDownload: true }, feedOnlyResponse('https://example.com/download'));
    await reachDownloading(updater);
    updaterMock.emit('error', error);
    await flush();
  };

  it.each([
    ['checksum mismatch', Object.assign(new Error('sha512 checksum mismatch'), { code: 'ERR_CHECKSUM_MISMATCH' })],
    ['wrong signature', Object.assign(new Error('not signed by the application owner'), { code: 'ERR_UPDATER_INVALID_SIGNATURE' })],
    ['signature check that did not run', new Error('Cannot execute Get-AuthenticodeSignature: Error: spawn EPERM')],
    ['certificate error', new Error('net::ERR_CERT_AUTHORITY_INVALID')],
  ])('is not offered after a %s', async (_name, error) => {
    await failed(error);
    expect(dialog.showErrorBox).toHaveBeenCalledTimes(1);
    expect(shell.openExternal).not.toHaveBeenCalled();
  });

  it.each([
    ['network error', new Error('net::ERR_CONNECTION_RESET')],
    ['HTTP error', Object.assign(new Error('Cannot download "https://cdn.example.com/app.zip", status 404: Not Found'), { code: 'HTTP_ERROR_404' })],
  ])('is offered after a %s', async (_name, error) => {
    await failed(error);
    expect(shell.openExternal).toHaveBeenCalledWith('https://example.com/download');
  });

  it('is not passed to the error hook after a failed signature check', async () => {
    const error = jest.fn();
    const { updater } = setup({ autoDownload: true, dialogs: { error } }, feedOnlyResponse('https://example.com/download'));
    await reachDownloading(updater);
    updaterMock.emit('error', Object.assign(new Error('bad'), { code: 'ERR_UPDATER_INVALID_SIGNATURE' }));
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ phase: 'download', manualDownloadUrl: null }));
  });
});

describe('links from the server', () => {
  it.each(['file:///C:/Windows/System32/calc.exe', 'smb://host/share/app.exe', 'http://example.com/app.exe'])(
    'never opens %s',
    async (url) => {
      answerDialogs(0);
      const { updater, events } = setup({}, response({ packageUrls: [], updateUrl: url }));
      await updater.checkForUpdates(true);
      expect(shell.openExternal).not.toHaveBeenCalled();
      expect(named(events, 'update-available')).toEqual([expect.objectContaining({ manualDownloadUrl: null })]);
      expect(messageBoxCalls()).toEqual([expect.objectContaining({ type: 'error', message: 'Unable to check for updates.' })]);
    }
  );

  it('does not use an http feed', async () => {
    const packageUrls = [{ package: 'yml', url: 'http://cdn.example.com/app/latest.yml' }];
    const { updater, events } = setup({ ui: 'none' }, response({ packageUrls }));
    await updater.checkForUpdates();
    expect(updaterMock.setFeedURL).not.toHaveBeenCalled();
    expect(named(events, 'update-available')).toEqual([expect.objectContaining({ downloadable: false })]);
  });

  it('uses an http feed on localhost only with allowDevChecks', async () => {
    const local = response({ packageUrls: [{ package: 'yml', url: 'http://localhost:9000/app/latest.yml' }] });
    await setup({ ui: 'none' }, local).updater.checkForUpdates();
    expect(updaterMock.setFeedURL).not.toHaveBeenCalled();
    await setup({ ui: 'none', allowDevChecks: true }, local).updater.checkForUpdates();
    expect(updaterMock.setFeedURL).toHaveBeenCalledWith(expect.objectContaining({ url: 'http://localhost:9000/app/' }));
  });

  it.each(['', 'not a url'])("does not get stuck on the yml link '%s'", async (url) => {
    const { updater, events, check } = setup({ ui: 'none' }, response({ packageUrls: [{ package: 'yml', url }] }));
    await updater.checkForUpdates();
    expect(named(events, 'update-available')).toEqual([expect.objectContaining({ downloadable: false })]);
    await updater.checkForUpdates();
    expect(check).toHaveBeenCalledTimes(2);
  });
});

describe('errors after update-downloaded', () => {
  const squirrelError = (message = 'Cannot update while running on a read-only volume') =>
    Object.assign(new Error(message), { code: 8, domain: 'SQRLUpdaterErrorDomain' });

  it('reports a Squirrel.Mac error once and starts clean', async () => {
    usePlatform('darwin');
    answerDialogs(1);
    const { updater, events, check } = setup({ autoDownload: true });
    await reachDownloaded(updater);
    const error = squirrelError();
    updaterMock.emit('error', error);
    updaterMock.emit('error', error);
    await flush();

    expect(named(events, 'update-error')).toEqual([{ error, phase: 'install', manual: false }]);
    expect(messageBoxCalls().filter(({ type }) => type === 'error')).toEqual([
      expect.objectContaining({ message: 'The update could not be installed.' }),
    ]);
    await updater.checkForUpdates();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('does not hand an update to Squirrel.Mac after its setup has failed', async () => {
    usePlatform('darwin');
    const flags = updaterMock as unknown as { autoInstallOnAppQuit: boolean };
    const { updater, events } = setup({ ui: 'none', autoDownload: true });
    await reachDownloading(updater);
    // MacUpdater.updateDownloaded: setFeedURL reports the error, then the update is announced and the flag is read.
    updaterMock.emit('error', new Error('Could not get code signature for running application'));
    updaterMock.emit('update-downloaded', { version: '1.1.0' });
    expect(flags.autoInstallOnAppQuit).toBe(false);
    expect(named(events, 'update-downloaded')).toEqual([]);

    await reachDownloaded(updater);
    expect(flags.autoInstallOnAppQuit).toBe(true);
    expect(named(events, 'update-downloaded')).toEqual([{ version: '1.1.0' }]);
  });

  it('keeps the update when Squirrel.Mac is busy', async () => {
    usePlatform('darwin');
    const { updater, events } = setup({ ui: 'none', autoDownload: true });
    await reachDownloaded(updater);
    updaterMock.emit('error', new Error('The command is disabled and cannot be executed'));
    expect(named(events, 'update-error')).toEqual([]);
    updater.quitAndInstall();
    await flush();
    expect(updaterMock.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('reports a cancelled Linux install and lets the user retry', async () => {
    usePlatform('linux');
    const { updater, events } = setup({ ui: 'none', autoDownload: true });
    await reachDownloaded(updater);
    updater.quitAndInstall();
    await flush();
    updaterMock.emit('error', new Error('Command pkexec exited with code 126'));
    expect(named(events, 'update-error')).toEqual([expect.objectContaining({ phase: 'install' })]);

    updater.quitAndInstall();
    await flush();
    expect(updaterMock.quitAndInstall).toHaveBeenCalledTimes(2);
  });

  it.each(['win32', 'linux'] as const)('keeps the update on %s when nothing is being installed', async (platform) => {
    usePlatform(platform);
    answerDialogs(1);
    const { updater, events } = setup({ autoDownload: true });
    await reachDownloaded(updater);
    updaterMock.emit('error', new Error("ENOENT: no such file or directory, copyfile 'current.blockmap'"));
    await flush();

    expect(named(events, 'update-error')).toEqual([]);
    expect(messageBoxCalls()).toHaveLength(1);
    updater.quitAndInstall();
    await flush();
    expect(updaterMock.quitAndInstall).toHaveBeenCalledTimes(1);
  });
});

describe('downloadUpdate that throws', () => {
  it('reports the error and closes the progress window', async () => {
    const { updater, events, check } = setup({ autoDownload: true });
    updaterMock.downloadUpdate.mockImplementationOnce(() => {
      throw new Error('No files provided');
    });
    await reachDownloading(updater);

    expect(named(events, 'update-error')).toEqual([expect.objectContaining({ phase: 'download' })]);
    expect(jest.mocked(ProgressBar).mock.results[0].value.close).toHaveBeenCalledTimes(1);
    await updater.checkForUpdates();
    expect(check).toHaveBeenCalledTimes(2);
  });
});

describe('repeated quitAndInstall', () => {
  it.each([
    ['win32', 1],
    ['linux', 1],
    ['darwin', 2],
  ] as const)('on %s reaches electron-updater %i time(s)', async (platform, times) => {
    usePlatform(platform);
    const onBefore = jest.fn();
    const { updater } = setup({ ui: 'none', autoDownload: true, onBeforeQuitAndInstall: onBefore });
    await reachDownloaded(updater);
    updater.quitAndInstall();
    updater.quitAndInstall();
    await flush();
    expect(onBefore).toHaveBeenCalledTimes(times);
    expect(updaterMock.quitAndInstall).toHaveBeenCalledTimes(times);
  });
});

it('installs silently and relaunches the app on Windows', async () => {
  usePlatform('win32');
  const { updater } = setup({ ui: 'none', autoDownload: true });
  await reachDownloaded(updater);
  updater.quitAndInstall();
  await flush();
  expect(updaterMock.quitAndInstall).toHaveBeenCalledWith(true, true);
});

describe('restart requested before Squirrel.Mac is ready', () => {
  const squirrelError = () => Object.assign(new Error('did not pass validation'), { domain: 'SQRLCodeSignatureErrorDomain' });
  const restart = jest.fn();
  const squirrelReady = () => nativeUpdater.emit('update-downloaded');
  const start = async (extra: Partial<FaynoSyncUpdaterOptions> = {}) => {
    usePlatform('darwin');
    // MacUpdater.quitAndInstall: a new listener per call, never removed.
    updaterMock.quitAndInstall.mockImplementation(() => nativeUpdater.on('update-downloaded', () => restart()));
    const result = setup({ ui: 'none', autoDownload: true, channels: { stable: 'stable', beta: 'nightly' }, ...extra });
    await reachDownloaded(result.updater);
    return result;
  };

  afterEach(() => {
    updaterMock.quitAndInstall.mockReset();
  });

  it('restarts once Squirrel.Mac has the update', async () => {
    const { updater } = await start();
    updater.quitAndInstall();
    await flush();
    expect(restart).not.toHaveBeenCalled();
    squirrelReady();
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('does not restart for the next update after a rejected one (critical: %s)', async (critical) => {
    const answers = [true, false];
    const confirmInstall = jest.fn(async () => answers.shift()!);
    const { updater, check } = await start({ ui: 'native', dialogs: { confirmInstall, error: jest.fn() } });
    check.mockResolvedValue(response({ critical }));
    await flush();
    updaterMock.emit('error', squirrelError());
    await reachDownloaded(updater, '1.2.0');
    expect(confirmInstall).toHaveBeenCalledTimes(2);

    squirrelReady();
    expect(restart).not.toHaveBeenCalled();
  });

  it('forgets every repeated request', async () => {
    const { updater } = await start();
    updater.quitAndInstall();
    updater.quitAndInstall();
    await flush();
    updaterMock.emit('error', squirrelError());
    squirrelReady();
    expect(restart).not.toHaveBeenCalled();
  });

  it('does not restart for an update dropped with the beta channel', async () => {
    const { updater } = await start();
    updater.quitAndInstall();
    await flush();
    updater.setBetaChannel(true);
    squirrelReady();
    expect(restart).not.toHaveBeenCalled();
  });

  it('does not ask electron-updater to restart when the update is dropped right after the request', async () => {
    const { updater } = await start();
    updater.quitAndInstall();
    updater.setBetaChannel(true);
    await flush();
    expect(updaterMock.quitAndInstall).not.toHaveBeenCalled();
  });

  it.each(['win32', 'linux'] as const)('does not touch the native updater on %s', async (platform) => {
    const { updater } = await start();
    usePlatform(platform);
    const listeners = jest.spyOn(nativeUpdater, 'listeners');
    updater.quitAndInstall();
    await flush();
    expect(updaterMock.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(listeners).not.toHaveBeenCalled();
    listeners.mockRestore();
  });

  it('keeps the listeners of other code', async () => {
    const other = jest.fn();
    nativeUpdater.on('update-downloaded', other);
    const { updater } = await start();
    updater.quitAndInstall();
    await flush();
    updaterMock.emit('error', squirrelError());
    squirrelReady();
    expect(other).toHaveBeenCalledTimes(1);
  });
});

describe('setBetaChannel', () => {
  const beta = { channels: { stable: 'stable', beta: 'nightly' } };
  const flags = updaterMock as unknown as { autoInstallOnAppQuit: boolean };
  const channels = (check: jest.SpyInstance) => check.mock.calls.map(([params]) => params.channel);

  it('does not install the dropped update on quit', async () => {
    const { updater, check } = setup({ ...beta, ui: 'none', autoDownload: true });
    await reachDownloaded(updater);
    expect(flags.autoInstallOnAppQuit).toBe(true);

    updater.setBetaChannel(true);
    await flush();
    expect(flags.autoInstallOnAppQuit).toBe(false);
    expect(channels(check)).toEqual(['stable', 'nightly']);

    updaterMock.emit('update-available', { version: '1.2.0-beta' });
    await flush();
    updaterMock.emit('update-downloaded', { version: '1.2.0-beta' });
    expect(flags.autoInstallOnAppQuit).toBe(true);
  });

  it('drops the answer of a check that is still running', async () => {
    const { updater, events, check } = setup({ ...beta, ui: 'none' });
    let answer: (value: UpdateResponse) => void = () => undefined;
    check.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const first = updater.checkForUpdates(true);
    updater.setBetaChannel(true);
    answer(response({ updateAvailable: false }));
    await first;
    await flush();

    expect(channels(check)).toEqual(['stable', 'nightly']);
    expect(named(events, 'checking')).toEqual([{ manual: true }, { manual: true }]);
    expect(named(events, 'update-not-available')).toEqual([]);
  });

  it('drops the failure of a check that is still running', async () => {
    const { updater, events, check } = setup({ ...beta, ui: 'none' });
    let fail: (reason: Error) => void = () => undefined;
    check.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
    const first = updater.checkForUpdates();
    updater.setBetaChannel(true);
    fail(new Error('offline'));
    await first;
    await flush();
    expect(named(events, 'update-error')).toEqual([]);
  });

  it('waits for the running electron-updater check and ignores its result', async () => {
    const { updater, events } = setup({ ...beta, ui: 'none' });
    let finish: (value: unknown) => void = () => undefined;
    updaterMock.checkForUpdates.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await updater.checkForUpdates();
    updater.setBetaChannel(true);
    await flush();
    expect(updaterMock.setFeedURL).toHaveBeenCalledTimes(1);

    updaterMock.emit('update-available', { version: '1.1.0' });
    updaterMock.emit('update-not-available', { version: '1.0.0' });
    updaterMock.emit('error', new Error('net::ERR_CONNECTION_RESET'));
    finish({});
    await flush();
    expect(events.filter(([name]) => name !== 'checking')).toEqual([]);
    expect(updaterMock.setFeedURL).toHaveBeenCalledTimes(2);

    updaterMock.emit('update-available', { version: '1.2.0-beta' });
    expect(named(events, 'update-available')).toEqual([expect.objectContaining({ version: '1.2.0-beta' })]);
  });

  it('ignores a Squirrel.Mac error of the dropped update', async () => {
    usePlatform('darwin');
    const { updater, events } = setup({ ...beta, ui: 'none', autoDownload: true });
    await reachDownloaded(updater);
    updater.setBetaChannel(true);
    await flush();
    updaterMock.emit('error', Object.assign(new Error('disk full'), { domain: 'NSPOSIXErrorDomain' }));
    updaterMock.emit('update-available', { version: '1.2.0-beta' });
    expect(named(events, 'update-error')).toEqual([]);
    expect(named(events, 'update-available')).toHaveLength(2);
  });

  it('ignores the open download dialog of the previous channel', async () => {
    const { updater, check } = setup(beta);
    let click: (value: Electron.MessageBoxReturnValue) => void = () => undefined;
    jest.mocked(dialog.showMessageBox).mockReturnValueOnce(new Promise((resolve) => (click = resolve)));
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    updater.setBetaChannel(true);
    click({ response: 0, checkboxChecked: false });
    await flush();

    expect(channels(check)).toEqual(['stable', 'nightly']);
    expect(updaterMock.downloadUpdate).not.toHaveBeenCalled();
  });

  it('cancels a running download and starts the next one after it', async () => {
    const { updater, check } = setup({ ...beta, ui: 'none', autoDownload: true });
    let stop: (reason: Error) => void = () => undefined;
    updaterMock.downloadUpdate.mockReturnValueOnce(new Promise((_resolve, reject) => (stop = reject)));
    await reachDownloading(updater);
    updater.setBetaChannel(true);
    await flush();
    expect(channels(check)).toEqual(['stable', 'nightly']);
    expect(updaterMock.downloadUpdate.mock.calls[0][0].cancelled).toBe(true);

    updaterMock.emit('update-available', { version: '1.2.0-beta' });
    await flush();
    expect(updaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
    stop(new Error('cancelled'));
    await flush();
    expect(updaterMock.downloadUpdate).toHaveBeenCalledTimes(2);
  });
});

describe('destroyed window', () => {
  const throwing = () => {
    throw new TypeError('Object has been destroyed');
  };
  const getWindow = () =>
    ({ isDestroyed: () => true, isVisible: throwing, setProgressBar: throwing }) as unknown as Electron.BrowserWindow;

  it('does not break a download', async () => {
    answerDialogs(1);
    const { updater, events } = setup({ autoDownload: true, getWindow });
    await reachDownloading(updater);
    updaterMock.emit('download-progress', { percent: 50, transferred: 5, total: 10, bytesPerSecond: 1 });
    updaterMock.emit('update-downloaded', { version: '1.1.0' });
    await flush();

    expect(named(events, 'update-downloaded')).toEqual([{ version: '1.1.0' }]);
    expect(messageBoxCalls()).toEqual([expect.objectContaining({ buttons: ['Restart Now', 'Later'] })]);
  });
});

describe('exceptions in the app code', () => {
  const boom = () => {
    throw new Error('boom');
  };

  it("continues the check after a failing 'checking' listener", async () => {
    const { updater, check } = setup({ ui: 'none' });
    updater.on('checking', boom);
    await updater.checkForUpdates();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("asks about the download after a failing 'update-available' listener", async () => {
    answerDialogs(0);
    const { updater } = setup();
    updater.on('update-available', boom);
    // electron-updater does not await the handler, so its rejection has to be observed here.
    const [handler] = updaterMock.listeners('update-available');
    await updater.checkForUpdates();
    await expect(handler({ version: '1.1.0' })).resolves.toBeUndefined();
    expect(updaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it("does not throw into electron-updater from an 'update-downloaded' listener", async () => {
    const logger = testLogger();
    const { updater } = setup({ ui: 'none', autoDownload: true, logger });
    updater.on('update-downloaded', boom);
    await reachDownloading(updater);
    expect(() => updaterMock.emit('update-downloaded', { version: '1.1.0' })).not.toThrow();
    expect(logger.error).toHaveBeenCalledWith("[faynoSync] 'update-downloaded' listener failed:", new Error('boom'));
  });

  it('restarts after a failing onBeforeQuitAndInstall', async () => {
    const { updater } = setup({ ui: 'none', autoDownload: true, onBeforeQuitAndInstall: boom });
    await reachDownloaded(updater);
    updater.quitAndInstall();
    await flush();
    expect(updaterMock.quitAndInstall).toHaveBeenCalledTimes(1);
  });
});

describe('events that do not match the state', () => {
  it('shows the busy message for a manual check while the download dialog is open', async () => {
    const busy = jest.fn();
    const { updater } = setup({ dialogs: { confirmDownload: () => new Promise(() => undefined), busy } });
    await reachDownloading(updater);
    await updater.checkForUpdates(true);
    expect(busy).toHaveBeenCalledWith({ phase: 'check' });
  });

  it.each([
    ['darwin', 1, 1],
    ['win32', 2, 0],
  ] as const)('on %s a manual check with the download dialog open shows %i dialog(s)', async (platform, dialogs, shown) => {
    usePlatform(platform);
    const show = jest.fn();
    const win = { isDestroyed: () => false, isVisible: () => true, setProgressBar: jest.fn(), show } as unknown as Electron.BrowserWindow;
    jest.mocked(dialog.showMessageBox).mockReturnValueOnce(new Promise(() => undefined));
    const { updater } = setup({ getWindow: () => win });
    await reachDownloading(updater);
    await updater.checkForUpdates(true);
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(dialogs);
    expect(show).toHaveBeenCalledTimes(shown);
  });

  it('attaches the busy message to the window during a download', async () => {
    usePlatform('darwin');
    const win = { isDestroyed: () => false, isVisible: () => true, setProgressBar: jest.fn() } as unknown as Electron.BrowserWindow;
    const { updater } = setup({ autoDownload: true, getWindow: () => win });
    await reachDownloading(updater);
    await updater.checkForUpdates(true);
    expect(dialog.showMessageBox).toHaveBeenCalledWith(win, expect.objectContaining({ message: expect.stringContaining('already in progress') }));
  });

  it("does not ask about a download the 'update-available' listener has started", async () => {
    const { updater } = setup();
    updater.on('update-available', () => updater.downloadUpdate());
    await reachDownloading(updater);
    expect(updaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it("ignores 'Later' in the dialog after the download was started elsewhere", async () => {
    let answer: (value: boolean) => void = () => undefined;
    const confirmDownload = () => new Promise<boolean>((resolve) => (answer = resolve));
    const { updater, check } = setup({ dialogs: { confirmDownload } });
    await reachDownloading(updater);
    updater.downloadUpdate();
    answer(false);
    await flush();
    await updater.checkForUpdates();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('ignores check results while downloading', async () => {
    const { updater, events, check } = setup({ ui: 'none', autoDownload: true });
    await reachDownloading(updater);
    updaterMock.emit('update-available', { version: '1.1.0' });
    updaterMock.emit('update-not-available', { version: '1.1.0' });
    await flush();
    expect(named(events, 'update-available')).toHaveLength(1);
    expect(named(events, 'update-not-available')).toEqual([]);
    await updater.checkForUpdates();
    expect(check).toHaveBeenCalledTimes(1);
    expect(updaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it('ignores download events and errors when idle', () => {
    const { updater, events } = setup({ ui: 'none' });
    updaterMock.emit('download-progress', { percent: 50, transferred: 5, total: 10, bytesPerSecond: 1 });
    updaterMock.emit('update-downloaded', { version: '1.1.0' });
    updaterMock.emit('error', new Error('late'));
    updater.quitAndInstall();
    expect(events).toEqual([]);
  });
});

describe('download token on redirects', () => {
  it('is sent only to the origin of the feed', async () => {
    const whenReady = jest.spyOn(app, 'whenReady').mockResolvedValue(undefined);
    const { updater } = setup({ ui: 'none', checkOnStartup: false, downloadToken: 'fnd_test' });
    await flush();
    await updater.checkForUpdates();
    whenReady.mockRestore();
    delete (updaterMock as unknown as Record<string, unknown>).requestHeaders;

    const { onBeforeSendHeaders } = (updaterMock.netSession as unknown as { webRequest: Record<string, jest.Mock> }).webRequest;
    expect(onBeforeSendHeaders).toHaveBeenCalledTimes(1);
    const [listener] = onBeforeSendHeaders.mock.calls[0];
    const sent = (url: string) => {
      const callback = jest.fn();
      listener({ url, requestHeaders: { 'x-download-token': 'fnd_test', Range: 'bytes=0-1' } }, callback);
      return callback.mock.calls[0][0].requestHeaders;
    };
    expect(sent(`${base}/app.zip`)).toEqual({ 'x-download-token': 'fnd_test', Range: 'bytes=0-1' });
    expect(sent('https://bucket.s3.example.com/app.zip?X-Amz-Signature=1')).toEqual({ Range: 'bytes=0-1' });
  });
});

describe('download token per channel', () => {
  const mock = updaterMock as unknown as { requestHeaders?: Record<string, string> };
  const channels = { stable: 'stable', beta: 'nightly' };
  const downloadToken = { stable: 'fnd_stable', beta: 'fnd_beta' };
  const { onBeforeSendHeaders } = (updaterMock.netSession as unknown as { webRequest: Record<string, jest.Mock> }).webRequest;

  // What electron-updater has in requestHeaders at the moment it asks for the feed.
  const feedHeaders = () => {
    const seen: (Record<string, string> | undefined)[] = [];
    updaterMock.checkForUpdates.mockImplementation(() => {
      seen.push(mock.requestHeaders);
      return Promise.resolve({});
    });
    return seen;
  };
  const checkTokens = (check: jest.SpyInstance) =>
    check.mock.calls.map(([{ channel, downloadToken: token }]) => [channel, token]);

  beforeEach(() => {
    mock.requestHeaders = { 'X-Existing': '1' };
  });
  afterEach(() => {
    delete mock.requestHeaders;
    updaterMock.checkForUpdates.mockImplementation(() => Promise.resolve({}));
  });

  it('follows the channel in the check and in electron-updater requests, both ways', async () => {
    const seen = feedHeaders();
    const { updater, check } = setup({ ui: 'none', channels, downloadToken });
    await updater.checkForUpdates();
    updater.setBetaChannel(true);
    await flush();
    updater.setBetaChannel(false);
    await flush();

    expect(checkTokens(check)).toEqual([
      ['stable', 'fnd_stable'],
      ['nightly', 'fnd_beta'],
      ['stable', 'fnd_stable'],
    ]);
    expect(seen).toEqual([
      { 'X-Existing': '1', 'X-Download-Token': 'fnd_stable' },
      { 'X-Existing': '1', 'X-Download-Token': 'fnd_beta' },
      { 'X-Existing': '1', 'X-Download-Token': 'fnd_stable' },
    ]);
  });

  it('uses the beta token from the first check when beta was chosen earlier', async () => {
    jest.mocked(readSettings).mockReturnValueOnce({ betaChannel: true });
    const seen = feedHeaders();
    const { updater, check } = setup({ ui: 'none', channels, downloadToken });
    await updater.checkForUpdates();

    expect(checkTokens(check)).toEqual([['nightly', 'fnd_beta']]);
    expect(seen).toEqual([{ 'X-Existing': '1', 'X-Download-Token': 'fnd_beta' }]);
  });

  it('uses the stable token when beta was chosen earlier but the app no longer has a beta channel', async () => {
    jest.mocked(readSettings).mockReturnValueOnce({ betaChannel: true });
    const seen = feedHeaders();
    const { updater, check } = setup({ ui: 'none', downloadToken });
    await updater.checkForUpdates();

    expect(checkTokens(check)).toEqual([['stable', 'fnd_stable']]);
    expect(seen).toEqual([{ 'X-Existing': '1', 'X-Download-Token': 'fnd_stable' }]);
  });

  it.each([{ stable: 'fnd_stable' }, { stable: 'fnd_stable', beta: '' }])(
    'does not send the stable token on a beta channel without one: %j',
    async (tokens) => {
      const seen = feedHeaders();
      const { updater, check } = setup({ ui: 'none', channels, downloadToken: tokens });
      await updater.checkForUpdates();
      updater.setBetaChannel(true);
      await flush();

      expect(check.mock.calls[1][0].downloadToken).toBeFalsy();
      expect(seen[1]).toEqual({ 'X-Existing': '1' });
    }
  );

  it('keeps the previous token until the running electron-updater check ends', async () => {
    let finish: (value: unknown) => void = () => undefined;
    updaterMock.checkForUpdates.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const { updater } = setup({ ui: 'none', channels, downloadToken });
    await updater.checkForUpdates();
    updater.setBetaChannel(true);
    await flush();
    expect(mock.requestHeaders).toEqual({ 'X-Existing': '1', 'X-Download-Token': 'fnd_stable' });

    finish({});
    await flush();
    expect(mock.requestHeaders).toEqual({ 'X-Existing': '1', 'X-Download-Token': 'fnd_beta' });
  });

  it('sends a plain string on both channels', async () => {
    const seen = feedHeaders();
    const { updater, check } = setup({ ui: 'none', channels, downloadToken: 'fnd_secret' });
    await updater.checkForUpdates();
    updater.setBetaChannel(true);
    await flush();

    expect(checkTokens(check)).toEqual([
      ['stable', 'fnd_secret'],
      ['nightly', 'fnd_secret'],
    ]);
    expect(seen).toEqual([
      { 'X-Existing': '1', 'X-Download-Token': 'fnd_secret' },
      { 'X-Existing': '1', 'X-Download-Token': 'fnd_secret' },
    ]);
  });

  it.each([
    ['only the beta token is set', { stable: '', beta: 'fnd_beta' }, 1],
    ['every token is empty', { stable: '', beta: '' }, 0],
  ])('guards redirects when %s: %j', async (_name, tokens, listeners) => {
    const whenReady = jest.spyOn(app, 'whenReady').mockResolvedValue(undefined);
    setup({ ui: 'none', checkOnStartup: false, channels, downloadToken: tokens });
    await flush();
    whenReady.mockRestore();
    expect(onBeforeSendHeaders).toHaveBeenCalledTimes(listeners);
  });
});

describe('updates electron-updater cannot install', () => {
  it('offers a manual download when electron-updater is inactive', async () => {
    answerDialogs(0);
    updaterMock.checkForUpdates.mockResolvedValueOnce(null);
    const { updater, events } = setup({}, feedOnlyResponse('https://example.com/download'));
    await updater.checkForUpdates();
    await flush();
    expect(named(events, 'update-available')).toEqual([expect.objectContaining({ downloadable: false })]);
    expect(shell.openExternal).toHaveBeenCalledWith('https://example.com/download');
  });

  it('says that the new version needs a newer OS', async () => {
    updaterMock.isUpdateSupported.mockResolvedValueOnce(false);
    const { updater, events } = setup();
    await updater.checkForUpdates(true);
    updaterMock.emit('update-not-available', { version: '1.1.0', minimumSystemVersion: '22.0.0' });
    await flush();
    expect(named(events, 'update-not-available')).toEqual([{ manual: true, unsupportedVersion: '1.1.0' }]);
    expect(messageBoxCalls()).toEqual([expect.objectContaining({ message: 'Test 1.1.0 needs a newer operating system.' })]);
  });

  it('still says "up to date" when the OS is supported', async () => {
    const { updater, events } = setup();
    await updater.checkForUpdates(true);
    updaterMock.emit('update-not-available', { version: '1.0.0', minimumSystemVersion: '22.0.0' });
    await flush();
    expect(named(events, 'update-not-available')).toEqual([{ manual: true }]);
    expect(messageBoxCalls()).toEqual([expect.objectContaining({ message: "You're up to date!" })]);
  });
});

describe('error text', () => {
  const error = () => new Error('Cannot download "https://cdn.example.com/a.zip", status 500\nHeaders: {"set-cookie":"id=1"}\n    at stack');

  it('keeps headers and stack traces out of the dialogs and in the log', async () => {
    answerDialogs(1);
    const logger = testLogger();
    const withLink = setup({ autoDownload: true, logger }, feedOnlyResponse('https://example.com/download'));
    await reachDownloading(withLink.updater);
    const failure = error();
    updaterMock.emit('error', failure);
    updaterMock.removeAllListeners();

    const withoutLink = setup({ autoDownload: true }, feedOnlyResponse(''));
    await reachDownloading(withoutLink.updater);
    updaterMock.emit('error', error());

    await setup({}, error()).updater.checkForUpdates(true);
    await flush();

    const texts = [...messageBoxCalls().map(({ detail }) => detail), jest.mocked(dialog.showErrorBox).mock.calls[0][1]];
    expect(texts).toHaveLength(3);
    for (const text of texts) {
      expect(text).toContain('status 500');
      expect(text).not.toContain('set-cookie');
    }
    expect(logger.error).toHaveBeenCalledWith('[faynoSync] download failed:', failure);
  });
});

describe('logs', () => {
  it('has the kind of the check, the package URLs and the feed', async () => {
    const logger = testLogger();
    const { updater } = setup({ ui: 'none', logger });
    await updater.checkForUpdates(true);
    expect(logger.info).toHaveBeenCalledWith('[faynoSync] check for updates', { interactive: true });
    expect(logger.info).toHaveBeenCalledWith('[faynoSync] package URLs', response().packageUrls);
    expect(logger.info).toHaveBeenCalledWith('[faynoSync] feed', `${base}/`);
  });

  it('has the reason of a skipped focus check', async () => {
    const logger = testLogger();
    const { updater } = setup({ ui: 'none', autoDownload: true, logger });
    const calls = (app.on as unknown as jest.Mock).mock.calls as [string, () => void][];
    const onFocus = calls.find(([name]) => name === 'browser-window-focus')![1];
    onFocus();
    expect(logger.info).toHaveBeenLastCalledWith(expect.stringContaining('too recent'), expect.any(Number));
    await reachDownloaded(updater);
    onFocus();
    expect(logger.info).toHaveBeenLastCalledWith(expect.stringContaining('an update is downloaded'), '1.1.0');
  });
});
