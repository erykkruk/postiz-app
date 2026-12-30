import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InstagramProvider } from './instagram.provider';

const PAGE_TOKEN = 'page-token';
const STORED_TOKEN = `${PAGE_TOKEN}___user-token`;

const tokenOf = (url: string) => new URL(url).searchParams.get('access_token');

const providerAnswering = (answers: Record<string, unknown>) => {
  const provider = new InstagramProvider();
  const fetch = vi
    .spyOn(provider, 'fetch')
    .mockImplementation(async (url: any) => {
      const key = Object.keys(answers).find((part) => String(url).includes(part));
      return { json: async () => answers[key || ''] } as any;
    });
  return { provider, fetch };
};

afterEach(() => vi.restoreAllMocks());

describe('Instagram inbox with a stored "page___user" token', () => {
  it('reads the comments of recent media with the page token only', async () => {
    const { provider, fetch } = providerAnswering({
      '/ig-1/media': { data: [{ id: 'media-1', caption: 'Post' }] },
      '/media-1/comments': {
        data: [
          {
            id: 'comment-1',
            text: 'Hi',
            timestamp: '2026-12-28T10:00:00+0000',
            username: 'player',
          },
        ],
      },
    });

    const comments = await provider.recentComments('ig-1', STORED_TOKEN);

    expect(comments.map((c) => [c.id, c.postId])).toEqual([
      ['comment-1', 'media-1'],
    ]);
    expect(fetch.mock.calls.map(([url]) => tokenOf(String(url)))).toEqual([
      PAGE_TOKEN,
      PAGE_TOKEN,
    ]);
  });

  it('describes the post behind a comment with the page token only', async () => {
    const { provider, fetch } = providerAnswering({
      '/media-1': {
        caption: 'Post',
        permalink: 'https://www.instagram.com/reel/abc/',
      },
    });

    await expect(
      provider.postSummary('ig-1', 'media-1', STORED_TOKEN)
    ).resolves.toEqual({
      postId: 'media-1',
      postText: 'Post',
      postUrl: 'https://www.instagram.com/reel/abc/',
    });
    expect(tokenOf(String(fetch.mock.calls[0][0]))).toBe(PAGE_TOKEN);
  });

  it('replies to a comment with the page token only', async () => {
    const { provider, fetch } = providerAnswering({
      '/comment-1/replies': { id: 'reply-1' },
    });

    await expect(
      provider.reply('ig-1', 'comment-1', 'Thanks', STORED_TOKEN)
    ).resolves.toEqual({ id: 'reply-1' });
    expect(tokenOf(String(fetch.mock.calls[0][0]))).toBe(PAGE_TOKEN);
  });
});
