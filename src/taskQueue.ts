// src/taskQueue.ts

import { MAX_TASK_ITEMS, STORAGE_KEYS } from './constants';
import { downloadService } from './downloader';
import { logger } from './logger';
import { preheatService } from './preheat';
import { savedLinksManager } from './savedLinks';
import { CURRENT_TAB_ID, storage } from './storage';
import { syncCoordinator } from './sync';
import {
    AllDownloaderType,
    SavedLinkItem,
    TaskItem,
    TaskStatus,
    TaskType
} from './types';
import {
    extractLocalContentKey,
    generateUUID,
    isSameId,
    parseTimestampMs,
    toIso8601WithMs
} from './utils';

export interface EnqueueTaskOptions {
    type: TaskType;
    title: string;
    urls: string[];
    downloaderType: AllDownloaderType;
    savedLinkId?: string;
    forceReExtract?: boolean;
    /** 针对收藏任务附带已提前解析好的去重标识集合 */
    resolvedContentKeys?: Record<string, string>;
    /** 针对收藏任务标记去重检查是否因超时而不完整 */
    identityCheckIncomplete?: boolean;
}

/**
 * 统一调度任务队列管理器
 * 负责任务持久化, 防抖去重, 页面刷新中断判定以及跨标签页单执行者串行调度
 */
class TaskQueueManager {
    private isProcessingLoop = false;
    private activeAbortControllers = new Map<string, AbortController>();
    private leaseHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
    private queueWakeTimer: ReturnType<typeof setInterval> | null = null;
    private suspectedTasks = new Map<string, number>();

    constructor() {
        this.recoverInterruptedTasks();
        if (
            typeof window !== 'undefined' &&
            typeof window.addEventListener === 'function'
        ) {
            window.addEventListener('beforeunload', () => {
                this.stop();
                this.markCurrentTabTasksInterruptedOnUnload();
            });
        }
    }

    /** 启动待执行任务调度, 定期接管其他标签页释放租约后的排队任务 */
    public start(): void {
        if (this.queueWakeTimer) {
            return;
        }
        this.recoverInterruptedTasks();
        this.queueWakeTimer = setInterval(() => {
            this.recoverInterruptedTasks();
            void this.processQueue();
        }, 2000);
        this.queueWakeTimer?.unref?.();
        void this.processQueue();
    }

    public stop(): void {
        if (this.queueWakeTimer) {
            clearInterval(this.queueWakeTimer);
            this.queueWakeTimer = null;
        }
    }

    private getLeaseKey(): string {
        return `${STORAGE_KEYS.EXECUTOR_LEASE}_${storage.getActiveNamespace()}`;
    }

    /**
     * 页面加载或刷新时核查并恢复队列状态
     * 将失去执行租约的运行中任务安全转置为失败状态, 绝不盲目重下或误报完成
     */
    public recoverInterruptedTasks(): number {
        const tasks = storage.getTasks();
        const lease = storage.getLease(this.getLeaseKey());
        const interruptedIds = new Set<string>();
        const now = toIso8601WithMs();

        for (let i = 0; i < tasks.length; i++) {
            const task = tasks[i];
            if (task.status === 'running') {
                const suspectKey = `${storage.getActiveNamespace()}:${task.id}`;
                const matchingLease =
                    lease?.taskId === task.id &&
                    (!task.executorTabId || lease.tabId === task.executorTabId);
                const deadline = matchingLease
                    ? lease.expiresAt + 45000
                    : parseTimestampMs(task.updatedAt || task.createdAt) +
                      60000;
                if (Date.now() < deadline) {
                    this.suspectedTasks.delete(suspectKey);
                    continue;
                }
                const firstSeen = this.suspectedTasks.get(suspectKey);
                if (firstSeen === undefined) {
                    this.suspectedTasks.set(suspectKey, Date.now());
                    continue;
                }
                if (Date.now() - firstSeen >= 2000) {
                    tasks[i] = {
                        ...task,
                        downloadFailureId: generateUUID(),
                        downloadFailurePending:
                            task.type === 'download' || task.type === 'preheat',
                        error: '页面关闭或刷新，任务中断',
                        mediaSubTasks: (task.mediaSubTasks || []).map(st =>
                            st.status === 'running' || st.status === 'pending'
                                ? {
                                      ...st,
                                      error: '任务中断',
                                      status: 'failed'
                                  }
                                : st
                        ),
                        message: '页面关闭或刷新，任务中断',
                        status: 'failed',
                        updatedAt: now
                    };
                    this.suspectedTasks.delete(suspectKey);
                    this.activeAbortControllers.get(task.id)?.abort();
                    interruptedIds.add(task.id);
                }
            }
        }

        const recoveredCount = interruptedIds.size;
        if (recoveredCount > 0) {
            storage.setTasks(tasks);
            logger.warn(
                `恢复任务队列，已将 ${recoveredCount} 个失联任务标记为失败`
            );
        }
        this.repairPreheatStates(tasks, interruptedIds);
        return recoveredCount;
    }

