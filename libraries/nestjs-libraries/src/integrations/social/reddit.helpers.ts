import type {
  PostStatMetrics,
  SocialComment,
  SocialConversation,
  SocialMessage,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';

// Pure helpers of the Reddit provider: parsing what the Reddit API returns
// into the shared shapes. Kept free of network and Nest code so they can be
// unit tested without a Reddit account.

export const REDDIT_ORIGIN = 'https://www.reddit.com';

export const DELETED_AUTHOR = '[deleted]';
const DELETED_BODIES = ['[deleted]', '[removed]'];

const POST_PREFIX = 't3_';
const COMMENT_PREFIX = 't1_';
const ACCOUNT_PREFIX = 't2_';
const MESSAGE_PREFIX = 't4_';

const ID36 = /^[a-z0-9]+$/i;

export const toPostFullname = (id: string) =>
  id.startsWith(POST_PREFIX) ? id : `${POST_PREFIX}${id}`;

export const toCommentFullname = (id: string) =>
  /^t[134]_/.test(id) ? id : `${COMMENT_PREFIX}${id}`;

export const stripPrefix = (fullname?: string) =>
  (fullname || '').replace(/^t\d_/, '');

const toIso = (createdUtc?: number) =>
  new Date((createdUtc || 0) * 1000).toISOString();

const absolute = (permalink?: string) =>
  permalink ? `${REDDIT_ORIGIN}${permalink}` : undefined;

const isGone = (data: any) =>
  data?.author === DELETED_AUTHOR && DELETED_BODIES.includes(data?.body);

/**
 * Flattens the comment tree of one of our posts (the second listing returned
 * by GET /comments/{id}). Replies are linked through parentId, which the inbox
 * uses to rebuild the thread. "more" stubs are skipped: expanding them costs
 * a request per stub and the hourly sync picks the newest comments anyway.
 */
export const flattenCommentTree = (
  listing: any,
  ownAccountId: string,
  post: { id: string; title?: string; permalink?: string }
): SocialComment[] => {
  const out: SocialComment[] = [];

  const walk = (children: any[]) => {
    for (const child of children || []) {
      if (child?.kind !== 't1' || !child.data) {
        continue;
      }

      const data = child.data;
      if (!isGone(data)) {
        out.push({
          id: data.name || toCommentFullname(data.id),
          message: data.body || '',
          createdAt: toIso(data.created_utc),
          authorId: stripPrefix(data.author_fullname) || undefined,
          authorName: data.author,
          permalink: absolute(data.permalink),
          // Top-level comments answer the post (t3_), which is not a row in
          // the inbox, so only comment parents are kept.
          parentId: String(data.parent_id || '').startsWith(COMMENT_PREFIX)
            ? data.parent_id
            : undefined,
          isOwnComment:
            !!data.author_fullname &&
            data.author_fullname === `${ACCOUNT_PREFIX}${ownAccountId}`,
          postId: stripPrefix(post.id),
          postText: post.title || '',
          postUrl: absolute(post.permalink),
        });
      }

      // A removed comment can still have live replies under it.
      if (data.replies && typeof data.replies === 'object') {
        walk(data.replies?.data?.children);
      }
    }
  };

  walk(listing?.data?.children);
  return out;
};

/**
 * Replies to our comments and posts that land in the Reddit inbox
 * (GET /message/inbox, kind t1). They also cover threads of other people where
 * we left a comment by hand, which the comment tree of our own posts misses.
 */
export const inboxCommentReplies = (
  listing: any,
  ownAccountId: string
): SocialComment[] =>
  (listing?.data?.children || [])
    .filter((c: any) => c?.kind === 't1' && c.data && !isGone(c.data))
    .map((c: any): SocialComment => {
      const data = c.data;
      return {
        id: data.name || toCommentFullname(data.id),
        message: data.body || '',
        createdAt: toIso(data.created_utc),
        authorId: stripPrefix(data.author_fullname) || undefined,
        authorName: data.author,
        permalink: absolute(data.context),
        parentId: String(data.parent_id || '').startsWith(COMMENT_PREFIX)
          ? data.parent_id
          : undefined,
        isOwnComment:
          !!data.author_fullname &&
          data.author_fullname === `${ACCOUNT_PREFIX}${ownAccountId}`,
        postId: stripPrefix(data.link_id) || undefined,
        postText: data.link_title || '',
        postUrl: absolute(
          String(data.context || '').replace(/[^/]+\/[^/]*\?context=\d+$/, '')
        ),
      };
    });

/** Keeps the first occurrence of every id, newest lists first wins. */
export const uniqueById = <T extends { id: string }>(items: T[]): T[] => {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.id)) {
      return false;
    }
    seen.add(item.id);
    return true;
  });
};

