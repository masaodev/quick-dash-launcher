/**
 * ブックマーク自動取込サービス
 *
 * 事前登録されたルールに基づいてブラウザのブックマークを
 * データファイルに自動インポートする
 *
 * 同期方式: ルールのアイテムを URL で突き合わせ、差分だけ追加・更新・削除する（bookmarkRuleSync）
 */

import * as path from 'path';

import logger from '@common/logger';
import { FileUtils } from '@common/utils/fileUtils';
import {
  generateId,
  createEmptyJsonDataFile,
  parseJsonDataFileLenient,
  serializeJsonDataFile,
} from '@common/utils/jsonParser';
import {
  formatImportCounts,
  hasImportChanges,
  summarizeImportResults,
  withImportNotes,
} from '@common/utils/bookmarkImportUtils';
import { syncBookmarkRuleItems } from '@common/utils/bookmarkRuleSync';
import {
  applyBookmarkRuleFilters,
  buildBookmarkDisplayName,
} from '@common/utils/bookmarkRuleFilter';
import { normalizeUrl } from '@common/utils/duplicateDetector';
import { isValidDataFileName } from '@common/utils/dataFileName';
import type { JsonLauncherItem, JsonDataFile } from '@common/types';
import type {
  BookmarkAutoImportRule,
  BookmarkAutoImportResult,
  BookmarkAutoImportSettings,
  BookmarkWithFolder,
} from '@common/types/bookmarkAutoImport';

import PathManager from '../config/pathManager.js';
import { notifyDataChanged } from '../ipc/notifications.js';

import { detectInstalledBrowsers, parseBrowserBookmarksWithFolders } from './bookmarkReader.js';
import { writeDataFile } from './dataFileTracker.js';
import { readDataFileForWrite, writeFailedError } from './data/dataItemWriter.js';
import { SettingsService } from './settingsService.js';
import { showToastWindow } from './overlayWindowService.js';
import { mainI18n } from './mainI18n.js';

/**
 * ブックマーク自動取込サービス
 */
export class BookmarkAutoImportService {
  /**
   * 起動時の自動実行
   */
  async executeOnStartup(): Promise<void> {
    try {
      const settingsService = await SettingsService.getInstance();
      const settings = await settingsService.get('bookmarkAutoImport');

      if (!settings?.autoRunOnStartup) {
        logger.info('ブックマーク自動取込: 起動時実行は無効です');
        return;
      }

      const enabledRules = settings.rules.filter((r) => r.enabled);
      if (enabledRules.length === 0) {
        logger.info('ブックマーク自動取込: 有効なルールがありません');
        return;
      }

      logger.info(
        { ruleCount: enabledRules.length },
        'ブックマーク自動取込: 起動時実行を開始します'
      );

      const results = await this.executeRules(enabledRules);
      const summary = summarizeImportResults(results);
      const { totalManualDuplicates, hasError } = summary;

      // トースト通知（起動のたびに「変更なし」を出さない。変わったときとエラーのときだけ）
      if (hasImportChanges(summary) || hasError) {
        const t = mainI18n.t.bind(mainI18n);
        const counts = formatImportCounts(summary, t);
        const message = withImportNotes(counts, totalManualDuplicates, hasError, t);
        await showToastWindow({
          type: hasError ? 'warning' : 'info',
          itemType: 'bookmarkImport',
          displayName: t('bookmarkImport.title'),
          message,
          long: totalManualDuplicates > 0,
        });
      }

      logger.info(summary, 'ブックマーク自動取込: 起動時実行が完了しました');
    } catch (error) {
      logger.error({ error }, 'ブックマーク自動取込: 起動時実行でエラーが発生しました');
    }
  }

  /**
   * 全ルールを実行
   */
  async executeAllRules(): Promise<BookmarkAutoImportResult[]> {
    const settingsService = await SettingsService.getInstance();
    const settings = await settingsService.get('bookmarkAutoImport');
    const enabledRules = settings?.rules?.filter((r) => r.enabled) ?? [];

    if (enabledRules.length === 0) {
      return [];
    }

    return this.executeRules(enabledRules);
  }