    private matchesSavedPreheat(task: TaskItem, item: SavedLinkItem): boolean {
        return (
            task.type === 'preheat' &&
            task.downloaderType === item.downloaderType &&
            ((!!task.savedLinkId && isSameId(task.savedLinkId, item.id)) ||
                this.taskMatchesUrl(task, item.url))
        );
    }

    private recoveredPreheatId(item: SavedLinkItem): string {
        return `preheat-recovery:${item.id.toLowerCase()}:${item.preheatAttempt?.id ?? 'legacy'}`;
    }

    /** 按本次执行恢复失败提醒, 避免旧任务覆盖收藏中的失败 */
    private repairPreheatStates(
        tasks: TaskItem[],
        interruptedIds: ReadonlySet<string>
    ): void {
        const items = storage.getSavedLinks();
        let savedChanged = false;
        let tasksChanged = false;
        for (const [index, item] of items.entries()) {
            const wasPreheating = item.preheatState === 'preheating';
            if (
                item.isDeleted ||
                (!wasPreheating && item.preheatState !== 'failed')
            ) {
                continue;
            }
            const attempt = item.preheatAttempt;
            if (attempt?.ignored && !wasPreheating) continue;

            const recoveryId = this.recoveredPreheatId(item);
            const related = tasks.filter(task =>
                this.matchesSavedPreheat(task, item)
            );
            const current = related.find(
                task => task.id === recoveryId || task.id === attempt?.taskId
            );
            const isActive = (task: TaskItem) =>
                task.status === 'running' || task.status === 'pending';
            if (
                current
                    ? isActive(current)
                    : !attempt?.taskId && related.some(isActive)
            ) {
                continue;
            }

            const reason = wasPreheating
                ? '预热中断'
                : item.preheatError || '预热失败';
            const failed =
                (current?.status === 'failed' ? current : undefined) ??
                (!attempt?.taskId
                    ? related.find(
                          task =>
                              task.status === 'failed' &&
                              (interruptedIds.has(task.id) ||
                                  (!wasPreheating &&
                                      (task.error === reason ||
                                          task.message.includes(reason) ||
                                          (reason === '预热中断' &&
                                              task.error ===
                                                  '页面关闭或刷新，任务中断'))))
                      )
                    : undefined);
            const taskId = failed?.id ?? recoveryId;
            const ignored = failed?.downloadFailurePending === false;
            if (
                wasPreheating ||
                attempt?.taskId !== taskId ||
                Boolean(attempt?.ignored) !== ignored
            ) {
                items[index] = {
                    ...item,
                    preheatAttempt: {
                        id: attempt?.id ?? 'legacy',
                        ignored,
                        taskId
                    },
                    preheatError: reason,
                    preheatState: 'failed'
                };
                savedChanged = true;
            }
            if (failed) continue;

            const now = toIso8601WithMs();
            tasks.unshift({
                completedMediaCount: 0,
                createdAt: now,
                currentMediaIndex: 0,
                currentNoteIndex: 1,
                downloaderType: item.downloaderType,
                downloadFailureId: recoveryId,
                downloadFailurePending: true,
                error: reason,
                id: recoveryId,
                mediaSubTasks: [],
                message: reason,
                savedLinkId: item.id,
                status: 'failed',
                title: '预热资源',
                totalMediaCount: 0,
                totalNoteCount: 1,
                type: 'preheat',
                updatedAt: now,
                urls: [item.url]
            });
            tasksChanged = true;
        }
        if (savedChanged) storage.setSavedLinks(items);
        if (tasksChanged) storage.setTasks(tasks);
    }

