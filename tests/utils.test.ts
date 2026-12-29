import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UpdateResponse } from '@faynosync/sdk-js';
import { feedBaseURL, firstLine, formatDetail, isNetworkError, manualDownloadURL, resolveArch } from '../src/utils';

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

  it.each(['', 'not a url', 'http://cdn.example.com/latest.yml', 'http://localhost/latest.yml', 'file:///tmp/latest.yml'])(
    "returns null for the link '%s'",
    (url) => {
      expect(feedBaseURL(response([{ package: 'yml', url }]))).toBeNull();
    }
  );

  it.each(['localhost', '127.0.0.1', '[::1]'])('allows http on %s only on request', (host) => {
    expect(feedBaseURL(response([{ package: 'yml', url: `http://${host}:9000/a/latest.yml` }]), true)).toBe(`http://${host}:9000/a/`);
  });

  it('does not treat a lookalike host as localhost', () => {
    expect(feedBaseURL(response([{ package: 'yml', url: 'http://localhost.example.com/latest.yml' }]), true)).toBeNull();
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

  it.each(['', 'file:///C:/calc.exe', 'http://example.com/app.exe'])("skips the link '%s'", (url) => {
    const res = response([{ package: 'exe', url }], 'https://example.com/page');
    expect(manualDownloadURL(res, 'win32')).toBe('https://example.com/page');
  });

  describe('on Linux', () => {
    const packages = response(['deb', 'rpm', 'pacman', 'AppImage'].map((pkg) => ({ package: pkg, url: `${base}/app.${pkg}` })));
    const original = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    const { APPIMAGE, SNAP } = process.env;
    let resources: string;

    beforeEach(() => {
      resources = fs.mkdtempSync(path.join(os.tmpdir(), 'faynosync-'));
      Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true });
      delete process.env.APPIMAGE;
      delete process.env.SNAP;
    });
    afterEach(() => {
      fs.rmSync(resources, { recursive: true });
      if (original) Object.defineProperty(process, 'resourcesPath', original);
      else delete (process as { resourcesPath?: string }).resourcesPath;
      if (APPIMAGE !== undefined) process.env.APPIMAGE = APPIMAGE;
      if (SNAP !== undefined) process.env.SNAP = SNAP;
    });

    it.each(['deb', 'rpm', 'pacman'])('offers the installed format: %s', (type) => {
      fs.writeFileSync(path.join(resources, 'package-type'), type);
      expect(manualDownloadURL(packages, 'linux')).toBe(`${base}/app.${type}`);
    });

    it('does not offer another format', () => {
      fs.writeFileSync(path.join(resources, 'package-type'), 'rpm');
      expect(manualDownloadURL(response([{ package: 'deb', url: `${base}/app.deb` }]), 'linux')).toBeNull();
    });

    it('offers the AppImage to an AppImage', () => {
      process.env.APPIMAGE = '/opt/app.AppImage';
      expect(manualDownloadURL(packages, 'linux')).toBe(`${base}/app.AppImage`);
    });
  });
});

describe('isNetworkError', () => {
  it.each([
    [new Error('net::ERR_INTERNET_DISCONNECTED'), true],
    [new Error('Cannot download "https://example.com/a.zip", status 503'), true],
    [Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }), true],
    [new Error('net::ERR_CERT_DATE_INVALID'), false],
    [new Error('net::ERR_SSL_PROTOCOL_ERROR'), false],
    [Object.assign(new Error('sha512 mismatch'), { code: 'ERR_CHECKSUM_MISMATCH' }), false],
    [new Error('Cannot execute Get-AuthenticodeSignature'), false],
  ])('%s: %s', (error, expected) => {
    expect(isNetworkError(error)).toBe(expected);
  });
});

describe('firstLine', () => {
  it('drops everything after the first line', () => {
    expect(firstLine('failed\nHeaders: {}')).toBe('failed');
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
