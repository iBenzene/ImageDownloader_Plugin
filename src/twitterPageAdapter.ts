// src/twitterPageAdapter.ts

import {
    PageNoteContext,
    SupportedDownloaderType,
    TwitterDownloaderType
} from './types';
import { isTwitterDownloader, resolveTwitterStatusUrl } from './utils';
import { XhsPageAdapter } from './xhsPageAdapter';

const tweetSelector = 'article[data-testid="tweet"]';

const belongsToTweet = (element: Element, tweet: Element): boolean => {
    const embedded = element.closest(
        '[data-testid="quoteTweet"], [role="link"]:not(a[href])'
    );
    return (
        element.closest(tweetSelector) === tweet &&
        (!embedded || embedded === tweet || !tweet.contains(embedded))
    );
};

/** 使用时间戳链接定位当前帖子, 排除回复和引用帖 */
export const findTwitterPost = (
    doc: Document,
    noteId: string
): HTMLElement | undefined =>
    Array.from(
        doc.querySelectorAll<HTMLAnchorElement>(
            `${tweetSelector} a[href*="/status/"]`
        )
    )
        .filter(link => link.querySelector('time'))
        .find(link => {
            const tweet = link.closest(tweetSelector);
            const status = resolveTwitterStatusUrl(link.href);
            return (
                tweet &&
                status?.noteId === noteId &&
                belongsToTweet(link, tweet)
            );
        })
        ?.closest<HTMLElement>(tweetSelector) ?? undefined;

/** 从当前帖子媒体组件判断类型, 混合媒体由用户选择 */
export class TwitterPageAdapter extends XhsPageAdapter {
    private manualDownloaders = new Map<string, TwitterDownloaderType>();

    public override evaluateCurrentPage(): PageNoteContext | null {
        if (typeof window === 'undefined' || typeof document === 'undefined') {
            return null;
        }

        const status = resolveTwitterStatusUrl(window.location.href);
        if (!status) {
            this.updateContext(null);
            return null;
        }

        const tweet = findTwitterPost(document, status.noteId);
        const containsOwnMedia = (selector: string): boolean =>
            !!tweet &&
            Array.from(tweet.querySelectorAll(selector)).some(element =>
                belongsToTweet(element, tweet)
            );
        const hasPhoto = containsOwnMedia(
            '[data-testid="tweetPhoto"] img[src*="pbs.twimg.com/media/"]'
        );
        const hasVideo = containsOwnMedia('[data-testid="videoPlayer"], video');
        const media =
            status.media ??
            (hasPhoto === hasVideo ? null : hasPhoto ? 'photo' : 'video');
        const context: PageNoteContext = {
            detectedDownloader:
                media === 'photo'
                    ? 'Twitter (X) 图片下载器'
                    : media === 'video'
                      ? 'Twitter (X) 视频下载器'
                      : null,
            detectionReason:
                media === 'photo'
                    ? '已识别为图片推文'
                    : media === 'video'
                      ? '已识别为视频推文'
                      : '请选择推文的媒体类型',
            noteId: status.noteId,
            selectedDownloader:
                this.manualDownloaders.get(status.noteId) ?? null,
            title:
                tweet
                    ?.querySelector('[data-testid="tweetText"]')
                    ?.textContent?.trim()
                    .slice(0, 72) || `X 帖子 ${status.noteId}`,
            url: status.url,
            viewMode: status.media ? 'modal' : 'standalone'
        };
        this.updateContext(context);
        return context;
    }

    public override setManualDownloaderForCurrentNote(
        downloader: SupportedDownloaderType
    ): void {
        const context = this.getCurrentContext();
        if (context && isTwitterDownloader(downloader)) {
            this.manualDownloaders.set(context.noteId, downloader);
            this.updateContext({ ...context, selectedDownloader: downloader });
        }
    }
}
