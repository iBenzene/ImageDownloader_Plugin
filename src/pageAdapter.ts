// src/pageAdapter.ts

import { BilibiliPageAdapter } from './bilibiliPageAdapter';
import { TWITTER_HOSTS } from './constants';
import { TwitterPageAdapter } from './twitterPageAdapter';
import { xhsPageAdapter } from './xhsPageAdapter';

const host = typeof window === 'undefined' ? '' : window.location.hostname;

export const pageAdapter = TWITTER_HOSTS.includes(host)
    ? new TwitterPageAdapter()
    : ['www.bilibili.com', 'bilibili.com', 'm.bilibili.com'].includes(host)
      ? new BilibiliPageAdapter()
      : xhsPageAdapter;
