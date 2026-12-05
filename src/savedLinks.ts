// src/savedLinks.ts

import { fetchContentKey } from './api';
import {
    IDENTITY_RESOLVE_DEADLINE_MS,
    IDENTITY_RETRY_COOLDOWN_MS,
    MAX_SAVED_LINKS,
    STALE_DELETED_DAYS
} from './constants';
import { logger } from './logger';
import { storage } from './storage';
import {
    AllDownloaderType,
    PreheatState,
    SavedLinkItem,
    SavedLinkItemAPI,
    SavedLinkStatus
} from './types';
import {
    extractLocalContentKey,
    generateUUID,
    getIdentityPlatform,
    isSameId,
    isTwitterDownloader,
    parseTimestampMs,
    toIso8601WithMs
} from './utils';

export interface DuplicateDetail {
    url: string;
    reason:
        | 'same_url_saved'
        | 'same_key_saved'
        | 'same_url_batch'
        | 'same_key_batch';
    matchedUrl?: string;
    contentKey?: string;
}

export interface SavePreparationResult {
    urls: string[];
    hasDuplicate: boolean;
    duplicates: DuplicateDetail[];
    identityCheckIncomplete: boolean;
    resolvedContentKeys: Record<string, string>;
}

/**
 * 将本地收藏记录模型转换为服务端传输结构
 * 保持毫秒时间精度与去重标识字段对齐
 */
export const toSavedLinkAPI = (item: SavedLinkItem): SavedLinkItemAPI => {
    return {
        cached_urls:
            item.cachedUrls && item.cachedUrls.length > 0
                ? item.cachedUrls
                : null,
        content_key: item.contentKey ?? null,
        created_at: toIso8601WithMs(item.timestamp),
        downloader: item.downloaderType,
        id: item.id,
        is_deleted: Boolean(item.isDeleted),
        metadata: item.metadata ?? null,
        status: item.status,
        updated_at: toIso8601WithMs(item.updatedAt),
        url: item.url
    };
};

/**
 * 将服务端传输结构还原为本地收藏记录模型
 * 根据远端已缓存直链情况推断预热显示状态
 */
export const fromSavedLinkAPI = (
    api: SavedLinkItemAPI,
    existingLocal?: SavedLinkItem
): SavedLinkItem => {
    const status: SavedLinkStatus =
        api.status === 'success' || api.status === 'failure'
            ? api.status
            : 'none';
    const hasRemoteCache =
        Array.isArray(api.cached_urls) && api.cached_urls.length > 0;
    const hasNewRemoteCache =
        hasRemoteCache &&
        (api.cached_urls!.length !== existingLocal?.cachedUrls?.length ||
            api.cached_urls!.some(
                (url, index) => url !== existingLocal.cachedUrls?.[index]
            ));
    const preserveLocalAttempt =
        !hasNewRemoteCache &&
        !api.is_deleted &&
        !existingLocal?.isDeleted &&
        existingLocal?.url === api.url &&
        existingLocal.downloaderType === api.downloader &&
        (existingLocal.preheatState === 'preheating' ||
            existingLocal.preheatState === 'failed');

    let preheatState: PreheatState = 'unpreheated';
    if (hasRemoteCache) {
        // 本机成功预热且缓存匹配则保留预热成功状态, 否则标记为云端同步缓存
        preheatState =
            existingLocal?.preheatState === 'preheated'
                ? 'preheated'
                : 'cached_remote';
    }
    if (preserveLocalAttempt) {
        preheatState = existingLocal!.preheatState!;
    }

    return {
        cachedUrls: hasRemoteCache ? api.cached_urls : null,
        contentKey: api.content_key ?? null,
        downloaderType: api.downloader,
        // 严格保留服务端返回的 ID 原始大小写形态
        id: api.id,
        isDeleted: Boolean(api.is_deleted),
        isDirty: false,
        metadata: api.metadata ?? null,
        preheatAttempt: preserveLocalAttempt
            ? existingLocal!.preheatAttempt
            : undefined,
        preheatError: preserveLocalAttempt ? existingLocal!.preheatError : null,
        preheatState,
        status,
        timestamp: toIso8601WithMs(api.created_at),
        updatedAt: toIso8601WithMs(api.updated_at),
        url: api.url
    };
};

