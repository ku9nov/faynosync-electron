import { FaynoSyncUpdater } from './updater';
import type { FaynoSyncUpdaterOptions } from './types';

export const initFaynoSync = (options: FaynoSyncUpdaterOptions): FaynoSyncUpdater => {
  const updater = new FaynoSyncUpdater(options);
  updater.start();
  return updater;
};

export { FaynoSyncUpdater } from './updater';
export type {
  CheckContext,
  DownloadProgress,
  FaynoSyncUpdaterEvents,
  FaynoSyncUpdaterOptions,
  Logger,
  ReportEventOptions,
  UpdateChannels,
  UpdateErrorPhase,
  UpdateInfo,
  UpdaterUI,
} from './types';
// Re-exported because @faynosync/sdk-js may be installed nested and not importable by the app.
export type { ReportEvent, ReportEventType, ReportResponse } from '@faynosync/sdk-js';
