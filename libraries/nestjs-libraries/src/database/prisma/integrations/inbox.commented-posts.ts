import { orderBy } from 'lodash';
import type { SocialComment } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { releaseIdCandidates } from './inbox.post-preview';

/**
 * A published post the platform counts comments under, promoted creatives
 * included. The count comes from the statistics sync, not from the inbox.
 */
export type CommentedPost = {
  releaseId: string;
  comments: number;
  source: string;
  publishedAt: Date | null;
};

export type CommentedPostRead = {
  post: CommentedPost;
  // 'gone' is final (deleted, no permission), 'failed' passes (a rate limit, an
  // outage, out of time).
  result: 'read' | 'gone' | 'failed';
};

// A burst of Graph API calls is what got the ad account flagged before, so a
// backlog (the first run) is spread over the next hourly syncs.
export const COMMENTED_POSTS_PER_RUN = 40;
export const COMMENTED_POSTS_AT_ONCE = 3;
export const COMMENTED_POSTS_PAUSE_MS = 1500;
export const COMMENTED_POSTS_TIMEOUT_MS = 90000;
// Outlasts the longest run and frees the channel by itself when one crashed.
export const COMMENTED_POSTS_LOCK_S = 120;
export const COMMENT_COUNTS_TIMEOUT_MS = 5000;

// Kept instead of a count after a failed read: the post stays due, but behind
// the others, so one that fails every time does not hold them back.
const RETRY_LAST = 'retry';

/**
 * The posts one run reads: those whose comment count moved since the last read,
 * promoted ones first. `posts` come newest first and keep that order.
 *
 * `counts` is what countsToSave returned before, by releaseId. A comment the
 * platform counts but never returns (hidden, deleted) is therefore asked about
 * once, not every hour.
 */
export const postsToRead = (
  posts: CommentedPost[],
  counts: Record<string, string>,
  justRead: Pick<SocialComment, 'postId' | 'postUrl'>[]
): CommentedPost[] => {
  // recentComments returns only the newest few comments of a post, so it read
  // the whole post when it returned at least as many as the platform counts.
  const returned = new Map<string, number>();
  for (const { postId, postUrl } of justRead) {
    for (const id of releaseIdCandidates(postId, postUrl)) {
      returned.set(id, (returned.get(id) || 0) + 1);
    }
  }

  const due = posts.filter(
    (post) =>
      counts[post.releaseId] !== String(post.comments) &&
      !releaseIdCandidates(post.releaseId).some(
        (id) => (returned.get(id) || 0) >= post.comments
      )
  );

  return orderBy(
    due,
    [
      (post) => counts[post.releaseId] === RETRY_LAST,
      (post) => post.source === 'paid',
    ],
    ['asc', 'desc']
  ).slice(0, COMMENTED_POSTS_PER_RUN);
};

/** What to remember about the posts just read, for the next postsToRead. */
export const countsToSave = (
  reads: CommentedPostRead[]
): Record<string, string> =>
  Object.fromEntries(
    reads.map(({ post, result }) => [
      post.releaseId,
      result === 'failed' ? RETRY_LAST : String(post.comments),
    ])
  );

/**
 * A whole batch that failed means the platform is limiting us or is down. Meta
 * asks to stop calling then: every further call prolongs the limit.
 */
export const shouldStop = (reads: CommentedPostRead[]): boolean =>
  reads.every(({ result }) => result === 'failed');