export type RedditConversation = SocialConversation & {
  subject?: string;
  // Fullname of the newest message the other person sent: replying to it keeps
  // the answer inside the same Reddit thread. Missing when only we wrote.
  replyToId?: string;
};

/**
 * Groups private messages (kind t4) from the inbox and the sent folder into
 * conversations. Reddit threads messages through first_message_name, the
 * fullname of the message that opened the thread.
 */
export const groupMessages = (
  inbox: any,
  sent: any,
  ownName: string
): RedditConversation[] => {
  const me = ownName.toLowerCase();
  const all = [
    ...(inbox?.data?.children || []),
    ...(sent?.data?.children || []),
  ]
    .filter((c: any) => c?.kind === 't4' && c.data)
    .map((c: any) => c.data)
    // Messages addressed to a subreddit (modmail) are not a person to answer.
    .filter((m: any) => !String(m.dest || '').startsWith('#'));

  // A message can also carry its replies inline.
  const expanded: any[] = [];
  for (const message of all) {
    expanded.push(message);
    for (const reply of message?.replies?.data?.children || []) {
      if (reply?.kind === 't4' && reply.data) {
        expanded.push(reply.data);
      }
    }
  }

  const threads = new Map<string, any[]>();
  for (const message of uniqueById(
    expanded.map((m) => ({ ...m, id: m.name || `${MESSAGE_PREFIX}${m.id}` }))
  )) {
    const root = message.first_message_name || message.id;
    threads.set(root, [...(threads.get(root) || []), message]);
  }

  return [...threads.entries()]
    .map(([root, messages]): RedditConversation => {
      const sorted = [...messages].sort(
        (a, b) => (a.created_utc || 0) - (b.created_utc || 0)
      );
      const other = sorted
        .map((m) =>
          String(m.author || '').toLowerCase() === me ? m.dest : m.author
        )
        .find((name) => !!name && String(name).toLowerCase() !== me);
      const lastFromThem = [...sorted]
        .reverse()
        .find((m) => String(m.author || '').toLowerCase() !== me);
      const opening = sorted.find((m) => m.id === root) || sorted[0];

      return {
        id: root,
        participantId: other,
        participantName: other,
        updatedAt: toIso(sorted[sorted.length - 1]?.created_utc),
        unread: sorted.some(
          (m) => m.new && String(m.author || '').toLowerCase() !== me
        ),
        // Reddit has no reply window like Meta's 24 hours.
        canReplyFreely: true,
        subject: opening?.subject,
        replyToId: lastFromThem?.id,
        messages: sorted.map(
          (m): SocialMessage => ({
            id: m.id,
            text: m.body || '',
            createdAt: toIso(m.created_utc),
            fromId: m.author,
            fromName: m.author,
            isFromUs: String(m.author || '').toLowerCase() === me,
          })
        ),
      };
    })
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
};

/**
 * Numbers of one publication from GET /api/info. A post sent to several
 * subreddits is stored as "id1,id2", so the counters are summed over them.
 * view_count is only used when Reddit actually fills it: for third-party
 * apps it is null, and a missing number must stay missing.
 */
