import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./mainI18n.js', () => ({ mainI18n: { t: (key: string) => key } }));

import { detectInstalledBrowsers, parseBrowserBookmarksWithFolders } from './bookmarkReader';

type Entry = { name: string; url: string };

let localAppData: string;
let userData: string;

const url = (entry: Entry) => ({ type: 'url', ...entry });

/** ブックマークバー直下と「開発」フォルダに入れたブックマークファイルを作る */
function writeBookmarks(profile: string, fileName: string, bar: Entry[], dev: Entry[] = []) {
  const dir = path.join(userData, profile);
  fs.mkdirSync(dir, { recursive: true });
  const roots = {
    bookmark_bar: {
      type: 'folder',
      name: 'ブックマーク バー',
      children: [...bar.map(url), { type: 'folder', name: '開発', children: dev.map(url) }],
    },
  };
  fs.writeFileSync(path.join(dir, fileName), JSON.stringify({ roots }), 'utf-8');
  return dir;
}

const GITHUB = { name: 'GitHub', url: 'https://github.com/' };
const ZENN = { name: 'Zenn ☆', url: 'https://zenn.dev/' };

beforeEach(() => {
  localAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'qdl-bookmark-'));
  userData = path.join(localAppData, 'Google', 'Chrome', 'User Data');
  fs.mkdirSync(userData, { recursive: true });
  vi.stubEnv('LOCALAPPDATA', localAppData);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(localAppData, { recursive: true, force: true });
});

describe('detectInstalledBrowsers', () => {
  it('Bookmarks と AccountBookmarks のどちらかがあるプロファイルを 1 回ずつ出す', async () => {
    writeBookmarks('Default', 'AccountBookmarks', [GITHUB]);
    writeBookmarks('Profile 1', 'Bookmarks', [GITHUB]);
    writeBookmarks('Profile 2', 'Bookmarks', [GITHUB]);
    writeBookmarks('Profile 2', 'AccountBookmarks', [ZENN]);
    fs.mkdirSync(path.join(userData, 'Profile 3'));

    const chrome = (await detectInstalledBrowsers()).find((b) => b.id === 'chrome');

    expect(chrome?.installed).toBe(true);
    expect(chrome?.profiles.map((p) => p.id).sort()).toEqual(['Default', 'Profile 1', 'Profile 2']);
    expect(chrome?.profiles.find((p) => p.id === 'Default')?.profilePath).toBe(
      path.join(userData, 'Default')
    );
  });
});

describe('parseBrowserBookmarksWithFolders', () => {
  it.each(['Bookmarks', 'AccountBookmarks'])('%s だけのプロファイルを読む', async (fileName) => {
    const dir = writeBookmarks('Default', fileName, [ZENN], [GITHUB]);

    expect(await parseBrowserBookmarksWithFolders(dir)).toEqual([
      { displayName: 'Zenn ☆', url: 'https://zenn.dev/', folderPath: 'bookmark_bar' },
      { displayName: 'GitHub', url: 'https://github.com/', folderPath: 'bookmark_bar/開発' },
    ]);
  });

  it('両方あればまとめ、同じフォルダの同じ URL はアカウント側の 1 件にする', async () => {
    writeBookmarks('Default', 'AccountBookmarks', [ZENN]);
    const dir = writeBookmarks(
      'Default',
      'Bookmarks',
      [{ ...ZENN, name: 'Zenn 古い名前' }],
      [ZENN]
    );

    expect(await parseBrowserBookmarksWithFolders(dir)).toEqual([
      { displayName: 'Zenn ☆', url: 'https://zenn.dev/', folderPath: 'bookmark_bar' },
      { displayName: 'Zenn ☆', url: 'https://zenn.dev/', folderPath: 'bookmark_bar/開発' },
    ]);
  });

  it('1 つのファイルの中の重複は残す', async () => {
    const dir = writeBookmarks('Default', 'Bookmarks', [GITHUB, GITHUB]);

    expect(await parseBrowserBookmarksWithFolders(dir)).toHaveLength(2);
  });

  it('片方が壊れていたら、一部だけを返さずに例外にする', async () => {
    const dir = writeBookmarks('Default', 'Bookmarks', [GITHUB]);
    fs.writeFileSync(path.join(dir, 'AccountBookmarks'), '{', 'utf-8');

    await expect(parseBrowserBookmarksWithFolders(dir)).rejects.toThrow(
      'bookmarkErrors.invalidFormat'
    );
  });

  it('ブラウザのユーザーデータの外と、ブックマークファイルの無いフォルダは断る', async () => {
    const empty = path.join(userData, 'Default');
    fs.mkdirSync(empty);

    await expect(parseBrowserBookmarksWithFolders(localAppData)).rejects.toThrow(
      'bookmarkErrors.pathNotAllowed'
    );
    await expect(parseBrowserBookmarksWithFolders(empty)).rejects.toThrow(
      'bookmarkErrors.readFailed'
    );
  });
});