    private markCurrentTabTasksInterruptedOnUnload(): void {
        const tasks = storage.getTasks();
        const interruptedIds = new Set<string>();
        const now = toIso8601WithMs();

        for (let i = 0; i < tasks.length; i++) {
            const t = tasks[i];
            if (t.status === 'running' && t.executorTabId === CURRENT_TAB_ID) {
                tasks[i] = {
                    ...t,
                    downloadFailureId: generateUUID(),
                    downloadFailurePending:
                        t.type === 'download' || t.type === 'preheat',
                    error: '页面关闭或刷新，任务中断',
                    mediaSubTasks: (t.mediaSubTasks || []).map(st =>
                        st.status === 'running' || st.status === 'pending'
                            ? {
                                  ...st,
                                  error: '页面卸载中断',
                                  status: 'failed'
                              }
                            : st
                    ),
                    message: '页面关闭或刷新，任务中断',
                    status: 'failed',
                    updatedAt: now
                };
                interruptedIds.add(t.id);
            }
        }

        if (interruptedIds.size) {
            storage.setTasks(tasks);
        }
        this.repairPreheatStates(tasks, interruptedIds);
        storage.releaseLease(this.getLeaseKey());
    }

    public getTasks(filterType?: TaskType | 'all'): TaskItem[] {
        const all = storage.getTasks();
        if (!filterType || filterType === 'all') {
            return all;
        }
        return all.filter(t => t.type === filterType);
    }

    public getTaskById(id: string): TaskItem | undefined {
        return storage.getTasks().find(t => isSameId(t.id, id));
    }

    public getUnresolvedTasks(): TaskItem[] {
        return storage.getTasks().filter(t => this.needsAttention(t));
    }

    private needsAttention(task: TaskItem): boolean {
        return (
            (task.type === 'download' || task.type === 'preheat') &&
            (task.downloadFailurePending ?? task.status === 'failed')
        );
    }

    public ignoreFailure(taskId: string): void {
        const task = this.updateTaskState(taskId, () => ({
            downloadFailurePending: false
        }));
        if (task?.type !== 'preheat') return;

        const items = storage.getSavedLinks();
        let changed = false;
        for (const [index, item] of items.entries()) {
            if (
                item.isDeleted ||
                item.preheatState !== 'failed' ||
                !item.preheatAttempt ||
                item.preheatAttempt.taskId !== task.id
            ) {
                continue;
            }
            items[index] = {
                ...item,
                preheatAttempt: { ...item.preheatAttempt, ignored: true }
            };
            changed = true;
        }
        if (changed) storage.setSavedLinks(items);
    }

    /** 按内容标识关联同一笔记, 保留原链接中的访问凭据 */
    private taskMatchesUrl(task: TaskItem, url: string): boolean {
        if (task.urls.includes(url)) return true;
        const key = extractLocalContentKey(url, task.downloaderType);
        if (!key) return false;
        return task.urls.some(
            source =>
                extractLocalContentKey(source, task.downloaderType) === key
        );
    }

    /** 查询指定内容的待执行或运行中任务, 用于页面按钮防抖 */
    public getActiveTaskForUrl(
        url: string,
        type?: TaskType
    ): TaskItem | undefined {
        return storage
            .getTasks()
            .find(
                t =>
                    (t.status === 'pending' || t.status === 'running') &&
                    (!type || t.type === type) &&
                    this.taskMatchesUrl(t, url)
            );
    }

