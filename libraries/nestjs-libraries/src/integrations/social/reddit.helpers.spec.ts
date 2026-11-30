import { describe, expect, it } from 'vitest';
import {
  flattenCommentTree,
  groupMessages,
  inboxCommentReplies,
  parseRedditUrl,
  postStatsFromInfo,
  rateLimitWaitMs,
  redditWriteError,
  uniqueById,
} from './reddit.helpers';

const OWN_ID = 'abc123';
const OWN_NAME = 'BuzzinUser';

const comment = (data: Record<string, unknown>) => ({ kind: 't1', data });
const message = (data: Record<string, unknown>) => ({ kind: 't4', data });
const listing = (children: unknown[]) => ({ kind: 'Listing', data: { children } });

describe('parseRedditUrl', () => {
  it('reads a post permalink', () => {
    expect(
      parseRedditUrl('https://www.reddit.com/r/boardgames/comments/1h2x3y/some_title/')
    ).toEqual({ fullname: 't3_1h2x3y', kind: 'post', postId: '1h2x3y' });
  });

  it('reads an old style comment permalink', () => {
    expect(
      parseRedditUrl(
        'https://old.reddit.com/r/boardgames/comments/1h2x3y/some_title/m9k2l1/?context=3'
      )
    ).toEqual({ fullname: 't1_m9k2l1', kind: 'comment', postId: '1h2x3y' });
  });

  it('reads a new style comment permalink', () => {
    expect(
      parseRedditUrl('https://www.reddit.com/r/boardgames/comments/1h2x3y/comment/m9k2l1/')
    ).toEqual({ fullname: 't1_m9k2l1', kind: 'comment', postId: '1h2x3y' });
  });

  it('reads a redd.it short link', () => {
    expect(parseRedditUrl('https://redd.it/1h2x3y')).toEqual({
      fullname: 't3_1h2x3y',
      kind: 'post',
      postId: '1h2x3y',
    });
  });

  it('refuses share links, other hosts and garbage', () => {
    expect(parseRedditUrl('https://www.reddit.com/r/boardgames/s/AbCdEf')).toHaveProperty('error');
    expect(parseRedditUrl('https://evilreddit.com/r/x/comments/abc/')).toHaveProperty('error');
    expect(parseRedditUrl('https://www.reddit.com/r/boardgames/')).toHaveProperty('error');
    expect(parseRedditUrl('not a link')).toHaveProperty('error');
  });
});

describe('flattenCommentTree', () => {
  const tree = listing([
    comment({
      id: 'c1',
      name: 't1_c1',
      body: 'Great game',
      author: 'someone',
      author_fullname: 't2_zzz',
      parent_id: 't3_p1',
      created_utc: 1700000000,
      permalink: '/r/x/comments/p1/t/c1/',
      replies: listing([
        comment({
          id: 'c2',
          name: 't1_c2',
          body: 'Thanks!',
          author: OWN_NAME,
          author_fullname: `t2_${OWN_ID}`,
          parent_id: 't1_c1',
          created_utc: 1700000100,
          permalink: '/r/x/comments/p1/t/c2/',
          replies: '',
        }),
      ]),
    }),
    comment({
      id: 'c3',
      name: 't1_c3',
      body: '[removed]',
      author: '[deleted]',
      parent_id: 't3_p1',
      created_utc: 1700000200,
      replies: '',
    }),
    { kind: 'more', data: { children: ['c9'] } },
  ]);

  it('flattens replies, links parents and marks our own comment', () => {
    const out = flattenCommentTree(tree, OWN_ID, {
      id: 'p1',
      title: 'Our post',
      permalink: '/r/x/comments/p1/t/',
    });

    expect(out.map((c) => c.id)).toEqual(['t1_c1', 't1_c2']);
    expect(out[0].parentId).toBeUndefined();
    expect(out[0].isOwnComment).toBe(false);
    expect(out[0].authorId).toBe('zzz');
    expect(out[0].postId).toBe('p1');
    expect(out[0].postUrl).toBe('https://www.reddit.com/r/x/comments/p1/t/');
    expect(out[1].parentId).toBe('t1_c1');
    expect(out[1].isOwnComment).toBe(true);
    expect(out[1].authorId).toBe(OWN_ID);
    expect(out[1].createdAt).toBe(new Date(1700000100 * 1000).toISOString());
  });
});

describe('inboxCommentReplies', () => {
  it('keeps comment replies, drops private messages', () => {
    const out = inboxCommentReplies(
      listing([
        comment({
          id: 'r1',
          name: 't1_r1',
          body: 'reply to you',
          author: 'other',
          author_fullname: 't2_other',
          parent_id: 't1_ours',
          link_id: 't3_theirpost',
          link_title: 'Their thread',
          context: '/r/x/comments/theirpost/slug/r1/?context=3',
          created_utc: 1700000000,
        }),
        message({ id: 'm1', name: 't4_m1', body: 'pm' }),
      ]),
      OWN_ID
    );

    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      id: 't1_r1',
      parentId: 't1_ours',
      postId: 'theirpost',
      postText: 'Their thread',
      permalink: 'https://www.reddit.com/r/x/comments/theirpost/slug/r1/?context=3',
      postUrl: 'https://www.reddit.com/r/x/comments/theirpost/slug/',
    });
  });
});

