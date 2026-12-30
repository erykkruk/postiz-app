import { describe, expect, it } from 'vitest';
import {
  COMMENTED_POSTS_PER_RUN,
  CommentedPost,
  countsToSave,
  LIVE_POSTS_PER_RUN,
  LiveConversation,
  postsToRead,
  PostToRead,
  RECENT_COMMENTS_LIMIT,
  shouldStop,
} from './inbox.commented-posts';

const PAGE_POST_ID = '1226248400564827_122138570643393666';
const REEL_VIDEO_ID = '1177290231541662';
const REEL_URL = `https://www.facebook.com/reel/${REEL_VIDEO_ID}/`;
const IG_MEDIA_ID = '18047000000000001';

const post = (over: Partial<CommentedPost> = {}): CommentedPost => ({
  releaseId: IG_MEDIA_ID,
  comments: 2,
  source: 'organic',
  publishedAt: new Date('2026-12-01T10:00:00Z'),
  ...over,
});

const conversation = (
  over: Partial<LiveConversation> = {}
): LiveConversation => ({
  postId: PAGE_POST_ID,
  postText: 'Which one is made up?',
  postUrl: null,
  ...over,
});

const read = (over: Partial<Parameters<typeof postsToRead>[0]>) =>
  postsToRead({
    posts: [],
    conversations: [],
    counts: {},
    justRead: [],
    ...over,
  });

const ids = (posts: PostToRead[]) => posts.map((p) => p.postId);

const times = <T>(count: number, make: (i: number) => T) =>
  Array.from({ length: count }, (_, i) => make(i));

describe('postsToRead, posts whose count moved', () => {
  it('reads a post never read before and one whose count moved, nothing else', () => {
    // Arrange
    const posts = [
      post({ releaseId: 'new' }),
      post({ releaseId: 'moved', comments: 3 }),
      post({ releaseId: 'same', comments: 5 }),
    ];

    // Act
    const due = read({ posts, counts: { moved: '2', same: '5' } });

    // Assert
    expect(ids(due)).toEqual(['new', 'moved']);
  });

  it('puts promoted posts first, then the ones with a discussion, newest first', () => {
    // Arrange
    const posts = [
      post({ releaseId: 'only-our-link', comments: 1 }),
      post({ releaseId: 'discussion-newer', comments: 2 }),
      post({ releaseId: 'ad-newer', comments: 1, source: 'paid' }),
      post({ releaseId: 'only-our-link-older', comments: 1 }),
      post({ releaseId: 'discussion-older', comments: 9 }),
      post({ releaseId: 'ad-older', comments: 5, source: 'paid' }),
    ];

    // Act
    const due = read({ posts });

    // Assert
    expect(ids(due)).toEqual([
      'ad-newer',
      'ad-older',
      'discussion-newer',
      'discussion-older',
      'only-our-link',
      'only-our-link-older',
    ]);
  });

  it('takes no more than one run reads', () => {
    // Arrange
    const posts = times(COMMENTED_POSTS_PER_RUN + 5, (i) =>
      post({ releaseId: `post-${i}` })
    );

    // Act & assert
    expect(read({ posts })).toHaveLength(COMMENTED_POSTS_PER_RUN);
  });

  it('skips posts recentComments has just read, a reel also by its link', () => {
    // Arrange
    const posts = [
      post({ releaseId: PAGE_POST_ID, comments: 1, source: 'paid' }),
      post({ releaseId: REEL_VIDEO_ID, comments: 1 }),
      post({ releaseId: IG_MEDIA_ID, comments: 1 }),
      post({ releaseId: 'older', comments: 1 }),
    ];

    // Act
    const due = read({
      posts,
      justRead: [
        { postId: PAGE_POST_ID, postUrl: REEL_URL },
        { postId: IG_MEDIA_ID },
      ],
    });

    // Assert
    expect(ids(due)).toEqual(['older']);
  });

  it('still reads a post recentComments returned only a part of', () => {
    // Arrange
    const justRead = times(RECENT_COMMENTS_LIMIT, () => ({
      postId: IG_MEDIA_ID,
    }));

    // Act
    const due = read({ posts: [post({ comments: 25 })], justRead });

    // Assert
    expect(ids(due)).toEqual([IG_MEDIA_ID]);
  });
});

