import { EventEmitter } from 'node:events';
import { Client, type ReportResponse, type UpdateResponse } from '@faynosync/sdk-js';

jest.mock('electron', () => ({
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
  });
  return { autoUpdater: updater };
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

import { app, dialog, shell } from 'electron';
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

beforeEach(() => {
  jest.clearAllMocks();
  updaterMock.removeAllListeners();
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