    /**
     * 查询指定链接最近一次关联的任务记录
     * 优先返回待执行或运行中的任务, 其次返回最近更新的已完成/失败/取消任务
     */
    public getLatestTaskForUrl(
        url: string,
        type?: TaskType
    ): TaskItem | undefined {
        const active = this.getActiveTaskForUrl(url, type);
        if (active) {
            return active;
        }
        const candidates = storage
            .getTasks()
            .filter(
                t => (!type || t.type === type) && this.taskMatchesUrl(t, url)
            );
        if (candidates.length === 0) {
            return undefined;
        }
        let latest = candidates[0];
        let latestMs = parseTimestampMs(latest.updatedAt || latest.createdAt);
        for (let i = 1; i < candidates.length; i++) {
            const ms = parseTimestampMs(
                candidates[i].updatedAt || candidates[i].createdAt
            );
            if (ms > latestMs) {
                latest = candidates[i];
                latestMs = ms;
            }
        }
        return latest;
    }

    /**
     * 投递新任务入队
     * 具备自动防抖去重能力, 若队列中已存在同类型同链接的活动任务则复用该任务
     */
    public enqueueTask(options: EnqueueTaskOptions): {
        task: TaskItem;
        deduplicated: boolean;
    } {
        const tasks = storage.getTasks();
        const urlSignature = options.urls.map(u => u.trim()).join('|');

        const existingActive = tasks.find(
            t =>
                (t.status === 'pending' || t.status === 'running') &&
                t.type === options.type &&
                t.downloaderType === options.downloaderType &&
                t.urls.map(u => u.trim()).join('|') === urlSignature
        );

        if (existingActive) {
            logger.debug(
                `忽略重复提交，复用队列中的活动任务（${options.title}）`,
                {
                    taskId: existingActive.id
                }
            );
            void this.processQueue();
            return { deduplicated: true, task: existingActive };
        }

        // 针对收藏任务立即落盘持久化, 随后依据配置决定是否自动联动预热与同步
        if (options.type === 'save') {
            const savedItems = savedLinksManager.addLinks(
                options.urls,
                options.downloaderType,
                options.resolvedContentKeys || {}
            );
            const settings = storage.getSettings();
            const incompleteWarning = options.identityCheckIncomplete
                ? '，部分新链接未能识别内容，已按链接收藏，可能存在重复'
                : '';

            const now = toIso8601WithMs();
            const saveTask: TaskItem = {
                completedMediaCount: 0,
                createdAt: now,
                currentMediaIndex: 0,
                currentNoteIndex: options.urls.length,
                downloaderType: options.downloaderType,
                id: generateUUID(),
                identityCheckIncomplete: options.identityCheckIncomplete,
                mediaSubTasks: [],
                message: `已保存 ${options.urls.length} 个链接${incompleteWarning}`,
                noteResults: options.urls.map(url => ({
                    savedLinkId: savedItems.find(
                        item =>
                            item.url === url ||
                            (item.contentKey &&
                                item.contentKey ===
                                    (options.resolvedContentKeys?.[url] ||
                                        extractLocalContentKey(
                                            url,
                                            options.downloaderType
                                        )))
                    )?.id
                })),
                savedLinkId: savedItems[0]?.id,
                status: 'completed',
                title: options.title,
                totalMediaCount: 0,
                totalNoteCount: options.urls.length,
                type: 'save',
                updatedAt: now,
                urls: options.urls
            };

            tasks.unshift(saveTask);
            storage.setTasks(this.trimTasks(tasks));
            logger.info(saveTask.message, { taskId: saveTask.id });

            // 调度一次后台收藏同步
            syncCoordinator.scheduleSync('save_links', 400, {
                history: false,
                savedLinks: true
            });

            // 若开启了自动预热选项且存在链接则追加预热任务
            if (settings.preheatResources && savedItems.length > 0) {
                const preheatUrls = savedItems.map(i => i.url);
                this.enqueueTask({
                    downloaderType: options.downloaderType,
                    savedLinkId:
                        savedItems.length === 1 ? savedItems[0].id : undefined,
                    title: `预热收藏资源（${preheatUrls.length} 个链接）`,
                    type: 'preheat',
                    urls: preheatUrls
                });
            }

            return { deduplicated: false, task: saveTask };
        }

        const now = toIso8601WithMs();
        const newTask: TaskItem = {
            completedMediaCount: 0,
            createdAt: now,
            currentMediaIndex: 0,
            currentNoteIndex: 0,
            downloaderType: options.downloaderType,
            forceReExtract: options.forceReExtract,
            id: generateUUID(),
            mediaSubTasks: [],
            message: '等待执行...',
            noteResults:
                options.type === 'download' || options.type === 'preheat'
                    ? options.urls.map(url => ({
                          savedLinkId:
                              options.type === 'preheat'
                                  ? options.savedLinkId ||
                                    savedLinksManager.getActiveItemByUrl(
                                        url,
                                        extractLocalContentKey(
                                            url,
                                            options.downloaderType
                                        )
                                    )?.id
                                  : undefined
                      }))
                    : undefined,
            savedLinkId: options.savedLinkId,
            status: 'pending',
            title: options.title,
            totalMediaCount: 0,
            totalNoteCount: Math.max(1, options.urls.length),
            type: options.type,
            updatedAt: now,
            urls: options.urls
        };

        tasks.unshift(newTask);
        storage.setTasks(this.trimTasks(tasks));

        void this.processQueue();
        return { deduplicated: false, task: newTask };
    }