export const postStatsFromInfo = (info: any): PostStatMetrics => {
  const posts = (info?.data?.children || [])
    .filter((c: any) => c?.kind === 't3' && c.data)
    .map((c: any) => c.data);

  if (!posts.length) {
    return {};
  }

  const sum = (field: string) =>
    posts.reduce((total: number, p: any) => total + Number(p[field] || 0), 0);

  const metrics: PostStatMetrics = {
    likes: sum('ups'),
    comments: sum('num_comments'),
    permalink: absolute(posts[0].permalink),
    extra: {
      score: sum('score'),
      upvoteRatioPercent: Math.round(
        (posts.reduce(
          (total: number, p: any) => total + Number(p.upvote_ratio || 0),
          0
        ) /
          posts.length) *
          100
      ),
      crossposts: sum('num_crossposts'),
    },
  };

  if (posts.every((p: any) => typeof p.view_count === 'number')) {
    metrics.views = sum('view_count');
  }

  return metrics;
};

export type RedditTarget = {
  fullname: string; // t3_ for a post, t1_ for a comment
  kind: 'post' | 'comment';
  postId: string; // id36 of the post the target belongs to
};

/**
 * Reads a pasted Reddit link into the thing a reply would attach to.
 * Accepts post and comment permalinks on any reddit.com subdomain and
 * redd.it short links. Share links (/s/...) only resolve through a browser
 * redirect, so they are refused with a hint instead of being fetched.
 */
export const parseRedditUrl = (
  input: string
): RedditTarget | { error: string } => {
  let url: URL;
  try {
    url = new URL(String(input || '').trim());
  } catch {
    return { error: 'This is not a valid link.' };
  }

  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split('/').filter(Boolean);

  if (host === 'redd.it') {
    return parts[0] && ID36.test(parts[0])
      ? { fullname: toPostFullname(parts[0]), kind: 'post', postId: parts[0] }
      : { error: 'This redd.it link has no post id.' };
  }

  if (host !== 'reddit.com' && !host.endsWith('.reddit.com')) {
    return { error: 'Only reddit.com links are supported.' };
  }

  if (parts[0] === 'r' && parts[2] === 's') {
    return {
      error:
        'Share links (/s/...) cannot be read. Open the link in the browser and paste the full address.',
    };
  }

  const comments = parts.indexOf('comments');
  const postId = comments > -1 ? parts[comments + 1] : undefined;
  if (!postId || !ID36.test(postId)) {
    return { error: 'This link does not point to a Reddit post or comment.' };
  }

  // New style: /comments/{post}/comment/{comment}/
  // Old style: /comments/{post}/{slug}/{comment}/
  const after = parts.slice(comments + 2);
  const commentId =
    after[0] === 'comment' ? after[1] : after.length >= 2 ? after[1] : undefined;

  if (commentId && ID36.test(commentId)) {
    return {
      fullname: toCommentFullname(commentId),
      kind: 'comment',
      postId,
    };
  }

  return { fullname: toPostFullname(postId), kind: 'post', postId };
};

/**
 * Reddit answers refused writes with HTTP 200 and an errors array, e.g.
 * [["RATELIMIT", "you are doing that too much. try again in 5 minutes.", "ratelimit"]].
 * Returns a readable sentence, or undefined when there is no error.
 */
export const redditWriteError = (response: any): string | undefined => {
  const errors: any[] = response?.json?.errors || [];
  if (!errors.length) {
    return undefined;
  }

  return errors
    .map((e: any[]) => {
      const code = e?.[0] || '';
      const text = e?.[1] || code;
      return code === 'RATELIMIT' ? `Reddit rate limit: ${text}` : text;
    })
    .join(', ');
};

/**
 * How long to wait before the next call, from Reddit's rate limit headers.
 * Reddit reports the requests left in the window and the seconds until it
 * resets; when the budget is nearly gone we sleep until the reset instead of
 * running into 429s.
 */
export const rateLimitWaitMs = (
  remaining: string | null,
  resetSeconds: string | null,
  maxWaitMs: number
): number => {
  const left = Number(remaining);
  const reset = Number(resetSeconds);
  if (remaining === null || Number.isNaN(left) || left > 2) {
    return 0;
  }
  if (Number.isNaN(reset) || reset <= 0) {
    return 1000;
  }
  return Math.min(Math.ceil(reset) * 1000, maxWaitMs);
};
