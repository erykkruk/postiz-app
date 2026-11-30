/**
 * What a comment in the inbox sits under, taken from our own Post row rather
 * than from the platform: our uploads stay reachable, while the Meta CDN links
 * a platform hands out expire after a few days.
 */
export type InboxPostPreview = {
  text: string;
  url?: string;
  media?: {
    type: 'image' | 'video';
    url: string;
    thumbnail?: string;
  };
};

export type PublishedPostRow = {
  integrationId: string;
  releaseId: string | null;
  releaseURL: string | null;
  content: string;
  image: string | null;
};

// Platform ids in post links are long numbers (Facebook /reel/<videoId>/).
const NUMERIC_ID_IN_URL = /\d{6,}/g;
const VIDEO_EXTENSION = /\.(mp4|mov|webm|m4v)(\?|$)/i;

/**
 * The releaseId our Post row may carry for one commented publication.
 * Instagram uses the media id as is. Facebook lists posts as
 * "<pageId>_<postId>", while a reel we published is stored under its video
 * id, which only appears in the post link.
 */
export const releaseIdCandidates = (
  postId?: string | null,
  postUrl?: string | null
): string[] => {
  const ids = new Set<string>();
  if (postId) {
    ids.add(postId);
    const suffix = postId.split('_').pop();
    if (suffix) ids.add(suffix);
  }
  for (const match of (postUrl || '').match(NUMERIC_ID_IN_URL) || []) {
    ids.add(match);
  }
  return [...ids];
};

const firstMedia = (image: string | null): InboxPostPreview['media'] => {
  if (!image) return undefined;
  try {
    const list = JSON.parse(image);
    const item = Array.isArray(list) ? list.find((m) => m?.path) : undefined;
    if (!item) return undefined;
    return {
      type: VIDEO_EXTENSION.test(item.path) ? 'video' : 'image',
      url: item.path,
      thumbnail: item.thumbnail || undefined,
    };
  } catch {
    // A malformed media column must not hide the comment itself.
    return undefined;
  }
};

/** Builds a lookup "<integrationId>:<releaseId>" -> preview. */
export const indexPostPreviews = (rows: PublishedPostRow[]) => {
  const byKey = new Map<string, InboxPostPreview>();
  for (const row of rows) {
    if (!row.releaseId) continue;
    byKey.set(`${row.integrationId}:${row.releaseId}`, {
      text: row.content || '',
      url: row.releaseURL || undefined,
      media: firstMedia(row.image),
    });
  }
  return byKey;
};

export const findPostPreview = (
  index: Map<string, InboxPostPreview>,
  integrationId: string,
  postId?: string | null,
  postUrl?: string | null
): InboxPostPreview | undefined => {
  for (const id of releaseIdCandidates(postId, postUrl)) {
    const preview = index.get(`${integrationId}:${id}`);
    if (preview) return preview;
  }
  return undefined;
};
