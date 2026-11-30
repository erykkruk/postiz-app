import { describe, expect, it } from 'vitest';
import {
  buildDigest,
  escapeHtml,
  InboxActivity,
  normalizeEmails,
  NOTIFY_MAX_AGE_HOURS,
  selectNotifiable,
} from './inbox.notification';

const NOW = new Date('2026-11-30T08:00:00Z');
const HOUR = 3600 * 1000;
const INBOX_URL = 'https://postiz.example.com/comments';

const item = (over: Partial<InboxActivity> = {}): InboxActivity => ({
  kind: 'comment',
  channel: 'Buzzin: TV show',
  provider: 'instagram',
  authorName: 'ana',
  content: 'Which one is fake?',
  happenedAt: new Date(NOW.getTime() - HOUR),
  ...over,
});

describe('normalizeEmails', () => {
  it('trims, lowercases, removes duplicates and non-addresses', () => {
    // Act
    const out = normalizeEmails([' Team@Example.com', 'team@example.com', 'nope', '']);

    // Assert
    expect(out).toEqual(['team@example.com']);
  });
});

describe('selectNotifiable', () => {
  it('drops our own comments and conversations where we wrote last', () => {
    // Arrange
    const items = [
      item({ isOwn: true }),
      item({ kind: 'conversation', lastFromUs: true }),
      item({ authorName: 'kept' }),
    ];

    // Act
    const out = selectNotifiable(items, NOW);

    // Assert
    expect(out.map((i) => i.authorName)).toEqual(['kept']);
  });

  it('drops items older than the notification window and sorts newest first', () => {
    // Arrange
    const items = [
      item({ authorName: 'old', happenedAt: new Date(NOW.getTime() - (NOTIFY_MAX_AGE_HOURS + 1) * HOUR) }),
      item({ authorName: 'earlier', happenedAt: new Date(NOW.getTime() - 3 * HOUR) }),
      item({ authorName: 'latest', happenedAt: new Date(NOW.getTime() - HOUR) }),
    ];

    // Act
    const out = selectNotifiable(items, NOW);

    // Assert
    expect(out.map((i) => i.authorName)).toEqual(['latest', 'earlier']);
  });
});

describe('buildDigest', () => {
  it('counts comments and messages in the subject', () => {
    // Act
    const { subject } = buildDigest(
      [item(), item(), item({ kind: 'conversation' })],
      INBOX_URL
    );

    // Assert
    expect(subject).toBe('New in the inbox: 2 comments, 1 message');
  });

  it('escapes what strangers wrote', () => {
    // Act
    const { html } = buildDigest(
      [item({ authorName: '<b>x</b>', content: '<script>alert(1)</script>' })],
      INBOX_URL
    );

    // Assert
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).toContain(INBOX_URL);
  });
});

describe('escapeHtml', () => {
  it('escapes quotes and ampersands', () => {
    expect(escapeHtml(`a & "b" 'c'`)).toBe('a &amp; &quot;b&quot; &#39;c&#39;');
  });
});
