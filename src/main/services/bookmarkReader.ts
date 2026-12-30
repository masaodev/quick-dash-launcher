/**
 * ブラウザのブックマークの読み取り（インストール済みブラウザの検出・ブックマークの解析・HTML ファイルの解析）
 */
import * as path from 'path';
import * as fs from 'fs';

import { dataLogger } from '@common/logger';
import { FileUtils } from '@common/utils/fileUtils';
import { parseNetscapeBookmarkHtml } from '@common/utils/netscapeBookmarkParser';
import { MAX_BOOKMARK_FILE_SIZE } from '@common/constants';
import { BrowserInfo, BrowserProfile } from '@common/types';
import type { BookmarkWithFolder } from '@common/types/bookmarkAutoImport';

import { EnvConfig } from '../config/envConfig.js';

import { mainI18n } from './mainI18n.js';

/**
 * Chromeのプリファレンスファイルの型定義
 */
interface ChromePreferences {
  profile?: {
    name?: string;
  };
}

/**
 * ブラウザブックマークのノード型定義
 */
interface BookmarkNode {
  type?: string;
  url?: string;
  name?: string;
  children?: unknown[];
}

/**
 * ブラウザブックマークファイルのデータ構造
 */
interface BookmarkData {
  roots?: Record<string, unknown>;
}

/**
 * プロファイルフォルダの中のブックマークファイル（どれか 1 つでもあれば読む）
 *
 * Chrome は、Google アカウントに保存したブックマークを `AccountBookmarks`、この端末だけのものを
 * `Bookmarks` に分けて置く。片方しか無いプロファイルも、両方あるプロファイルもある
 */
const BOOKMARK_FILE_NAMES = ['AccountBookmarks', 'Bookmarks'] as const;

const BOOKMARK_ROOT_KEYS = ['bookmark_bar', 'other', 'synced'] as const;

function isBookmarkNode(obj: unknown): obj is BookmarkNode {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    (typeof (obj as BookmarkNode).type === 'string' ||
      typeof (obj as BookmarkNode).children !== 'undefined')
  );
}

/**
 * プロファイルフォルダからプロファイル名を取得する
 * @param profilePath - プロファイルフォルダのパス
 * @returns プロファイル名
 */
async function getProfileName(profilePath: string): Promise<string> {
  const prefsPath = path.join(profilePath, 'Preferences');
  try {
    const content = await fs.promises.readFile(prefsPath, 'utf-8');
    const prefs = JSON.parse(content) as ChromePreferences;
    return prefs.profile?.name || path.basename(profilePath);
  } catch {
    return path.basename(profilePath);
  }
}

/**
 * プロファイルフォルダにあるブックマークファイルのパスを返す
 * @param profilePath - プロファイルフォルダのパス
 */
function findBookmarkFiles(profilePath: string): string[] {
  return BOOKMARK_FILE_NAMES.map((name) => path.join(profilePath, name)).filter((filePath) =>
    fs.existsSync(filePath)
  );
}

/**
 * ブラウザのユーザーデータフォルダからプロファイルを検出する
 * @param userDataPath - ユーザーデータフォルダのパス
 * @returns プロファイル情報の配列
 */
async function detectProfiles(userDataPath: string): Promise<BrowserProfile[]> {
  const profiles: BrowserProfile[] = [];

  try {
    const entries = await fs.promises.readdir(userDataPath, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      // Default または Profile N のフォルダを検出
      const isProfileFolder = entry.name === 'Default' || /^Profile \d+$/.test(entry.name);

      if (!isProfileFolder) continue;

      const profilePath = path.join(userDataPath, entry.name);

      // ブックマークファイルが 1 つも無いプロファイルは出さない
      if (findBookmarkFiles(profilePath).length === 0) continue;

      const profileName = await getProfileName(profilePath);

      profiles.push({
        id: entry.name,
        displayName: profileName,
        profilePath,
      });
    }
  } catch (error) {
    dataLogger.warn({ userDataPath, error }, 'プロファイルの検出に失敗');
  }

  return profiles;
}

/**
 * ブラウザ検出用の設定
 */
const BROWSER_CONFIGS = [
  { id: 'chrome', displayName: 'Google Chrome', pathSegments: ['Google', 'Chrome', 'User Data'] },
  { id: 'edge', displayName: 'Microsoft Edge', pathSegments: ['Microsoft', 'Edge', 'User Data'] },
] as const;

/**
 * インストール済みのブラウザ（Chrome/Edge）を検出する
 * @returns ブラウザ情報の配列
 */
export async function detectInstalledBrowsers(): Promise<BrowserInfo[]> {
  const localAppData = EnvConfig.localAppData;
  if (!localAppData) {
    dataLogger.warn('LOCALAPPDATA環境変数が設定されていません');
    return [];
  }

  const browsers: BrowserInfo[] = await Promise.all(
    BROWSER_CONFIGS.map(async (config) => {
      const userDataPath = path.join(localAppData, ...config.pathSegments);
      const profiles = fs.existsSync(userDataPath) ? await detectProfiles(userDataPath) : [];

      return {
        id: config.id,
        displayName: config.displayName,
        installed: profiles.length > 0,
        profiles,
      };
    })
  );

  dataLogger.info(
    {
      browsers: browsers.map((b) => ({
        id: b.id,
        installed: b.installed,
        profileCount: b.profiles.length,
      })),
    },
    'ブラウザを検出しました'
  );

  return browsers;
}