  /**
   * 単一ルールを実行
   */
  async executeRule(rule: BookmarkAutoImportRule): Promise<BookmarkAutoImportResult> {
    const startTime = Date.now();

    try {
      const targetProfiles = await this.resolveTargetProfiles(rule);

      if (targetProfiles.length === 0) {
        return {
          success: false,
          importedCount: 0,
          deletedCount: 0,
          errorMessage: mainI18n.t('bookmarkImport.browserNotFound', { browser: rule.browserId }),
          executedAt: startTime,
        };
      }

      const allBookmarks = await this.collectBookmarksFromProfiles(targetProfiles, rule);

      const dataFilePath = this.getDataFilePath(rule.targetFile);
      const jsonData = this.loadDataFile(dataFilePath);

      // 手動（ルール外）で登録済みの URL と重なる件数。入れ替えはしないが知らせる
      const manualDuplicateCount = this.countManualDuplicates(jsonData, allBookmarks, rule.id);

      // 前回の取込と URL で突き合わせ、差分だけ書き換える。残すアイテムは id・メモ・アイコンなどを保つ
      // （セットの行が id で指しているので、取込のたびに切らない）
      const { items, counts } = syncBookmarkRuleItems(
        jsonData.items,
        rule.id,
        allBookmarks.map((bookmark) => ({
          url: bookmark.url,
          displayName: buildBookmarkDisplayName(bookmark, rule, mainI18n.t.bind(mainI18n)),
        })),
        Date.now(),
        generateId
      );

      // 変わったときだけ保存して画面に知らせる
      if (counts.added > 0 || counts.updated > 0 || counts.deleted > 0) {
        jsonData.items = items;
        // 書けなかった（新しい版の QDL が保存したファイル・権限がないなど）のに成功と残さない
        if (!writeDataFile(dataFilePath, serializeJsonDataFile(jsonData))) {
          throw writeFailedError(rule.targetFile);
        }
        notifyDataChanged();
      }

      const result: BookmarkAutoImportResult = {
        success: true,
        importedCount: allBookmarks.length,
        addedCount: counts.added,
        updatedCount: counts.updated,
        deletedCount: counts.deleted,
        ...(manualDuplicateCount > 0 && { manualDuplicateCount }),
        executedAt: startTime,
      };

      // ルールの実行結果を更新
      await this.updateRuleResult(rule.id, result);

      logger.info(
        {
          ruleId: rule.id,
          ruleName: rule.name,
          importedCount: allBookmarks.length,
          ...counts,
          manualDuplicateCount,
        },
        'ブックマーク自動取込: ルール実行完了'
      );

      return result;
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : mainI18n.t('bookmarkImport.failed');
      logger.error({ error, ruleId: rule.id }, 'ブックマーク自動取込: ルール実行エラー');

      const result: BookmarkAutoImportResult = {
        success: false,
        importedCount: 0,
        deletedCount: 0,
        errorMessage,
        executedAt: startTime,
      };

      await this.updateRuleResult(rule.id, result);
      return result;
    }
  }

  /**
   * 指定ルールIDに紐づくアイテムをデータファイルから削除
   */
  async deleteItemsByRuleId(ruleId: string, targetFile: string): Promise<number> {
    const dataFilePath = this.getDataFilePath(targetFile);

    if (!FileUtils.exists(dataFilePath)) {
      return 0;
    }

    const jsonData = this.loadDataFile(dataFilePath);
    const deletedCount = this.removeItemsByRuleId(jsonData, ruleId);

    if (deletedCount > 0) {
      const content = serializeJsonDataFile(jsonData);
      if (!writeDataFile(dataFilePath, content)) throw writeFailedError(targetFile);
      notifyDataChanged();
    }

    logger.info(
      { ruleId, targetFile, deletedCount },
      'ブックマーク自動取込: ルールに紐づくアイテムを削除'
    );

    return deletedCount;
  }

  /**
   * プロファイルからブックマークを収集・フィルタリング
   *
   * 1 つでも読めなければ例外にしてルールごと止める。読み飛ばすと「ブックマークから消えた」とみなし、
   * 取り込み済みのアイテムを削除してしまう（A3-269）
   */
  private async collectBookmarksFromProfiles(
    profiles: Array<{ id: string; profilePath: string }>,
    rule: BookmarkAutoImportRule
  ): Promise<BookmarkWithFolder[]> {
    const allBookmarks: BookmarkWithFolder[] = [];
    for (const profile of profiles) {
      try {
        const bookmarks = await parseBrowserBookmarksWithFolders(profile.profilePath);
        allBookmarks.push(...bookmarks);
      } catch (error) {
        logger.warn({ error, profileId: profile.id }, 'ブックマークの読み込みに失敗しました');
        throw error;
      }
    }

    // 絞り込みは取込画面のプレビューと同じ関数（@common/utils/bookmarkRuleFilter）
    return applyBookmarkRuleFilters(allBookmarks, rule);
  }

