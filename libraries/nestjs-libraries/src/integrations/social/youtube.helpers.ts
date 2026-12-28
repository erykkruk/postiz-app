import dayjs from 'dayjs';
import type { youtube_v3 } from 'googleapis';
import type { SocialComment } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';

/**
 * Comment threads of a whole channel in the shape of the inbox: the top-level
 * comment and its replies side by side, linked through parentId, each with the
 * video it sits under.
 */
export const flattenYoutubeThreads = (
  threads: youtube_v3.Schema$CommentThread[],
  channelId: string,
  titles: Map<string, string>,
  since?: number
): SocialComment[] => {
  const comments: SocialComment[] = [];

  for (const thread of threads) {
    const topLevel = thread.snippet?.topLevelComment;
    // A thread without a video belongs to the channel page or a community post.
    const videoId = thread.snippet?.videoId;
    if (!topLevel?.id || !videoId) {
      continue;
    }
    const postUrl = `https://www.youtube.com/watch?v=${videoId}`;

    for (const comment of [topLevel, ...(thread.replies?.comments || [])]) {
      if (!comment.id) {
        continue;
      }
      const authorId = comment.snippet?.authorChannelId?.value || undefined;
      comments.push({
        id: comment.id,
        message:
          comment.snippet?.textOriginal || comment.snippet?.textDisplay || '',
        createdAt: dayjs(comment.snippet?.publishedAt).toISOString(),
        authorId,
        authorName: comment.snippet?.authorDisplayName || undefined,
        // Opens the video with this comment highlighted.
        permalink: `${postUrl}&lc=${comment.id}`,
        parentId: comment.id === topLevel.id ? undefined : topLevel.id,
        isOwnComment: authorId === channelId,
        postId: videoId,
        postText: titles.get(videoId) || '',
        postUrl,
      });
    }
  }

  return comments.filter(
    (comment) => !since || dayjs(comment.createdAt).unix() > since
  );
};