/**
 * 收藏记录管理服务
 * 负责本地收藏列表持久化, 内容去重分析, 增量变更跟踪与远端合并
 */
class SavedLinksManager {
    /** 按命名空间记录内容标识解析失败后的冷却截止时间戳 */
    private identityRetryAfter = new Map<string, number>();

    public getAllItems(): SavedLinkItem[] {
        return storage.getSavedLinks();
    }

    public getVisibleItems(): SavedLinkItem[] {
        return this.getAllItems().filter(item => !item.isDeleted);
    }

    public getItemById(id: string): SavedLinkItem | undefined {
        return this.getAllItems().find(item => isSameId(item.id, id));
    }

    public getActiveItemByUrl(
        url: string,
        contentKey?: string | null
    ): SavedLinkItem | undefined {
        const visible = this.getVisibleItems();
        const byUrl = visible.find(item => item.url === url);
        if (byUrl) {
            return byUrl;
        }
        if (contentKey) {
            return visible.find(
                item =>
                    (item.contentKey ||
                        extractLocalContentKey(
                            item.url,
                            item.downloaderType
                        )) === contentKey
            );
        }
        return undefined;
    }

    public hasActiveLink(url: string): boolean {
        return this.getVisibleItems().some(item => item.url === url);
    }

    public getDirtyRecords(): SavedLinkItem[] {
        return this.getAllItems().filter(item => item.isDirty);
    }

