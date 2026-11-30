import { describe, expect, it } from 'vitest';
import {
  findPostPreview,
  indexPostPreviews,
  releaseIdCandidates,
} from './inbox.post-preview';

const FB_CHANNEL = 'fb-channel';
const IG_CHANNEL = 'ig-channel';
const PAGE_POST_ID = '1226248400564827_122138570643393666';
const REEL_VIDEO_ID = '1177290231541662';
const REEL_URL = `https://www.facebook.com/reel/${REEL_VIDEO_ID}/`;
const IG_MEDIA_ID = '18047000000000001';
const VIDEO_PATH = 'https://postiz.example.com/uploads/2026/11/24/clip.mp4';
const IMAGE_PATH = 'https://postiz.example.com/uploads/2026/11/24/card.png';

const row = (over: Partial<Parameters<typeof indexPostPreviews>[0][0]>) => ({
  integrationId: FB_CHANNEL,
  releaseId: REEL_VIDEO_ID,
  releaseURL: REEL_URL,
  content: 'Which one is made up?',
  image: JSON.stringify([{ path: VIDEO_PATH, thumbnail: null }]),
  ...over,
});

describe('releaseIdCandidates', () => {
  it('returns the full id, the post part of a page post id and ids from the link', () => {
    // Act
    const ids = releaseIdCandidates(PAGE_POST_ID, REEL_URL);

    // Assert
    expect(ids).toEqual([
      PAGE_POST_ID,
      '122138570643393666',
      REEL_VIDEO_ID,
    ]);
  });

  it('returns nothing when the comment has no post reference', () => {
    expect(releaseIdCandidates(undefined, null)).toEqual([]);
  });
});

describe('findPostPreview', () => {
  it('matches a Facebook reel through the video id in its link', () => {
    // Arrange
    const index = indexPostPreviews([row({})]);

    // Act
    const preview = findPostPreview(index, FB_CHANNEL, PAGE_POST_ID, REEL_URL);

    // Assert
    expect(preview).toEqual({
      text: 'Which one is made up?',
      url: REEL_URL,
      media: { type: 'video', url: VIDEO_PATH, thumbnail: undefined },
    });
  });

  it('matches an Instagram media id directly and detects an image', () => {
    // Arrange
    const index = indexPostPreviews([
      row({
        integrationId: IG_CHANNEL,
        releaseId: IG_MEDIA_ID,
        image: JSON.stringify([{ path: IMAGE_PATH }]),
      }),
    ]);

    // Act
    const preview = findPostPreview(index, IG_CHANNEL, IG_MEDIA_ID, null);

    // Assert
    expect(preview?.media).toEqual({
      type: 'image',
      url: IMAGE_PATH,
      thumbnail: undefined,
    });
  });

  it('does not borrow a post from another channel with the same id', () => {
    // Arrange
    const index = indexPostPreviews([row({})]);

    // Act
    const preview = findPostPreview(index, IG_CHANNEL, REEL_VIDEO_ID, null);

    // Assert
    expect(preview).toBeUndefined();
  });

  it('keeps the text when the media column is malformed', () => {
    // Arrange
    const index = indexPostPreviews([row({ image: '{not json' })]);

    // Act
    const preview = findPostPreview(index, FB_CHANNEL, REEL_VIDEO_ID, null);

    // Assert
    expect(preview?.text).toBe('Which one is made up?');
    expect(preview?.media).toBeUndefined();
  });

  it('skips rows that were never released', () => {
    // Arrange
    const index = indexPostPreviews([row({ releaseId: null })]);

    // Assert
    expect(index.size).toBe(0);
  });
});