    /**
     * 取消等待中或运行中的队列任务
     * 取消客户端网络请求并更新本地记录为取消状态
     */
    public cancelTask(taskId: string): boolean {
        const controller = this.activeAbortControllers.get(taskId);
        if (controller) {
            controller.abort();
            this.activeAbortControllers.delete(taskId);
        }

        const tasks = storage.getTasks();
        const idx = tasks.findIndex(t => isSameId(t.id, taskId));
        if (idx === -1) {
            return false;
        }

        const current = tasks[idx];
        if (current.status !== 'pending' && current.status !== 'running') {
            return false;
        }

        const extraHint =
            current.type === 'preheat'
                ? '（注：已发往服务端的缓存操作可能仍在服务端后台继续完成）'
                : '';

        tasks[idx] = {
            ...current,
            mediaSubTasks: (current.mediaSubTasks || []).map(st =>
                st.status === 'running' || st.status === 'pending'
                    ? { ...st, error: '用户取消', status: 'cancelled' }
                    : st
            ),
            message: `已取消任务${extraHint}`,
            status: 'cancelled',
            updatedAt: toIso8601WithMs()
        };
        storage.setTasks(tasks);
        logger.info(`已取消任务（${current.title}）`, { taskId: current.id });
        return true;
    }

    /**
     * 重试失败或已取消的任务
     * 支持传入仅重试失败媒体项或强制重新解析缓存的选项
     */
    public retryTask(
        taskId: string,
        options?: { onlyFailedSubTasks?: boolean; forceReExtract?: boolean }
    ): TaskItem | null {
        const tasks = storage.getTasks();
        const idx = tasks.findIndex(t => isSameId(t.id, taskId));
        if (idx === -1) {
            return null;
        }

        const target = tasks[idx];
        if (target.status === 'running' || target.status === 'pending') {
            return target;
        }

        const keepCompletedSubTasks =
            options?.onlyFailedSubTasks &&
            !options?.forceReExtract &&
            target.mediaSubTasks &&
            target.mediaSubTasks.some(s => s.status === 'completed');

        tasks[idx] = {
            ...target,
            downloadFailurePending: this.needsAttention(target),
            error: undefined,
            forceReExtract: options?.forceReExtract ?? target.forceReExtract,
            mediaSubTasks: keepCompletedSubTasks
                ? target.mediaSubTasks.map(s =>
                      s.status === 'completed'
                          ? s
                          : {
                                ...s,
                                error: undefined,
                                progressPercent: 0,
                                status: 'pending'
                            }
                  )
                : [],
            message: options?.forceReExtract
                ? '等待重新解析并重试...'
                : keepCompletedSubTasks
                  ? '等待重试失败的媒体项...'
                  : '等待重试...',
            noteResults: Array.from(target.urls.keys(), index => ({
                savedLinkId: target.noteResults?.[index]?.savedLinkId
            })),
            status: 'pending',
            updatedAt: toIso8601WithMs()
        };

        storage.setTasks(tasks);
        void this.processQueue();
        return tasks[idx];
    }