    /**
     * 收藏入库前的准备工作与全面去重探测
     * 涵盖本地已有收藏对比, 输入列表内部查重, 仅解析本次输入链接的内容标识
     */
    public async prepareSaveLinks(
        urls: string[],
        downloaderType: AllDownloaderType,
        options?: { signal?: AbortSignal }
    ): Promise<SavePreparationResult> {
        let identityCheckIncomplete = false;
        const ns = storage.getActiveNamespace();
        const resolvedCache = storage.getResolvedContentKeysCache(ns);
        const platform = getIdentityPlatform(downloaderType);
        const isTwitter = isTwitterDownloader(downloaderType);
        const visibleItems = this.getVisibleItems();

        if (platform) {
            // 旧收藏缺少标识时只按链接查重, 不解析或修改历史记录
            const candidates = urls.map(url => ({
                downloader: downloaderType,
                url
            }));

            const deadline = Date.now() + IDENTITY_RESOLVE_DEADLINE_MS;
            const visited = new Set<string>();
            const settings = storage.getSettings();
            const hasServerConfig = Boolean(
                settings.serverUrl && settings.serverToken
            );

            for (const candidate of candidates) {
                if (visited.has(candidate.url)) {
                    continue;
                }
                visited.add(candidate.url);

                const existingKey = visibleItems.find(
                    i => i.url === candidate.url
                )?.contentKey;
                if (existingKey) {
                    resolvedCache[candidate.url] = existingKey;
                }

                // 优先检查缓存
                if (resolvedCache[candidate.url]) {
                    continue;
                }

                // 尝试本地无需网络请求的正则提取
                const localKey = extractLocalContentKey(
                    candidate.url,
                    candidate.downloader
                );

                if (Date.now() >= deadline || options?.signal?.aborted) {
                    if (localKey) {
                        resolvedCache[candidate.url] = localKey;
                    }
                    identityCheckIncomplete = true;
                    break;
                }

                const retryKey = `${ns}|${candidate.url}`;
                const retryAfter = this.identityRetryAfter.get(retryKey) || 0;
                if (retryAfter > Date.now()) {
                    if (localKey) {
                        resolvedCache[candidate.url] = localKey;
                    }
                    identityCheckIncomplete = true;
                    continue;
                }

                if (!hasServerConfig) {
                    if (localKey) {
                        resolvedCache[candidate.url] = localKey;
                    } else {
                        identityCheckIncomplete = true;
                    }
                    continue;
                }

                try {
                    const remoteKey = await fetchContentKey({
                        downloader: candidate.downloader,
                        settings,
                        signal: options?.signal,
                        url: candidate.url
                    });
                    const finalKey = remoteKey || localKey;
                    if (finalKey) {
                        resolvedCache[candidate.url] = finalKey;
                    } else {
                        identityCheckIncomplete = true;
                        this.identityRetryAfter.set(
                            retryKey,
                            Date.now() + IDENTITY_RETRY_COOLDOWN_MS
                        );
                    }
                } catch {
                    if (localKey) {
                        resolvedCache[candidate.url] = localKey;
                    }
                    identityCheckIncomplete = true;
                    this.identityRetryAfter.set(
                        retryKey,
                        Date.now() + IDENTITY_RETRY_COOLDOWN_MS
                    );
                }
            }

            storage.setResolvedContentKeysCache(resolvedCache, ns);
        }

        // 重新获取补全最新标识后的可见收藏列表
        const latestVisible = this.getVisibleItems();
        const savedUrlSet = new Set(latestVisible.map(i => i.url));
        const savedKeyMap = new Map<string, string>();
        for (const item of latestVisible) {
            const key = isTwitter
                ? extractLocalContentKey(item.url, item.downloaderType)
                : item.contentKey;
            if (key) {
                savedKeyMap.set(key, item.url);
            }
        }

        const batchSeenUrls = new Set<string>();
        const batchSeenKeys = new Map<string, string>();
        const duplicates: DuplicateDetail[] = [];

        for (const url of urls) {
            const localKey = extractLocalContentKey(url, downloaderType);
            const key =
                (isTwitter ? localKey : resolvedCache[url] || localKey) ||
                undefined;
            if (key && !resolvedCache[url]) {
                resolvedCache[url] = key;
            }

            if (savedUrlSet.has(url)) {
                duplicates.push({
                    contentKey: key,
                    matchedUrl: url,
                    reason: 'same_url_saved',
                    url
                });
            } else if ((platform || isTwitter) && key && savedKeyMap.has(key)) {
                duplicates.push({
                    contentKey: key,
                    matchedUrl: savedKeyMap.get(key),
                    reason: 'same_key_saved',
                    url
                });
            } else if (batchSeenUrls.has(url)) {
                duplicates.push({
                    contentKey: key,
                    matchedUrl: url,
                    reason: 'same_url_batch',
                    url
                });
            } else if (
                (platform || isTwitter) &&
                key &&
                batchSeenKeys.has(key)
            ) {
                duplicates.push({
                    contentKey: key,
                    matchedUrl: batchSeenKeys.get(key),
                    reason: 'same_key_batch',
                    url
                });
            }

            batchSeenUrls.add(url);
            if (key) {
                batchSeenKeys.set(key, url);
            }
        }

        return {
            duplicates,
            hasDuplicate: duplicates.length > 0,
            identityCheckIncomplete: Boolean(
                platform && identityCheckIncomplete
            ),
            resolvedContentKeys: resolvedCache,
            urls
        };
    }

