import { sortBy } from 'lodash';
import type {
  SocialComment,
  SocialPostSummary,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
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

/** A post somebody commented under lately, the way the inbox stored it. */
export type LiveConversation = {
  postId: string;
  postText: string | null;
  postUrl: string | null;
};

export type PostToRead = {
  postId: string;
  isLive: boolean;
  // Its rows in the statistics, a promoted reel has two.
  counted: CommentedPost[];
  // Known from the inbox, so the platform is not asked about the post again.
  summary?: SocialPostSummary;
};

export type PostRead = {
  post: PostToRead;
  // 'gone' is final (deleted, no permission), 'failed' passes (a rate limit, an
  // outage, out of time).
  result: 'read' | 'gone' | 'failed';
};

// How many of the newest posts recentComments takes, and of the newest comments
// under each.
export const RECENT_COMMENTS_LIMIT = 10;

// A burst of Graph API calls is what got the ad account flagged before, and all
// channels sync at once, so a backlog is spread over the next hourly syncs.
export const COMMENTED_POSTS_PER_RUN = 15;
export const COMMENTED_POSTS_AT_ONCE = 2;
export const COMMENTED_POSTS_PAUSE_MS = 1500;
export const COMMENTED_POSTS_TIMEOUT_MS = 90000;
// Outlasts the longest run and frees the channel by itself when one crashed.
export const COMMENTED_POSTS_LOCK_S = 120;
export const COMMENT_COUNTS_TIMEOUT_MS = 5000;

// A reply inside a thread does not move the count on Facebook, so posts people
// talked under lately are read on every run. They are part of the limit above.
export const LIVE_CONVERSATION_DAYS = 14;
export const LIVE_POSTS_PER_RUN = 10;

// Kept instead of a count after a failed read: the post stays due, but behind
// the others, so one that fails every time does not hold them back.
const RETRY_LAST = 'retry';
// Put before the count of a post that cannot be read: it is asked about again
// only when the count moves, even if people talked under it lately.
const GONE = 'gone:';

const asLivePost = (
  { postId, postText, postUrl }: LiveConversation,
  posts: CommentedPost[]
): PostToRead => {
  const ids = releaseIdCandidates(postId, postUrl);
  const counted = posts.filter(({ releaseId }) => ids.includes(releaseId));

  return {
    postId,
    isLive: true,
    // A post the statistics do not know is remembered under its own id.
    counted: counted.length
      ? counted
      : [{ releaseId: postId, comments: 0, source: '', publishedAt: null }],
    // null means nobody has read the description yet, a post without a text
    // has an empty one.
    ...(postText === null
      ? {}
      : { summary: { postId, postText, postUrl: postUrl ?? undefined } }),
  };
};

/**
 * The posts one run reads: the ones people talked under lately, then those whose
 * comment count moved since the last read. `posts` and `conversations` come
 * newest first and keep that order within their group.
 *
 * `counts` is what countsToSave returned before, by releaseId. A comment the
 * platform counts but never returns (hidden, deleted) is therefore asked about
 * once, not every hour.
 */
export const postsToRead = ({
  posts,
  conversations,
  counts,
  justRead,
  liveOnly = false,
}: {
  posts: CommentedPost[];
  conversations: LiveConversation[];
  counts: Record<string, string>;
  justRead: Pick<SocialComment, 'postId' | 'postUrl'>[];
  liveOnly?: boolean;
}): PostToRead[] => {
  const returned = new Map<string, number>();
  for (const { postId, postUrl } of justRead) {
    for (const id of releaseIdCandidates(postId, postUrl)) {
      returned.set(id, (returned.get(id) || 0) + 1);
    }
  }

  const isGone = ({ releaseId, comments }: CommentedPost) =>
    counts[releaseId] === `${GONE}${comments}`;
  const hasFailed = ({ counted }: PostToRead) =>
    counted.some(({ releaseId }) => counts[releaseId] === RETRY_LAST);

  const live = sortBy(
    conversations
      .map((conversation) => asLivePost(conversation, posts))
      .filter(({ postId, counted }) => {
        // Fewer than it asks for: recentComments returned the whole post.
        const comments = returned.get(postId) || 0;
        const isRead = comments > 0 && comments < RECENT_COMMENTS_LIMIT;
        return !isRead && !counted.some(isGone);
      }),
    hasFailed
  ).slice(0, LIVE_POSTS_PER_RUN);
  if (liveOnly) {
    return live;
  }

  const taken = new Set(live.flatMap(({ counted }) => counted));
  const moved = posts
    .filter(
      (post) =>
        !taken.has(post) &&
        !isGone(post) &&
        counts[post.releaseId] !== String(post.comments) &&
        // recentComments returned at least as many as the platform counts
        !releaseIdCandidates(post.releaseId).some(
          (id) => (returned.get(id) || 0) >= post.comments
        )
    )
    .map(
      (post): PostToRead => ({
        postId: post.releaseId,
        isLive: false,
        counted: [post],
      })
    );

  const group = (post: PostToRead) => {
    const [{ source, comments }] = post.counted;
    if (hasFailed(post)) return 5;
    if (post.isLive) return 1;
    if (source === 'paid') return 2;
    // A single comment is nearly always our own, the link under the post.
    return comments > 1 ? 3 : 4;
  };

  return sortBy([...live, ...moved], group).slice(0, COMMENTED_POSTS_PER_RUN);
};

/** What to remember about the posts just read, for the next postsToRead. */
export const countsToSave = (reads: PostRead[]): Record<string, string> =>
  Object.fromEntries(
    reads.flatMap(({ post, result }) =>
      post.counted.map(({ releaseId, comments }) => [
        releaseId,
        result === 'failed'
          ? RETRY_LAST
          : `${result === 'gone' ? GONE : ''}${comments}`,
      ])
    )
  );

/**
 * A whole batch that failed means the platform is limiting us or is down. Meta
 * asks to stop calling then: every further call prolongs the limit.
 */
export const shouldStop = (reads: PostRead[]): boolean =>
  reads.every(({ result }) => result === 'failed');
