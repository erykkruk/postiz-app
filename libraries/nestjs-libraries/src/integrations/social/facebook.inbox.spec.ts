import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BadBody } from '../social.abstract';
import { FacebookProvider } from './facebook.provider';

const PAGE_ID = '1226248400564827';
const PAGE_POST_ID = `${PAGE_ID}_122138570643393666`;
const REEL_VIDEO_ID = '1177290231541662';
const TOKEN = 'page-token';

const providerAnswering = (answer: () => unknown) => {
  const provider = new FacebookProvider();
  const fetch = vi
    .spyOn(provider, 'fetch')
    .mockImplementation(async () => ({ json: async () => answer() } as any));
  return { provider, fetch };
};

const fieldsOf = (url: unknown) =>
  new URL(String(url)).searchParams.get('fields')?.split(',');

// What SocialAbstract.fetch throws for a refusal of the platform
const refusal = (error: Record<string, unknown>) =>
  new BadBody(
    'read comments',
    JSON.stringify({ error }),
    '{}',
    'Unknown Error'
  );

afterEach(() => vi.restoreAllMocks());

describe('Facebook post behind a comment', () => {
  it('describes a page post with its message and link', async () => {
    const { provider, fetch } = providerAnswering(() => ({
      id: PAGE_POST_ID,
      message: 'Which one is made up?',
      permalink_url: 'https://www.facebook.com/buzzin/posts/1',
    }));

    await expect(
      provider.postSummary(PAGE_ID, PAGE_POST_ID, TOKEN)
    ).resolves.toEqual({
      postId: PAGE_POST_ID,
      postText: 'Which one is made up?',
      postUrl: 'https://www.facebook.com/buzzin/posts/1',
    });
    expect(fieldsOf(fetch.mock.calls[0][0])).toEqual([
      'permalink_url',
      'message',
    ]);
  });

  it('reads a reel by its video fields and points at its page post', async () => {
    const { provider, fetch } = providerAnswering(() => ({
      id: REEL_VIDEO_ID,
      post_id: '122138570643393666',
      description: 'Which one is made up?',
      permalink_url: `/reel/${REEL_VIDEO_ID}/`,
    }));

    await expect(
      provider.postSummary(PAGE_ID, REEL_VIDEO_ID, TOKEN)
    ).resolves.toEqual({
      postId: PAGE_POST_ID,
      postText: 'Which one is made up?',
      postUrl: `https://www.facebook.com/reel/${REEL_VIDEO_ID}/`,
    });
    // A video has no `message`: asking for it fails the whole request
    expect(fieldsOf(fetch.mock.calls[0][0])).not.toContain('message');
  });

  it('keeps the post without a description when the read fails', async () => {
    const { provider } = providerAnswering(() => {
      throw new Error('fetch failed');
    });

    await expect(
      provider.postSummary(PAGE_ID, PAGE_POST_ID, TOKEN)
    ).resolves.toEqual({ postId: PAGE_POST_ID });
  });
});

describe('Facebook post that cannot be read', () => {
  const provider = new FacebookProvider();

  it.each([
    ['deleted post', { code: 100, error_subcode: 33 }],
    ['missing permission', { code: 10 }],
    ['missing page permission', { code: 200 }],
  ])('%s is gone', (_, error) => {
    expect(provider.isPostGone(refusal(error))).toBe(true);
  });

  it.each([
    ['page rate limit', refusal({ code: 80001 })],
    ['app rate limit', refusal({ code: 4 })],
    ['outage', refusal({ code: 2, is_transient: true })],
    ['expired token', refusal({ code: 190 })],
    ['passing error', refusal({ code: 100, is_transient: true })],
    ['answer that is not JSON', new BadBody('', '<html>', '{}')],
    ['network failure', new TypeError('fetch failed')],
  ])('%s passes', (_, error) => {
    expect(provider.isPostGone(error)).toBe(false);
  });
});
