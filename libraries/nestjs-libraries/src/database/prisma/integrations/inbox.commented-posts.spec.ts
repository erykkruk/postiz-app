import { describe, expect, it } from 'vitest';
import {
  COMMENTED_POSTS_PER_RUN,
  CommentedPost,
  countsToSave,
  postsToRead,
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

const ids = (posts: CommentedPost[]) => posts.map((p) => p.releaseId);

const times = <T>(count: number, item: T) => Array<T>(count).fill(item);

describe('postsToRead', () => {
  it('reads a post never read before and one whose count moved, nothing else', () => {
    // Arrange
    const posts = [
      post({ releaseId: 'new' }),
      post({ releaseId: 'moved', comments: 3 }),
      post({ releaseId: 'same', comments: 5 }),
    ];

    // Act
    const due = postsToRead(posts, { moved: '2', same: '5' }, []);

    // Assert
    expect(ids(due)).toEqual(['new', 'moved']);
  });

  it('puts promoted posts first and keeps the newest first within each group', () => {
    // Arrange
    const posts = [
      post({ releaseId: 'newest' }),
      post({ releaseId: 'ad-newer', source: 'paid' }),
      post({ releaseId: 'older' }),
      post({ releaseId: 'ad-older', source: 'paid' }),
    ];

    // Act
    const due = postsToRead(posts, {}, []);

    // Assert
    expect(ids(due)).toEqual(['ad-newer', 'ad-older', 'newest', 'older']);
  });

  it('takes no more than one run reads, promoted posts before the rest', () => {
    // Arrange
    const organic = times(COMMENTED_POSTS_PER_RUN, 0).map((_, i) =>
      post({ releaseId: `organic-${i}` })
    );
    const ad = post({ releaseId: 'ad', source: 'paid' });

    // Act
    const due = postsToRead([...organic, ad], {}, []);

    // Assert
    expect(due).toHaveLength(COMMENTED_POSTS_PER_RUN);
    expect(ids(due).slice(0, 2)).toEqual(['ad', 'organic-0']);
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
    const due = postsToRead(posts, {}, [
      { postId: PAGE_POST_ID, postUrl: REEL_URL },
      { postId: IG_MEDIA_ID },
    ]);

    // Assert
    expect(ids(due)).toEqual(['older']);
  });

  it('still reads a post recentComments returned only a part of', () => {
    // Arrange
    const posts = [post({ comments: 25 })];

    // Act
    const due = postsToRead(posts, {}, times(10, { postId: IG_MEDIA_ID }));

    // Assert
    expect(ids(due)).toEqual([IG_MEDIA_ID]);
  });
});

describe('countsToSave', () => {
  it('remembers a post that was read or is gone until its count moves', () => {
    // Arrange
    const read = post({ releaseId: 'read', comments: 4 });
    const gone = post({ releaseId: 'gone', comments: 7 });

    // Act
    const counts = countsToSave([
      { post: read, result: 'read' },
      { post: gone, result: 'gone' },
    ]);

    // Assert
    expect(counts).toEqual({ read: '4', gone: '7' });
    expect(postsToRead([read, gone], counts, [])).toEqual([]);
    expect(postsToRead([{ ...gone, comments: 8 }], counts, [])).toHaveLength(1);
  });

  it('keeps a failed post due, behind the ones that never failed', () => {
    // Arrange
    const failed = post({ releaseId: 'failed-ad', source: 'paid' });
    const other = post({ releaseId: 'other' });

    // Act
    const counts = countsToSave([{ post: failed, result: 'failed' }]);

    // Assert
    expect(ids(postsToRead([failed, other], counts, []))).toEqual([
      'other',
      'failed-ad',
    ]);
  });
});

describe('shouldStop', () => {
  it('stops when nothing in the batch could be read', () => {
    expect(
      shouldStop([
        { post: post(), result: 'failed' },
        { post: post(), result: 'failed' },
      ])
    ).toBe(true);
  });

  it('goes on when the platform answered about at least one post', () => {
    expect(
      shouldStop([
        { post: post(), result: 'failed' },
        { post: post(), result: 'gone' },
      ])
    ).toBe(false);
  });
});