    /** 清理已完成或已取消的历史任务项 */
    public clearFinishedTasks(): number {
        const tasks = storage.getTasks();
        const remaining = tasks.filter(
            t =>
                this.needsAttention(t) ||
                (t.status !== 'completed' && t.status !== 'cancelled')
        );
        const removedCount = tasks.length - remaining.length;
        if (removedCount > 0) {
            storage.setTasks(remaining);
        }
        return removedCount;
    }

    /** 移除单条非活跃任务 */
    public removeTask(taskId: string): boolean {
        const tasks = storage.getTasks();
        const target = tasks.find(t => isSameId(t.id, taskId));
        if (!target) {
            return false;
        }
        if (target.status === 'running') {
            this.cancelTask(taskId);
        }
        const next = storage.getTasks().filter(t => !isSameId(t.id, taskId));
        storage.setTasks(next);
        return true;
    }

    /**
     * 单任务串行执行调度循环
     * 依靠跨标签页租约锁确保多标签页环境下仅单实例消费执行
     */
    public async processQueue(): Promise<void> {
        if (this.isProcessingLoop) {
            return;
        }
        this.isProcessingLoop = true;

        try {
            while (true) {
                const allTasks = storage.getTasks();
                // 按照创建时间正序获取待处理任务
                const nextTask = [...allTasks]
                    .reverse()
                    .find(t => t.status === 'pending');

                if (!nextTask) {
                    break;
                }

                const leaseKey = this.getLeaseKey();
                if (!storage.tryAcquireLease(leaseKey, 15000, nextTask.id)) {
                    logger.debug(
                        '其他标签页正在执行队列任务，本标签页转为等待'
                    );
                    break;
                }

                this.startLeaseHeartbeat(leaseKey, nextTask.id);
                try {
                    await this.executeSingleTask(nextTask.id);
                } finally {
                    this.stopLeaseHeartbeat();
                    storage.releaseLease(leaseKey);
                }
            }
        } finally {
            this.isProcessingLoop = false;
        }
    }

    private startLeaseHeartbeat(leaseKey: string, taskId: string): void {
        this.stopLeaseHeartbeat();
        this.leaseHeartbeatTimer = setInterval(() => {
            const task = this.getTaskById(taskId);
            if (
                task?.status !== 'running' ||
                task.executorTabId !== CURRENT_TAB_ID ||
                !storage.renewLease(leaseKey, 15000, taskId)
            ) {
                this.activeAbortControllers.get(taskId)?.abort();
                this.stopLeaseHeartbeat();
            }
        }, 4000);
        this.leaseHeartbeatTimer?.unref?.();
    }

    private stopLeaseHeartbeat(): void {
        if (this.leaseHeartbeatTimer) {
            clearInterval(this.leaseHeartbeatTimer);
            this.leaseHeartbeatTimer = null;
        }
    }

    private updateTaskState(
        taskId: string,
        updater: (prev: TaskItem) => Partial<TaskItem>
    ): TaskItem | null {
        const tasks = storage.getTasks();
        const idx = tasks.findIndex(t => isSameId(t.id, taskId));
        if (idx === -1) {
            return null;
        }
        const patch = updater(tasks[idx]);
        if (tasks[idx].type === 'download' || tasks[idx].type === 'preheat') {
            if (patch.status === 'failed' && tasks[idx].status !== 'failed') {
                patch.downloadFailurePending = true;
                patch.downloadFailureId = generateUUID();
            } else if (patch.status === 'completed') {
                patch.downloadFailurePending = false;
            }
        }
        tasks[idx] = {
            ...tasks[idx],
            ...patch,
            updatedAt: toIso8601WithMs()
        };
        storage.setTasks(tasks);
        return tasks[idx];
    }

