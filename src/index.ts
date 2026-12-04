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
  UpdateChannels,
  UpdateErrorPhase,
  UpdateInfo,
  UpdaterUI,
} from './types';
