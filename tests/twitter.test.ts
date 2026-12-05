// tests/twitter.test.ts

import assert from 'node:assert/strict';
import test from 'node:test';
import { Window } from 'happy-dom';
import { downloadService } from '../src/downloader';
import { getGmBridge, resetGmBridge } from '../src/gmAdapter';
import { preheatService } from '../src/preheat';
import { savedLinksManager } from '../src/savedLinks';
import { storage } from '../src/storage';
import { TwitterPageAdapter } from '../src/twitterPageAdapter';
import { renderTypePillsHtml } from '../src/ui/helpers';
import { resolveTwitterStatusUrl } from '../src/utils';

const id = '1890000123456789012';
const legacyUrl = `https://twitter.com/alice/status/${id}`;
const postUrl = `https://x.com/i/web/status/${id}`;
const photoType = 'Twitter (X) 图片下载器';
const videoType = 'Twitter (X) 视频下载器';
const photoUrl = 'https://pbs.twimg.com/media/photo?format=png&name=orig';
const videoUrl = 'https://video.twimg.com/ext_tw_video/123/clip.mp4';

test('X recognizes legacy and media permalinks while preserving the full status ID', () => {
    assert.deepEqual(
        resolveTwitterStatusUrl(`${legacyUrl}/photo/2?s=20#media`),
        {
            media: 'photo',
            noteId: id,
            url: postUrl
        }
    );
    assert.equal(
        resolveTwitterStatusUrl(`https://x.com/i/status/${id}`)?.url,
        postUrl
    );
    for (const url of [
        'https://x.com/home',
        `https://x.com.example/alice/status/${id}`,
        `https://x.com/alice/status/${id}/analytics`
    ]) {
        assert.equal(resolveTwitterStatusUrl(url), null);
    }
});

