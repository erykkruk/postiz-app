import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntegrationService } from './integration.service';

const redis = vi.hoisted(() => ({
  hgetall: vi.fn(),
  hset: vi.fn(),
  set: vi.fn(),
}));
vi.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: redis,
}));
vi.mock('@gitroom/helpers/utils/timer', () => ({ timer: async () => {} }));
// Only named in the constructor, and they load every provider and a cloud SDK
vi.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
vi.mock('@gitroom/nestjs-libraries/services/encryption.service', () => ({
  EncryptionService: class {},
  integrationEncryptedFields: [],
}));

const PAGE_ID = 'page-1';
const CHANNEL = {
  id: 'channel-1',
  name: 'Buzzin: TV show',
  internalId: PAGE_ID,
  providerIdentifier: 'facebook',
  token: 'token',
};

const comment = (id: string, authorId = 'player') => ({
  id,
  authorId,
  message: `text of ${id}`,
  createdAt: '2026-12-30T10:00:00.000Z',
});

const ad = (releaseId: string) => ({
  releaseId,
  comments: 1,
  source: 'paid',
  publishedAt: new Date('2026-12-01T10:00:00Z'),
});

const setup = (releaseIds: string[], over: Record<string, unknown> = {}) => {
  const provider = {
    recentComments: vi.fn(async () => [comment('recent')]),
    comments: vi.fn(async (_: string, postId: string) => [
      comment(`under-${postId}`),
    ]),
    postSummary: vi.fn(async (_: string, postId: string) => ({
      postId,
      postText: `text of ${postId}`,
    })),
    isPostGone: (err: Error) => err.message === 'gone',
    ...over,
  };
  const inbox = {
    upsertMany: vi.fn(
      async (_: string, __: string, ___: string, items) => items
    ),
    saveSync: vi.fn(),
  };
  const stats = { commentedPosts: vi.fn(async () => releaseIds.map(ad)) };
  const service = new IntegrationService(
    { getIntegrationsList: async () => [CHANNEL] } as any,
    {} as any,
    { getSocialIntegration: () => provider } as any,
    {} as any,
    {} as any,
    {} as any,
    inbox as any,
    {} as any,
    stats as any
  );

  return {
    provider,
    inbox,
    stats,
    sync: () => service.syncChannel('org', CHANNEL, 'comment'),
  };
};

beforeEach(() => {
  redis.hgetall.mockReset().mockResolvedValue({});
  redis.hset.mockReset().mockResolvedValue(1);
  redis.set.mockReset().mockResolvedValue('OK');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('comments under promoted and older posts', () => {
  it('stores them with their post and the same rule for our own comments', async () => {
    const { inbox, sync } = setup(['ad-1'], {
      comments: async () => [comment('theirs'), comment('ours', PAGE_ID)],
    });

    const activity = await sync();

    expect(inbox.upsertMany.mock.calls[1][3]).toMatchObject([
      {
        externalId: 'theirs',
        isOwn: false,
        postId: 'ad-1',
        postText: 'text of ad-1',
      },
      { externalId: 'ours', isOwn: true },
    ]);
    expect(activity.map((a) => a.content)).toEqual([
      'text of recent',
      'text of theirs',
      'text of ours',
    ]);
    expect(redis.hset.mock.calls[0][1]).toEqual({ 'ad-1': '1' });
  });

  it('one post that cannot be read stops neither the others nor the channel', async () => {
    const { inbox, sync } = setup(['deleted', 'limited', 'fine'], {
      comments: async (_: string, postId: string) => {
        if (postId === 'fine') return [comment('under-fine')];
        throw new Error(postId === 'deleted' ? 'gone' : 'too many calls');
      },
    });

    const activity = await sync();

    expect(activity.map((a) => a.content)).toContain('text of under-fine');
    // Asked again next time only about the one that may still answer
    expect(redis.hset.mock.calls[0][1]).toEqual({
      deleted: '1',
      limited: 'retry',
      fine: '1',
    });
    expect(inbox.saveSync).toHaveBeenCalledWith('org', CHANNEL.id, 'comment');
  });

  it('stops asking when a whole batch fails', async () => {
    const comments = vi.fn(async () => {
      throw new Error('too many calls');
    });
    const { sync } = setup(['1', '2', '3', '4', '5'], { comments });

    await sync();

    expect(comments).toHaveBeenCalledTimes(3);
  });

  it('are left for the next run when Redis does not answer', async () => {
    vi.useFakeTimers();
    redis.hgetall.mockReturnValue(new Promise(() => {}));
    const { inbox, provider, sync } = setup(['ad-1']);

    const synced = sync();
    await vi.runAllTimersAsync();

    expect((await synced).map((a) => a.content)).toEqual(['text of recent']);
    expect(provider.comments).not.toHaveBeenCalled();
    expect(inbox.saveSync).toHaveBeenCalledWith('org', CHANNEL.id, 'comment');
  });

  it('are left alone while another run reads the channel', async () => {
    redis.set.mockResolvedValue(null);
    const { provider, sync } = setup(['ad-1']);

    await sync();

    expect(provider.comments).not.toHaveBeenCalled();
  });

  it('are not looked for on a platform that lists every comment', async () => {
    const { provider, stats, sync } = setup(['ad-1'], {
      postSummary: undefined,
    });

    await sync();

    expect(stats.commentedPosts).not.toHaveBeenCalled();
    expect(provider.comments).not.toHaveBeenCalled();
  });
});
