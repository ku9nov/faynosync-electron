import type { UpdateResponse } from '@faynosync/sdk-js';
import { feedBaseURL, formatDetail, manualDownloadURL, resolveArch } from '../src/utils';

const response = (packageUrls: { package: string; url: string }[], updateUrl = ''): UpdateResponse => ({
  updateAvailable: true,
  updateUrl,
  changelog: '',
  critical: false,
  isIntermediateRequired: false,
  possibleRollback: false,
  packageUrls,
  source: 'api',
});

const base = 'https://cdn.example.com/electron-builder/App-admin/1.0.5/stable/darwin/universal';

describe('resolveArch', () => {
  it('uses the override for the platform', () => {
    expect(resolveArch('darwin', 'arm64', { darwin: 'universal' })).toBe('universal');
  });

  it('falls back to the system arch', () => {
    expect(resolveArch('win32', 'x64', { darwin: 'universal' })).toBe('x64');
    expect(resolveArch('darwin', 'arm64')).toBe('arm64');
  });
});

describe('feedBaseURL', () => {
  it('returns the directory of the yml', () => {
    expect(feedBaseURL(response([{ package: 'yml', url: `${base}/latest-mac.yml` }]))).toBe(`${base}/`);
  });

  it('returns null without a yml', () => {
    expect(feedBaseURL(response([{ package: 'dmg', url: `${base}/app.dmg` }]))).toBeNull();
  });
});

describe('manualDownloadURL', () => {
  it('prefers the platform installer order', () => {
    const res = response([
      { package: 'zip', url: `${base}/app.zip` },
      { package: 'dmg', url: `${base}/app.dmg` },
    ]);
    expect(manualDownloadURL(res, 'darwin')).toBe(`${base}/app.dmg`);
  });

  it('falls back to updateUrl', () => {
    expect(manualDownloadURL(response([], 'https://example.com/page'), 'linux')).toBe('https://example.com/page');
  });

  it('returns null when nothing is downloadable', () => {
    expect(manualDownloadURL(response([]), 'win32')).toBeNull();
  });
});

describe('formatDetail', () => {
  it('returns the text without a changelog', () => {
    expect(formatDetail('text', '')).toBe('text');
  });

  it('truncates a long changelog', () => {
    expect(formatDetail('text', 'abcdef', 3)).toBe('text\n\nabc…');
  });
});