  /**
   * ルールに対応するブラウザのプロファイルを解決
   */
  private async resolveTargetProfiles(
    rule: BookmarkAutoImportRule
  ): Promise<Array<{ id: string; profilePath: string }>> {
    const browsers = await detectInstalledBrowsers();
    const browser = browsers.find((b) => b.id === rule.browserId);

    if (!browser || !browser.installed) {
      return [];
    }

    return rule.profileIds.length === 0
      ? browser.profiles
      : browser.profiles.filter((p) => rule.profileIds.includes(p.id));
  }

  /**
   * 取込先のデータファイルの絶対パス
   *
   * ルールは settings.json に入るので、手で直した値（`data2.json`・`../workspace.json` など）も来る。
   * datafiles/ 直下の .json だけを受け付け、ほかは書かずに断る（A3-258）
   *
   * @throws 取込先のファイル名が正しくない場合
   */
  private getDataFilePath(targetFile: string): string {
    if (!isValidDataFileName(targetFile)) {
      throw new Error(mainI18n.t('dataErrors.invalidTargetFile', { files: String(targetFile) }));
    }
    return path.join(PathManager.getConfigFolder(), targetFile);
  }

  /**
   * データファイルを読み込む（存在しなければ空データ）
   *
   * 寛容パースを使い、不正なアイテムはファイル上に残す。
   * JSON として壊れているファイルは、空データで上書きすると既存アイテムが
   * 復旧不能になるため例外にして処理を中止する。
   */
  private loadDataFile(dataFilePath: string): JsonDataFile {
    const content = readDataFileForWrite(dataFilePath, path.basename(dataFilePath));
    if (!content) {
      return createEmptyJsonDataFile();
    }
    try {
      return parseJsonDataFileLenient(content).data;
    } catch (error) {
      logger.error({ error, dataFilePath }, 'JSONファイルのパースに失敗したため取込を中止します');
      throw new Error(
        mainI18n.t('bookmarkImport.dataFileCorrupted', { file: path.basename(dataFilePath) })
      );
    }
  }

  private async executeRules(rules: BookmarkAutoImportRule[]): Promise<BookmarkAutoImportResult[]> {
    const results: BookmarkAutoImportResult[] = [];

    for (const rule of rules) {
      const result = await this.executeRule(rule);
      results.push(result);
    }

    return results;
  }

  /**
   * 取り込む URL のうち、ルール外（手動または別ルール）で登録済みのものを数える
   *
   * ルールは自分が入れた分しか入れ替えないので、同じ URL が手動分と二重になりうる。
   * ここでは消さずに件数だけ返し、結果で知らせる（手動分を勝手に消さない）
   */
  private countManualDuplicates(
    jsonData: JsonDataFile,
    bookmarks: BookmarkWithFolder[],
    ruleId: string
  ): number {
    const existingUrls = new Set<string>();
    for (const item of jsonData.items) {
      if (item.type !== 'item' || item.autoImportRuleId === ruleId) continue;
      const launcher = item as JsonLauncherItem;
      if (launcher.path) existingUrls.add(normalizeUrl(launcher.path));
    }
    return bookmarks.filter((bookmark) => existingUrls.has(normalizeUrl(bookmark.url))).length;
  }

  /**
   * JsonDataFileから指定ルールIDに紐づくアイテムを除去し、削除件数を返す
   */
  private removeItemsByRuleId(jsonData: JsonDataFile, ruleId: string): number {
    const beforeCount = jsonData.items.length;
    jsonData.items = jsonData.items.filter((item) => {
      if (item.type !== 'item') return true;
      return (item as JsonLauncherItem).autoImportRuleId !== ruleId;
    });
    return beforeCount - jsonData.items.length;
  }

  /**
   * ルールの実行結果をsettings.jsonに反映
   */
  private async updateRuleResult(ruleId: string, result: BookmarkAutoImportResult): Promise<void> {
    try {
      const settingsService = await SettingsService.getInstance();
      // ルールの一覧ごと書き戻すので、メモリの写しではなくファイルから読み直す。写しのままだと、QDL の外で
      // settings.json のルールを直したあと（F5 の前）に取り込むと、古いルールで上書きしてしまう（A3-258）
      if (SettingsService.isSettingsFileReadable()) settingsService.reloadFromDisk();
      const settings = (await settingsService.get(
        'bookmarkAutoImport'
      )) as BookmarkAutoImportSettings;

      if (!settings?.rules) return;

      const ruleIndex = settings.rules.findIndex((r) => r.id === ruleId);
      if (ruleIndex === -1) return;

      settings.rules[ruleIndex].lastExecutedAt = result.executedAt;
      settings.rules[ruleIndex].lastResult = result;

      await settingsService.set('bookmarkAutoImport', settings);
    } catch (error) {
      logger.warn({ error, ruleId }, 'ルール実行結果の保存に失敗しました');
    }
  }
}