test('X detects only the current post and remembers manual selection for that post', async t => {
    const win = new Window({ url: legacyUrl });
    const previous = ['window', 'document'].map(
        name =>
            [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
    );
    for (const [name, value] of [
        ['window', win],
        ['document', win.document]
    ]) {
        Object.defineProperty(globalThis, name as string, {
            configurable: true,
            value
        });
    }
    t.after(async () => {
        for (const [name, descriptor] of previous) {
            if (descriptor) {
                Object.defineProperty(globalThis, name, descriptor);
            } else {
                Reflect.deleteProperty(globalThis, name);
            }
        }
        await win.happyDOM.abort();
    });

    win.document.body.innerHTML = `
        <article data-testid="tweet">
            <a href="/alice/status/${id}" role="link"><time>now</time></a>
            <div data-testid="tweetText">测试帖子</div>
            <a href="/alice/status/${id}/photo/1" role="link">
                <div data-testid="tweetPhoto"><img src="${photoUrl}"></div>
            </a>
            <div role="link"><div data-testid="videoPlayer"><video></video></div></div>
        </article>
        <article data-testid="tweet"><video></video></article>`;
    const adapter = new TwitterPageAdapter();
    const ctx = adapter.evaluateCurrentPage();
    assert.equal(ctx?.title, '测试帖子');
    assert.equal(ctx?.detectedDownloader, photoType);
    assert.equal(ctx?.url, postUrl);

    win.document
        .querySelector('article')
        ?.insertAdjacentHTML(
            'beforeend',
            '<div data-testid="videoPlayer"><video></video></div>'
        );
    assert.equal(adapter.evaluateCurrentPage()?.detectedDownloader, null);
    const choices = renderTypePillsHtml(null, true, 'x');
    assert.ok(choices.includes(photoType));
    assert.ok(choices.includes(videoType));

    adapter.setManualDownloaderForCurrentNote(videoType);
    win.history.pushState({}, '', `/alice/status/${id}/photo/1`);
    assert.equal(adapter.evaluateCurrentPage()?.viewMode, 'modal');
    assert.equal(adapter.getEffectiveDownloader(), videoType);
    win.history.pushState({}, '', '/bob/status/123');
    assert.equal(adapter.evaluateCurrentPage()?.selectedDownloader, null);
    win.history.pushState({}, '', '/home');
    assert.equal(adapter.evaluateCurrentPage(), null);
});

test('X extraction uses the iOS downloader names and keeps photo and video caches separate', async () => {
    resetGmBridge();
    storage.saveSettings({
        serverSideProxy: false,
        serverToken: 'test',
        serverUrl: 'https://test.invalid'
    });

    const cachedPhoto = 'https://storage.example/cache/twitter/photo.png';
    const requests: URL[] = [];
    const files: Array<{ name: string; url: string }> = [];
    const bridge = getGmBridge();
    bridge.httpRequest = async options => {
        const request = new URL(options.url);
        requests.push(request);
        const isVideo = request.searchParams.get('downloader') === videoType;
        const proxy = request.searchParams.get('useProxy') === 'true';
        return {
            headers: '',
            responseText: JSON.stringify({
                mediaUrls: [isVideo ? videoUrl : proxy ? cachedPhoto : photoUrl]
            }),
            status: 200,
            statusText: 'OK'
        };
    };
    bridge.downloadFile = async ({ name, url }) => {
        files.push({ name, url });
        return { bytesTransferred: 1024, confirmedByManager: true };
    };

    const [saved] = savedLinksManager.addLinks([legacyUrl], photoType);
    const duplicate = await savedLinksManager.prepareSaveLinks(
        [postUrl],
        photoType
    );
    assert.equal(duplicate.duplicates[0]?.reason, 'same_key_saved');
    const photo = await downloadService.downloadSingleNote({
        downloaderType: photoType,
        url: postUrl
    });
    assert.equal(photo.ok, true);
    assert.equal(photo.mediaSubTasks[0]?.label, '图片 #1');
    assert.deepEqual(files[0], {
        name: `benben-twitter-${id}-01.png`,
        url: photoUrl
    });

    const preheat = await preheatService.preheatLinks({
        items: [
            { downloaderType: photoType, savedLinkId: saved.id, url: legacyUrl }
        ]
    });
    assert.equal(preheat.ok, true);
    const cached = await downloadService.downloadSingleNote({
        downloaderType: photoType,
        url: postUrl
    });
    assert.equal(cached.usedCachedUrls, true);

    storage.saveSettings({ serverSideProxy: true });
    const video = await downloadService.downloadSingleNote({
        downloaderType: videoType,
        url: postUrl
    });
    assert.equal(video.ok, true);
    assert.equal(video.usedCachedUrls, false);
    assert.equal(video.mediaSubTasks[0]?.label, '视频 #1');
    assert.deepEqual(files.at(-1), {
        name: `benben-twitter-${id}-01.mp4`,
        url: videoUrl
    });
    assert.deepEqual(savedLinksManager.getItemById(saved.id)?.cachedUrls, [
        cachedPhoto
    ]);
    assert.deepEqual(
        requests.map(url => [
            url.pathname,
            url.searchParams.get('downloader'),
            url.searchParams.get('useProxy'),
            url.searchParams.get('url')
        ]),
        [
            ['/v1/extract', photoType, 'false', postUrl],
            ['/v1/extract', photoType, 'true', legacyUrl],
            ['/v1/extract', videoType, 'true', postUrl]
        ]
    );

    const request = bridge.httpRequest;
    bridge.httpRequest = async options => {
        savedLinksManager.addLinks([postUrl], videoType);
        return request(options);
    };
    const stalePreheat = await preheatService.preheatLinks({
        items: [
            { downloaderType: photoType, savedLinkId: saved.id, url: legacyUrl }
        ]
    });
    assert.equal(stalePreheat.ok, true);
    const updated = savedLinksManager.getItemById(saved.id);
    assert.equal(updated?.downloaderType, videoType);
    assert.equal(updated?.cachedUrls, null);
    assert.equal(updated?.preheatState, 'unpreheated');
});
