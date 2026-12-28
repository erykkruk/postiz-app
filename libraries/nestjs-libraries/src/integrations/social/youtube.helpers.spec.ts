import { describe, expect, it } from 'vitest';
import { flattenYoutubeThreads } from './youtube.helpers';

const CHANNEL = 'UCown';
const VIDEO = 'vid1';

const comment = (id: string, author: string, publishedAt: string) => ({
  id,
  snippet: {
    textOriginal: `text ${id}`,
    authorDisplayName: `@${author}`,
    authorChannelId: { value: author },
    publishedAt,
  },
});

const thread = {
  id: 'top',
  snippet: {
    videoId: VIDEO,
    topLevelComment: comment('top', 'UCplayer', '2026-12-01T10:00:00Z'),
  },
  replies: { comments: [comment('top.r1', CHANNEL, '2026-12-01T11:00:00Z')] },
};

describe('flattenYoutubeThreads', () => {
  it('links replies to the top-level comment and to the video', () => {
    const items = flattenYoutubeThreads(
      [thread],
      CHANNEL,
      new Map([[VIDEO, 'Which one?']])
    );

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: 'top',
      parentId: undefined,
      isOwnComment: false,
      postId: VIDEO,
      postText: 'Which one?',
      postUrl: 'https://www.youtube.com/watch?v=vid1',
      permalink: 'https://www.youtube.com/watch?v=vid1&lc=top',
    });
    expect(items[1]).toMatchObject({
      id: 'top.r1',
      parentId: 'top',
      isOwnComment: true,
    });
  });

  it('skips a thread that is not under a video', () => {
    const channelThread = {
      ...thread,
      snippet: { ...thread.snippet, videoId: undefined },
    };
    expect(flattenYoutubeThreads([channelThread], CHANNEL, new Map())).toEqual(
      []
    );
  });

  it('keeps only comments newer than `since`', () => {
    const since = Date.parse('2026-12-01T10:30:00Z') / 1000;
    const items = flattenYoutubeThreads([thread], CHANNEL, new Map(), since);
    expect(items.map((i) => i.id)).toEqual(['top.r1']);
  });
});