/**
 * プロファイルフォルダのパスが許可されたパスかどうかを検証する
 * @param profilePath - 検証するプロファイルフォルダのパス
 * @returns 許可されたパスならtrue
 */
function isValidProfilePath(profilePath: string): boolean {
  const localAppData = EnvConfig.localAppData;
  if (!localAppData) return false;

  const normalizedPath = path.normalize(profilePath);
  const allowedPaths = [
    path.join(localAppData, 'Google', 'Chrome', 'User Data'),
    path.join(localAppData, 'Microsoft', 'Edge', 'User Data'),
  ];

  return allowedPaths.some((allowed) => normalizedPath.startsWith(allowed + path.sep));
}

/**
 * ブックマークファイルを読み込み、バリデーション済みのrootsオブジェクトを返す
 */
async function readAndValidateBookmarkFile(filePath: string): Promise<Record<string, unknown>> {
  const content = await fs.promises.readFile(filePath, 'utf-8');
  if (content.length > MAX_BOOKMARK_FILE_SIZE) {
    throw new Error(mainI18n.t('bookmarkErrors.tooLarge'));
  }

  let data: BookmarkData | null;
  try {
    data = JSON.parse(content) as BookmarkData | null;
  } catch {
    throw new Error(mainI18n.t('bookmarkErrors.invalidFormat'));
  }
  if (!data?.roots || typeof data.roots !== 'object') {
    throw new Error(mainI18n.t('bookmarkErrors.invalidFormat'));
  }

  return data.roots;
}

/**
 * プロファイルのブックマークをフォルダパス付きで読む（フィルタ用）
 *
 * ブックマークファイルが複数あるときは 1 つの一覧にまとめ、別のファイルにある
 * 「同じフォルダの同じ URL」は 1 件にする（1 つのファイルの中の重複はそのまま残す）。
 * どれかが読めないときは、一部だけの一覧を返さずに例外にする
 *
 * @param profilePath - プロファイルフォルダのパス
 * @returns BookmarkWithFolder配列
 */
export async function parseBrowserBookmarksWithFolders(
  profilePath: string
): Promise<BookmarkWithFolder[]> {
  if (!isValidProfilePath(profilePath)) {
    throw new Error(mainI18n.t('bookmarkErrors.pathNotAllowed'));
  }

  const filePaths = findBookmarkFiles(profilePath);
  if (filePaths.length === 0) {
    throw new Error(mainI18n.t('bookmarkErrors.readFailed'));
  }

  const merged: BookmarkWithFolder[] = [];
  const seen = new Set<string>();
  const keyOf = (bookmark: BookmarkWithFolder) =>
    JSON.stringify([bookmark.folderPath, bookmark.url]);

  for (const filePath of filePaths) {
    const added = (await parseBookmarkJsonFile(filePath)).filter((b) => !seen.has(keyOf(b)));
    merged.push(...added);
    added.forEach((b) => seen.add(keyOf(b)));
  }

  return merged;
}

/**
 * ブックマークの JSON ファイル 1 つをフォルダパス付きでパースする
 * @param filePath - ブックマークファイルのパス
 */
async function parseBookmarkJsonFile(filePath: string): Promise<BookmarkWithFolder[]> {
  const roots = await readAndValidateBookmarkFile(filePath);
  const bookmarks: BookmarkWithFolder[] = [];

  function traverse(node: unknown, folderPath: string) {
    if (!isBookmarkNode(node)) return;

    if (node.type === 'url' && typeof node.url === 'string' && typeof node.name === 'string') {
      const url = node.url;
      if (url.startsWith('http://') || url.startsWith('https://')) {
        bookmarks.push({
          displayName: node.name.trim() || url,
          url,
          folderPath,
        });
      }
    }

    if (node.children && Array.isArray(node.children)) {
      for (const child of node.children) {
        if (!isBookmarkNode(child)) continue;

        if (child.type === 'url') {
          traverse(child, folderPath);
        } else if (child.children) {
          const childName = child.name || '';
          const childPath = folderPath ? `${folderPath}/${childName}` : childName;
          traverse(child, childPath);
        }
      }
    }
  }

  for (const key of BOOKMARK_ROOT_KEYS) {
    if (roots[key]) {
      traverse(roots[key], key);
    }
  }

  return bookmarks;
}

/**
 * HTML ブックマークファイル（Netscape Bookmark File Format）をフォルダパス付きでパースする
 * 解析の本体は @common/utils/netscapeBookmarkParser（取込画面と共有）
 *
 * @param filePath - ブックマークファイルのパス
 * @returns BookmarkWithFolder 配列
 */
export function parseBookmarkFileWithFolders(filePath: string): BookmarkWithFolder[] {
  const htmlContent = FileUtils.safeReadTextFile(filePath);
  if (!htmlContent) {
    throw new Error(mainI18n.t('bookmarkErrors.readFailed'));
  }
  return parseNetscapeBookmarkHtml(htmlContent);
}