    /**
     * 新增或恢复收藏记录列表
     * 相同链接或相同内容标识再次收藏时复用原有唯一编号并更新为最新链接
     * 恢复已软删除记录或切换下载器类型时清空过期缓存, 否则保留已有预热缓存
     * 同一链接或同一内容标识若存在多个历史记录副本则将其余副本做软删除收敛
     */
    public addLinks(
        urls: string[],
        downloaderType: AllDownloaderType,
        contentKeys: Record<string, string> = {}
    ): SavedLinkItem[] {
        if (urls.length === 0) {
            return [];
        }
        const items = this.getAllItems();
        const touchedItems: SavedLinkItem[] = [];
        const platform = getIdentityPlatform(downloaderType);
        const isTwitter = isTwitterDownloader(downloaderType);

        for (const rawUrl of urls) {
            const url = rawUrl.trim();
            if (!url) {
                continue;
            }

            const now = toIso8601WithMs();
            const resolvedKey = isTwitter
                ? extractLocalContentKey(url, downloaderType)
                : platform
                  ? contentKeys[url] ||
                    extractLocalContentKey(url, downloaderType)
                  : null;

            // 查找所有匹配当前链接或相同内容标识的已有记录 (涵盖有效记录与已软删除记录)
            const matchingIndices: number[] = [];
            items.forEach((item, idx) => {
                if (
                    item.url === url ||
                    (resolvedKey &&
                        (isTwitter
                            ? extractLocalContentKey(
                                  item.url,
                                  item.downloaderType
                              )
                            : item.contentKey) === resolvedKey)
                ) {
                    matchingIndices.push(idx);
                }
            });

            if (matchingIndices.length > 0) {
                // 优先挑选未删除记录, 无活跃记录时取首条已删除记录复用标识
                const activeIdx = matchingIndices.find(
                    idx => !items[idx].isDeleted
                );
                const winnerIndex =
                    activeIdx !== undefined ? activeIdx : matchingIndices[0];
                const winner: SavedLinkItem = { ...items[winnerIndex] };
                const wasDeleted = winner.isDeleted;
                const downloaderChanged =
                    winner.downloaderType !== downloaderType;

                if (wasDeleted) {
                    winner.isDeleted = false;
                    winner.cachedUrls = null;
                    winner.preheatState = 'unpreheated';
                    winner.preheatError = null;
                }

                if (downloaderChanged) {
                    logger.info(
                        `恢复或更新收藏链接下载器类型为 ${downloaderType}`,
                        {
                            context: url
                        }
                    );
                    winner.downloaderType = downloaderType;
                    winner.cachedUrls = null;
                    winner.preheatAttempt = undefined;
                    winner.preheatState = 'unpreheated';
                    winner.preheatError = null;
                } else if (
                    !wasDeleted &&
                    (!winner.cachedUrls || winner.cachedUrls.length === 0)
                ) {
                    winner.preheatState = 'unpreheated';
                    winner.preheatError = null;
                }

                winner.url = url;
                winner.contentKey = resolvedKey ?? winner.contentKey ?? null;
                winner.status = 'none';
                winner.timestamp = now;
                winner.updatedAt = now;
                winner.isDirty = true;

                // 将其余重复项置为软删除以保证同一链接或同一内容唯一有效
                for (const idx of matchingIndices) {
                    if (idx !== winnerIndex && !items[idx].isDeleted) {
                        items[idx] = {
                            ...items[idx],
                            cachedUrls: null,
                            isDeleted: true,
                            isDirty: true,
                            preheatError: null,
                            preheatState: 'unpreheated',
                            updatedAt: now
                        };
                    }
                }

                // 调整至列表前列
                items.splice(winnerIndex, 1);
                items.unshift(winner);
                const existingTouchedIdx = touchedItems.findIndex(item =>
                    isSameId(item.id, winner.id)
                );
                if (existingTouchedIdx !== -1) {
                    touchedItems.splice(existingTouchedIdx, 1);
                }
                touchedItems.push(winner);
            } else {
                const newItem: SavedLinkItem = {
                    cachedUrls: null,
                    contentKey: resolvedKey ?? null,
                    downloaderType,
                    id: generateUUID(),
                    isDeleted: false,
                    isDirty: true,
                    metadata: null,
                    preheatError: null,
                    preheatState: 'unpreheated',
                    status: 'none',
                    timestamp: now,
                    updatedAt: now,
                    url
                };
                items.unshift(newItem);
                touchedItems.push(newItem);
            }
        }

        this.saveItems(this.applyCapacityAndCleanupPolicy(items));
        return touchedItems;
    }

    /** 更新单条收藏的下载结果状态 */
    public updateStatus(
        id: string,
        newStatus: SavedLinkStatus
    ): SavedLinkItem | null {
        const items = this.getAllItems();
        const idx = items.findIndex(item => isSameId(item.id, id));
        if (idx === -1) {
            return null;
        }

        items[idx] = {
            ...items[idx],
            isDirty: true,
            status: newStatus,
            updatedAt: toIso8601WithMs()
        };
        this.saveItems(items);
        return items[idx];
    }