    private async executeSingleTask(taskId: string): Promise<void> {
        const task = this.getTaskById(taskId);
        if (!task || task.status !== 'pending') {
            return;
        }

        const controller = new AbortController();
        this.activeAbortControllers.set(task.id, controller);

        this.updateTaskState(task.id, () => ({
            error: undefined,
            executorTabId: CURRENT_TAB_ID,
            message: '正在执行...',
            status: 'running'
        }));

        const namespace = storage.getActiveNamespace();
        const isCurrent = () => {
            const current = this.getTaskById(task.id);
            return (
                storage.getActiveNamespace() === namespace &&
                this.activeAbortControllers.get(task.id) === controller &&
                current?.status === 'running' &&
                current.executorTabId === CURRENT_TAB_ID
            );
        };
        const update = (updater: (prev: TaskItem) => Partial<TaskItem>) => {
            if (!isCurrent()) {
                controller.abort();
                return null;
            }
            return this.updateTaskState(task.id, updater);
        };

        try {
            if (task.type === 'sync') {
                const res = await syncCoordinator.syncNow({
                    reason: 'task_queue_sync',
                    signal: controller.signal
                });
                const ok = res.savedLinks.ok && res.history.ok;
                const errMsg = [res.savedLinks.error, res.history.error]
                    .filter(Boolean)
                    .join('；');
                const syncSummary =
                    `同步完成（收藏推送 ${res.savedLinks.pushedCount}/拉取 ${res.savedLinks.pulledCount}，` +
                    `历史推送 ${res.history.pushedCount}/拉取 ${res.history.pulledCount}）`;
                update(() => ({
                    currentNoteIndex: 1,
                    error: ok ? undefined : errMsg,
                    message: ok ? syncSummary : `同步失败：${errMsg}`,
                    status: ok ? 'completed' : 'failed',
                    totalNoteCount: 1
                }));
                return;
            }

            if (task.type === 'preheat') {
                const outcome = await preheatService.preheatLinks({
                    isCurrent,
                    items: task.urls.map(u => ({
                        downloaderType: task.downloaderType,
                        savedLinkId:
                            task.urls.length === 1
                                ? task.savedLinkId
                                : undefined,
                        url: u
                    })),
                    onProgress: p => {
                        update(() => ({
                            currentNoteIndex: p.currentUrlIndex,
                            message: p.message,
                            totalNoteCount: p.totalUrlCount
                        }));
                    },
                    signal: controller.signal,
                    taskId: task.id
                });

                if (controller.signal.aborted) {
                    update(() => ({
                        message:
                            '已取消预热（已发往服务端的缓存操作可能仍在继续）',
                        status: 'cancelled'
                    }));
                    return;
                }

                update(() => ({
                    completedMediaCount: outcome.totalCachedCount,
                    error: outcome.ok ? undefined : outcome.error,
                    message: outcome.ok
                        ? `预热成功，共缓存 ${outcome.totalCachedCount} 个资源`
                        : `预热未完成：${outcome.error || '请检查服务端 S3 配置'}`,
                    noteResults: task.urls.map((url, index) => ({
                        ...task.noteResults?.[index],
                        error: outcome.failedUrls.find(item => item.url === url)
                            ?.error
                    })),
                    status: outcome.ok ? 'completed' : 'failed',
                    totalMediaCount: outcome.totalCachedCount
                }));
                return;
            }

            if (task.type === 'download') {
                let totalCompletedNotes = 0;
                let totalCompletedMedia = 0;
                let lastError: string | undefined;
                let anyPartial = false;

                for (let i = 0; i < task.urls.length; i++) {
                    if (controller.signal.aborted) {
                        break;
                    }
                    const url = task.urls[i];
                    const noteIdx = i + 1;
                    const updateNote = (result: {
                        historyId?: string;
                        error?: string;
                    }) =>
                        update(previous => ({
                            noteResults: Array.from(task.urls.keys(), index =>
                                index === i
                                    ? {
                                          ...previous.noteResults?.[index],
                                          ...result
                                      }
                                    : (previous.noteResults?.[index] ?? {})
                            )
                        }));

                    // 若单链接下载任务带有待重试子任务列表则传给单任务下载服务
                    const retrySubTasks =
                        task.urls.length === 1 &&
                        task.mediaSubTasks &&
                        task.mediaSubTasks.length > 0 &&
                        !task.forceReExtract
                            ? task.mediaSubTasks
                            : undefined;

                    const dlOutcome = await downloadService.downloadSingleNote({
                        currentNoteIndex: noteIdx,
                        downloaderType: task.downloaderType,
                        existingSubTasksToRetry: retrySubTasks,
                        forceReExtract: task.forceReExtract,
                        isCurrent,
                        onHistoryRecorded: id => {
                            updateNote({ historyId: id });
                        },
                        onProgress: p => {
                            update(() => ({
                                completedMediaCount: p.completedMediaCount,
                                currentMediaIndex: p.currentMediaIndex,
                                currentNoteIndex: p.currentNoteIndex,
                                mediaSubTasks: p.mediaSubTasks,
                                message: p.message,
                                totalMediaCount: p.totalMediaCount,
                                totalNoteCount: p.totalNoteCount,
                                usedCachedUrls: p.usedCachedUrls
                            }));
                        },
                        savedLinkId:
                            task.urls.length === 1
                                ? task.savedLinkId
                                : undefined,
                        signal: controller.signal,
                        taskId: task.id,
                        totalNoteCount: task.urls.length,
                        url
                    });

                    totalCompletedMedia += dlOutcome.completedMediaCount;
                    if (dlOutcome.ok) {
                        totalCompletedNotes++;
                    } else {
                        lastError = dlOutcome.error;
                        updateNote({ error: dlOutcome.error || '下载失败' });
                        if (dlOutcome.partialSuccess) {
                            anyPartial = true;
                        }
                    }
                }

                if (controller.signal.aborted) {
                    update(() => ({
                        message: '下载已取消',
                        status: 'cancelled'
                    }));
                    return;
                }

                const allSuccess = totalCompletedNotes === task.urls.length;
                const finalStatus: TaskStatus = allSuccess
                    ? 'completed'
                    : 'failed';
                const finalMsg = allSuccess
                    ? `下载完成，共保存 ${totalCompletedMedia} 个图片或视频`
                    : lastError ||
                      (anyPartial
                          ? '部分媒体下载失败，可点击重试'
                          : '下载失败');

                update(() => ({
                    error: allSuccess ? undefined : finalMsg,
                    message: finalMsg,
                    status: finalStatus
                }));
            }
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            update(() => ({
                error: msg,
                message: controller.signal.aborted
                    ? '已取消'
                    : `任务异常：${msg}`,
                status: controller.signal.aborted ? 'cancelled' : 'failed'
            }));
        } finally {
            if (this.activeAbortControllers.get(task.id) === controller) {
                this.activeAbortControllers.delete(task.id);
            }
        }
    }

    private trimTasks(tasks: TaskItem[]): TaskItem[] {
        if (tasks.length <= MAX_TASK_ITEMS) {
            return tasks;
        }
        const active = tasks.filter(
            t =>
                t.status === 'pending' ||
                t.status === 'running' ||
                this.needsAttention(t)
        );
        const inactive = tasks.filter(
            t =>
                t.status !== 'pending' &&
                t.status !== 'running' &&
                !this.needsAttention(t)
        );
        return [
            ...active,
            ...inactive.slice(0, Math.max(0, MAX_TASK_ITEMS - active.length))
        ];
    }
}

export const taskQueue = new TaskQueueManager();
