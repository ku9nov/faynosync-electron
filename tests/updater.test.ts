import { EventEmitter } from 'node:events';
import { Client, type UpdateResponse } from '@faynosync/sdk-js';

jest.mock('electron', () => ({
  app: {
    isPackaged: true,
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
import { readDeviceId } from '../src/storage';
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

describe("ui: 'none'", () => {
  it('announces an update and waits for downloadUpdate', async () => {
    const { updater, events } = setup({ ui: 'none' });
    await updater.checkForUpdates(true);
    expect(updaterMock.setFeedURL).toHaveBeenCalledWith({ provider: 'generic', url: `${base}/` });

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

  it('downloads after Download and shows an error box when it fails', async () => {
    jest.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false });
    const { updater } = setup();
    await updater.checkForUpdates();
    updaterMock.emit('update-available', { version: '1.1.0' });
    await flush();
    expect(updaterMock.downloadUpdate).toHaveBeenCalledTimes(1);

    updaterMock.emit('error', new Error('socket hang up'));
    expect(dialog.showErrorBox).toHaveBeenCalledTimes(1);
  });

  it('opens the installer for a manual-only update', async () => {
    jest.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false });
    const { updater } = setup({}, response({ packageUrls: [], updateUrl: 'https://example.com/download' }));
    await updater.checkForUpdates();
    expect(shell.openExternal).toHaveBeenCalledWith('https://example.com/download');
  });

  it('ignores the Squirrel.Mac race error', async () => {
    const { updater, events } = setup();
    await updater.checkForUpdates();
    updaterMock.emit('error', new Error('The command is disabled and cannot be executed'));
    expect(events.some(([name]) => name === 'update-error')).toBe(false);
    expect(dialog.showErrorBox).not.toHaveBeenCalled();
  });
});