    /** 更新预热执行状态与落盘缓存直链集合 */
    public updatePreheatResult(
        id: string,
        result:
            | { state: 'preheating'; taskId?: string }
            | { state: 'preheated'; cachedUrls: string[] }
            | { state: 'failed'; error: string }
            | { state: 'unpreheated' },
        expected?: { downloaderType: AllDownloaderType; attemptId?: string }
    ): SavedLinkItem | null {
        const items = this.getAllItems();
        const idx = items.findIndex(item => isSameId(item.id, id));
        if (idx === -1) {
            return null;
        }

        const current = items[idx];
        if (
            expected &&
            (current.isDeleted ||
                current.downloaderType !== expected.downloaderType ||
                (expected.attemptId &&
                    current.preheatAttempt?.id !== expected.attemptId))
        ) {
            return null;
        }
        if (result.state === 'preheating') {
            items[idx] = {
                ...current,
                preheatAttempt: { id: generateUUID(), taskId: result.taskId },
                preheatError: null,
                preheatState: 'preheating'
            };
        } else if (result.state === 'preheated') {
            items[idx] = {
                ...current,
                cachedUrls: result.cachedUrls,
                isDirty: true,
                preheatAttempt: undefined,
                preheatError: null,
                preheatState: 'preheated',
                updatedAt: toIso8601WithMs()
            };
        } else if (result.state === 'failed') {
            // 预热未成功时不破坏已有收藏记录, 仅登记失败原因
            items[idx] = {
                ...current,
                preheatAttempt: current.preheatAttempt || {
                    id: generateUUID()
                },
                preheatError: result.error,
                preheatState: result.state
            };
        } else {
            items[idx] = {
                ...current,
                preheatAttempt: undefined,
                preheatError: null,
                preheatState: 'unpreheated'
            };
        }

        this.saveItems(items);
        return items[idx];
    }

    /** 软删除单条收藏记录 */
    public deleteItem(id: string): boolean {
        return this.deleteItems([id]) > 0;
    }

    /** 批量软删除指定收藏列表 */
    public deleteItems(ids: string[]): number {
        if (ids.length === 0) {
            return 0;
        }
        const items = this.getAllItems();
        const now = toIso8601WithMs();
        let count = 0;

        for (let i = 0; i < items.length; i++) {
            if (
                !items[i].isDeleted &&
                ids.some(id => isSameId(id, items[i].id))
            ) {
                items[i] = {
                    ...items[i],
                    cachedUrls: null,
                    isDeleted: true,
                    isDirty: true,
                    preheatError: null,
                    preheatState: 'unpreheated',
                    updatedAt: now
                };
                count++;
            }
        }

        if (count > 0) {
            this.saveItems(items);
        }
        return count;
    }

    /** 软删除全部有效收藏记录 */
    public clearAll(): number {
        const items = this.getAllItems();
        const now = toIso8601WithMs();
        let count = 0;

        for (let i = 0; i < items.length; i++) {
            if (!items[i].isDeleted) {
                items[i] = {
                    ...items[i],
                    cachedUrls: null,
                    isDeleted: true,
                    isDirty: true,
                    preheatError: null,
                    preheatState: 'unpreheated',
                    updatedAt: now
                };
                count++;
            }
        }

        if (count > 0) {
            this.saveItems(items);
        }
        return count;
    }

    /**
     * 将快照中已确认完成同步且同步期间未再变更的记录清除待同步标记
     * 防止同步进行过程中产生的新修改被意外冲掉
     */
    public markSnapshotAsSynced(
        snapshotUpdatedAtById: Map<string, string>,
        namespace?: string
    ): void {
        const items = storage.getSavedLinks(namespace);
        let changed = false;

        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (!item.isDirty) {
                continue;
            }

            for (const [
                snapId,
                snapUpdatedAt
            ] of snapshotUpdatedAtById.entries()) {
                if (isSameId(item.id, snapId)) {
                    if (
                        parseTimestampMs(item.updatedAt) ===
                        parseTimestampMs(snapUpdatedAt)
                    ) {
                        items[i] = { ...item, isDirty: false };
                        changed = true;
                    }
                    break;
                }
            }
        }

