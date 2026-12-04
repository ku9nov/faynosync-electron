import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from './types';

// File names match the original super-wallet implementation so migrating keeps the user's channel and device id.
const SETTINGS_FILE = 'update-settings.json';
const DEVICE_ID_FILE = '.device-id';

export interface UpdateSettings {
  betaChannel: boolean;
}

const userDataPath = (file: string): string => path.join(app.getPath('userData'), file);

export const readSettings = (logger: Logger): UpdateSettings => {
  const settings: UpdateSettings = { betaChannel: false };
  try {
    const settingsPath = userDataPath(SETTINGS_FILE);
    if (fs.existsSync(settingsPath)) {
      const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      settings.betaChannel = saved.betaChannel === true;
    }
  } catch (error) {
    logger.error('[faynoSync] unable to read update settings:', error);
  }
  return settings;
};

export const writeSettings = (settings: UpdateSettings, logger: Logger): void => {
  try {
    fs.writeFileSync(userDataPath(SETTINGS_FILE), JSON.stringify(settings));
  } catch (error) {
    logger.error('[faynoSync] unable to save update settings:', error);
  }
};

export const readDeviceId = (logger: Logger): string => {
  const deviceIdPath = userDataPath(DEVICE_ID_FILE);
  try {
    if (fs.existsSync(deviceIdPath)) {
      const saved = fs.readFileSync(deviceIdPath, 'utf-8').trim();
      if (saved) return saved;
    }
    const deviceId = randomUUID();
    fs.writeFileSync(deviceIdPath, deviceId);
    return deviceId;
  } catch (error) {
    logger.error('[faynoSync] unable to persist device id:', error);
    return randomUUID();
  }
};
