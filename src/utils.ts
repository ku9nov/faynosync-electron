import fs from 'node:fs';
import path from 'node:path';
import type { UpdateResponse } from '@faynosync/sdk-js';

const MANUAL_DOWNLOAD_PACKAGES: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  darwin: ['dmg', 'zip'],
  win32: ['exe'],
  linux: ['deb', 'rpm', 'appimage'],
};
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
// Certificate errors are left out on purpose: they can mean that someone tampers with the connection.
const NETWORK_ERROR_MESSAGE =
  /^(net::ERR_(?!CERT_|SSL_)|Cannot download "|Request timed out|Request has been aborted|Too many redirects|socket hang up)/;
const NETWORK_ERROR_CODE = /^(HTTP_ERROR_\d+|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE)$/;

export const resolveArch = (
  platform: NodeJS.Platform,
  arch: string,
  overrides: Partial<Record<NodeJS.Platform, string>> = {}
): string => overrides[platform] ?? arch;

// URLs come from the server response, so anything but https (file:, smb:, custom schemes) is dropped.
const trustedURL = (value: string | undefined, allowLoopback: boolean): URL | null => {
  let url: URL;
  try {
    url = new URL(value ?? '');
  } catch {
    return null;
  }
  if (url.protocol === 'https:') return url;
  return allowLoopback && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) ? url : null;
};

const feedLink = (response: UpdateResponse): string | undefined =>
  response.packageUrls.find(({ package: pkg }) => pkg === 'yml')?.url;

export const hasFeed = (response: UpdateResponse): boolean => feedLink(response) !== undefined;

// electron-updater's generic provider appends latest(-mac).yml to this base.
export const feedBaseURL = (response: UpdateResponse, allowLoopback = false): string | null => {
  const url = trustedURL(feedLink(response), allowLoopback);
  return url ? new URL('.', url).toString() : null;
};

// A package of another format does not install over this one, so only the installed format is offered.
const linuxPackages = (): readonly string[] | undefined => {
  try {
    // Written by electron-builder into deb, rpm and pacman packages; electron-updater picks its updater by it.
    return [fs.readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf-8').trim()];
  } catch {
    if (process.env.APPIMAGE) return ['appimage'];
    if (process.env.SNAP) return ['snap'];
    return MANUAL_DOWNLOAD_PACKAGES.linux;
  }
};

export const manualDownloadURL = (
  response: UpdateResponse,
  platform: NodeJS.Platform,
  allowLoopback = false
): string | null => {
  const preferred = (platform === 'linux' ? linuxPackages() : MANUAL_DOWNLOAD_PACKAGES[platform]) ?? [];
  const links = preferred.flatMap((ext) =>
    response.packageUrls.filter(({ package: pkg }) => pkg.toLowerCase() === ext).map(({ url }) => url)
  );
  for (const link of [...links, response.updateUrl]) {
    const url = trustedURL(link, allowLoopback);
    if (url) return url.toString();
  }
  return null;
};

// Only these errors say nothing about the file itself. An allowlist, because electron-updater reports some failed
// signature checks as a plain Error without a code.
export const isNetworkError = (error: Error): boolean => {
  const { code } = error as NodeJS.ErrnoException;
  return NETWORK_ERROR_MESSAGE.test(error.message) || (typeof code === 'string' && NETWORK_ERROR_CODE.test(code));
};

// electron-updater puts response headers and a stack trace into some messages.
export const firstLine = (message: string): string => message.split('\n', 1)[0];

export const formatDetail = (text: string, changelog: string, maxLength = 1000): string => {
  if (!changelog) return text;
  const trimmed = changelog.length > maxLength ? `${changelog.slice(0, maxLength)}…` : changelog;
  return `${text}\n\n${trimmed}`;
};