        if (changed) {
            storage.setSavedLinks(items, namespace);
        }
    }

    /**
     * 合并远端收藏记录集合
     * 保持远端标识原始大小写, 依据更新时间戳决胜
     * 同链接若远端缺失去重标识而本地已存在, 则保留本地标识并标记待同步回填
     */
    public mergeRemoteRecords(
        remoteApiRecords: SavedLinkItemAPI[],
        namespace?: string
    ): {
        updatedCount: number;
        insertedCount: number;
    } {
        const items = storage.getSavedLinks(namespace);
        let updatedCount = 0;
        let insertedCount = 0;

        for (const remoteApi of remoteApiRecords) {
            const localIdx = items.findIndex(item =>
                isSameId(item.id, remoteApi.id)
            );

            if (localIdx !== -1) {
                const local = items[localIdx];
                const remoteTime = parseTimestampMs(remoteApi.updated_at);
                const localTime = parseTimestampMs(local.updatedAt);

                if (remoteTime >= localTime) {
                    const merged = fromSavedLinkAPI(remoteApi, local);
                    // 同链接且远端缺少去重标识时保留本地已有标识并标记回传
                    if (
                        merged.url === local.url &&
                        !merged.contentKey &&
                        local.contentKey
                    ) {
                        merged.contentKey = local.contentKey;
                        merged.updatedAt = toIso8601WithMs(
                            Math.max(Date.now(), remoteTime + 1)
                        );
                        merged.isDirty = true;
                    }
                    items[localIdx] = merged;
                    updatedCount++;
                }
            } else {
                const newLocal = fromSavedLinkAPI(remoteApi);
                items.push(newLocal);
                insertedCount++;
            }
        }

        // 按收藏时间戳降序排序
        items.sort(
            (a, b) =>
                parseTimestampMs(b.timestamp) - parseTimestampMs(a.timestamp)
        );

        const cleaned = this.applyCapacityAndCleanupPolicy(items);
        storage.setSavedLinks(cleaned, namespace);
        return { insertedCount, updatedCount };
    }

    /**
     * 执行本地容量控制与软删除清理
     * 严禁淘汰未同步变更数据, 仅清除超期墓碑与淘汰多余的已同步旧记录
     */
    private applyCapacityAndCleanupPolicy(
        items: SavedLinkItem[]
    ): SavedLinkItem[] {
        const cutoffMs = Date.now() - STALE_DELETED_DAYS * 24 * 60 * 60 * 1000;

        // 清理已同步且超过三十天的软删除墓碑记录
        const afterStaleCleanup = items.filter(item => {
            if (
                item.isDeleted &&
                !item.isDirty &&
                parseTimestampMs(item.updatedAt) < cutoffMs
            ) {
                return false;
            }
            return true;
        });

        if (afterStaleCleanup.length <= MAX_SAVED_LINKS) {
            return afterStaleCleanup;
        }

        // 优先保留所有待同步记录, 剩余配额分配给已同步记录
        const dirtyItems = afterStaleCleanup.filter(i => i.isDirty);
        const syncedItems = afterStaleCleanup.filter(i => !i.isDirty);
        const remainingQuota = Math.max(0, MAX_SAVED_LINKS - dirtyItems.length);
        const keptSynced = syncedItems.slice(0, remainingQuota);

        const combined = [...dirtyItems, ...keptSynced];
        combined.sort(
            (a, b) =>
                parseTimestampMs(b.timestamp) - parseTimestampMs(a.timestamp)
        );
        return combined;
    }

    private saveItems(items: SavedLinkItem[]): void {
        storage.setSavedLinks(items);
    }
}

export const savedLinksManager = new SavedLinksManager();