describe('postsToRead, live conversations', () => {
  it('reads them before anything else although their count did not move', () => {
    // Arrange
    const posts = [
      post({ releaseId: 'ad', source: 'paid' }),
      post({ releaseId: PAGE_POST_ID, comments: 1, source: 'paid' }),
    ];

    // Act
    const due = read({
      posts,
      conversations: [conversation(), conversation({ postId: 'earlier' })],
      counts: { [PAGE_POST_ID]: '1' },
    });

    // Assert
    expect(ids(due)).toEqual([PAGE_POST_ID, 'earlier', 'ad']);
  });

  it('takes the newest ones up to their own limit, inside the shared one', () => {
    // Arrange
    const conversations = times(LIVE_POSTS_PER_RUN + 3, (i) =>
      conversation({ postId: `live-${i}` })
    );
    const posts = times(COMMENTED_POSTS_PER_RUN, (i) =>
      post({ releaseId: `post-${i}` })
    );

    // Act
    const due = read({ posts, conversations });

    // Assert
    expect(due).toHaveLength(COMMENTED_POSTS_PER_RUN);
    expect(ids(due).slice(0, LIVE_POSTS_PER_RUN + 1)).toEqual([
      ...times(LIVE_POSTS_PER_RUN, (i) => `live-${i}`),
      'post-0',
    ]);
  });

  it('skips one recentComments returned whole, not one it cut', () => {
    // Arrange
    const justRead = [
      { postId: 'whole' },
      ...times(RECENT_COMMENTS_LIMIT, () => ({ postId: 'cut' })),
    ];

    // Act
    const due = read({
      conversations: [
        conversation({ postId: 'whole' }),
        conversation({ postId: 'cut' }),
      ],
      justRead,
    });

    // Assert
    expect(ids(due)).toEqual(['cut']);
  });

  it('reads a promoted reel once and settles both of its rows', () => {
    // Arrange
    const posts = [
      post({ releaseId: REEL_VIDEO_ID, comments: 4 }),
      post({ releaseId: PAGE_POST_ID, comments: 3, source: 'paid' }),
    ];
    const conversations = [conversation({ postUrl: REEL_URL })];

    // Act
    const due = read({ posts, conversations });

    // Assert
    expect(ids(due)).toEqual([PAGE_POST_ID]);
    expect(countsToSave([{ post: due[0], result: 'read' }])).toEqual({
      [REEL_VIDEO_ID]: '4',
      [PAGE_POST_ID]: '3',
    });
  });

  it('carries the description it has and says when there is none', () => {
    // Act
    const [known, noText, unknown] = read({
      conversations: [
        conversation({ postUrl: REEL_URL }),
        conversation({ postId: 'no-text', postText: '' }),
        conversation({ postId: 'unknown', postText: null }),
      ],
    });

    // Assert
    expect(known.summary).toEqual({
      postId: PAGE_POST_ID,
      postText: 'Which one is made up?',
      postUrl: REEL_URL,
    });
    // undefined leaves the stored link alone, null would erase it
    expect(noText.summary).toEqual({
      postId: 'no-text',
      postText: '',
      postUrl: undefined,
    });
    expect(unknown.summary).toBeUndefined();
  });

  it('are all that is read while another run works on the backlog', () => {
    // Act
    const due = read({
      posts: [post()],
      conversations: [conversation()],
      liveOnly: true,
    });

    // Assert
    expect(ids(due)).toEqual([PAGE_POST_ID]);
  });
});

describe('countsToSave', () => {
  const only = (over: Partial<CommentedPost>) =>
    read({ posts: [post(over)] })[0];

  it('remembers a post that was read or is gone until its count moves', () => {
    // Arrange
    const fine = post({ releaseId: 'read', comments: 4 });
    const gone = post({ releaseId: 'gone', comments: 7 });

    // Act
    const counts = countsToSave([
      { post: only(fine), result: 'read' },
      { post: only(gone), result: 'gone' },
    ]);

    // Assert
    expect(read({ posts: [fine, gone], counts })).toEqual([]);
    expect(ids(read({ posts: [{ ...gone, comments: 8 }], counts }))).toEqual([
      'gone',
    ]);
  });

  it('does not ask again about a conversation under a post that is gone', () => {
    // Arrange
    const conversations = [conversation()];
    const [live] = read({ conversations });

    // Act
    const counts = countsToSave([{ post: live, result: 'gone' }]);

    // Assert
    expect(read({ conversations, counts })).toEqual([]);
    // Somebody commented under it, so it can be read again
    expect(
      read({
        posts: [post({ releaseId: PAGE_POST_ID, comments: 1 })],
        conversations,
        counts,
      })
    ).toHaveLength(1);
  });

  it('keeps a failed post due, behind everything that never failed', () => {
    // Arrange
    const conversations = [conversation({ postId: 'failed-live' })];
    const posts = [
      post({ releaseId: 'failed-ad', source: 'paid' }),
      post({ releaseId: 'other', comments: 1 }),
    ];
    const [live] = read({ conversations });

    // Act
    const counts = countsToSave([
      { post: live, result: 'failed' },
      { post: only(posts[0]), result: 'failed' },
    ]);

    // Assert
    expect(ids(read({ posts, conversations, counts }))).toEqual([
      'other',
      'failed-live',
      'failed-ad',
    ]);
  });
});

describe('shouldStop', () => {
  const [some] = read({ conversations: [conversation()] });

  it('stops when nothing in the batch could be read', () => {
    expect(
      shouldStop([
        { post: some, result: 'failed' },
        { post: some, result: 'failed' },
      ])
    ).toBe(true);
  });

  it('goes on when the platform answered about at least one post', () => {
    expect(
      shouldStop([
        { post: some, result: 'failed' },
        { post: some, result: 'gone' },
      ])
    ).toBe(false);
  });
});
