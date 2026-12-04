import type { UpdateResponse } from '@faynosync/sdk-js';

const MANUAL_DOWNLOAD_PACKAGES: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  darwin: ['dmg', 'zip'],
  win32: ['exe'],
  linux: ['deb', 'rpm', 'appimage'],
};

export const resolveArch = (
  platform: NodeJS.Platform,
  arch: string,
  overrides: Partial<Record<NodeJS.Platform, string>> = {}
): string => overrides[platform] ?? arch;

// electron-updater's generic provider appends latest(-mac).yml to this base.
export const feedBaseURL = (response: UpdateResponse): string | null => {
  const feed = response.packageUrls.find(({ package: pkg }) => pkg === 'yml');
  return feed ? new URL('.', feed.url).toString() : null;
};

export const manualDownloadURL = (
  response: UpdateResponse,
  platform: NodeJS.Platform
): string | null => {
  const preferred = MANUAL_DOWNLOAD_PACKAGES[platform] ?? [];
  for (const ext of preferred) {
    const match = response.packageUrls.find(({ package: pkg }) => pkg === ext);
    if (match) return match.url;
  }
  return response.updateUrl || null;
};

export const formatDetail = (text: string, changelog: string, maxLength = 1000): string => {
  if (!changelog) return text;
  const trimmed = changelog.length > maxLength ? `${changelog.slice(0, maxLength)}…` : changelog;
  return `${text}\n\n${trimmed}`;
};