describe('groupMessages', () => {
  it('threads inbox and sent messages and finds the message to answer', () => {
    const inbox = listing([
      message({
        id: 'm1',
        name: 't4_m1',
        author: 'alice',
        dest: OWN_NAME,
        subject: 'Question',
        body: 'Hi, how many players?',
        created_utc: 1700000000,
        new: true,
      }),
      message({
        id: 'm3',
        name: 't4_m3',
        author: 'alice',
        dest: OWN_NAME,
        subject: 're: Question',
        body: 'Thanks',
        first_message_name: 't4_m1',
        created_utc: 1700000300,
      }),
      message({
        id: 'mod',
        name: 't4_mod',
        author: OWN_NAME,
        dest: '#somesub',
        body: 'modmail',
        created_utc: 1700000400,
      }),
    ]);
    const sent = listing([
      message({
        id: 'm2',
        name: 't4_m2',
        author: OWN_NAME,
        dest: 'alice',
        subject: 're: Question',
        body: 'Up to 12',
        first_message_name: 't4_m1',
        created_utc: 1700000200,
      }),
      message({
        id: 'm4',
        name: 't4_m4',
        author: OWN_NAME,
        dest: 'bob',
        subject: 'Hello',
        body: 'We started it',
        created_utc: 1700000100,
      }),
    ]);

    const out = groupMessages(inbox, sent, OWN_NAME.toLowerCase());

    expect(out).toHaveLength(2);
    const [alice, bob] = out;
    expect(alice.id).toBe('t4_m1');
    expect(alice.participantId).toBe('alice');
    expect(alice.subject).toBe('Question');
    expect(alice.replyToId).toBe('t4_m3');
    expect(alice.unread).toBe(true);
    expect(alice.messages.map((m) => m.text)).toEqual([
      'Hi, how many players?',
      'Up to 12',
      'Thanks',
    ]);
    expect(alice.messages.map((m) => m.isFromUs)).toEqual([false, true, false]);

    expect(bob.participantId).toBe('bob');
    expect(bob.replyToId).toBeUndefined();
  });
});

describe('postStatsFromInfo', () => {
  it('sums several subreddits and leaves views unset when Reddit sends null', () => {
    const out = postStatsFromInfo(
      listing([
        {
          kind: 't3',
          data: {
            ups: 10,
            score: 10,
            upvote_ratio: 0.9,
            num_comments: 4,
            num_crossposts: 1,
            view_count: null,
            permalink: '/r/a/comments/p1/t/',
          },
        },
        {
          kind: 't3',
          data: {
            ups: 6,
            score: 5,
            upvote_ratio: 0.8,
            num_comments: 1,
            num_crossposts: 0,
            view_count: null,
            permalink: '/r/b/comments/p2/t/',
          },
        },
      ])
    );

    expect(out).toEqual({
      likes: 16,
      comments: 5,
      permalink: 'https://www.reddit.com/r/a/comments/p1/t/',
      extra: { score: 15, upvoteRatioPercent: 85, crossposts: 1 },
    });
    expect(out).not.toHaveProperty('views');
  });

  it('reports views only when Reddit fills them', () => {
    const out = postStatsFromInfo(
      listing([{ kind: 't3', data: { ups: 1, num_comments: 0, view_count: 42 } }])
    );
    expect(out.views).toBe(42);
  });

  it('returns nothing for a deleted post', () => {
    expect(postStatsFromInfo(listing([]))).toEqual({});
  });
});

describe('redditWriteError', () => {
  it('names the rate limit', () => {
    expect(
      redditWriteError({
        json: {
          errors: [['RATELIMIT', 'you are doing that too much. try again in 5 minutes.', 'ratelimit']],
        },
      })
    ).toBe('Reddit rate limit: you are doing that too much. try again in 5 minutes.');
  });

  it('is undefined on success', () => {
    expect(redditWriteError({ json: { errors: [], data: {} } })).toBeUndefined();
  });
});

describe('rateLimitWaitMs', () => {
  it('waits only when the budget is nearly gone', () => {
    expect(rateLimitWaitMs('50.0', '300', 60000)).toBe(0);
    expect(rateLimitWaitMs(null, null, 60000)).toBe(0);
    expect(rateLimitWaitMs('1.0', '12', 60000)).toBe(12000);
    expect(rateLimitWaitMs('0', '600', 60000)).toBe(60000);
  });
});

describe('uniqueById', () => {
  it('keeps the first occurrence', () => {
    expect(uniqueById([{ id: 'a', v: 1 }, { id: 'a', v: 2 }, { id: 'b', v: 3 }])).toEqual([
      { id: 'a', v: 1 },
      { id: 'b', v: 3 },
    ]);
  });
});
