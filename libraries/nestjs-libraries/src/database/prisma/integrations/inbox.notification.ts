/**
 * Email digest of new inbox activity, sent to the addresses an organization
 * lists under Settings > Inbox notifications.
 */
export type InboxActivity = {
  kind: 'comment' | 'conversation';
  channel: string;
  provider: string;
  authorName?: string;
  content: string;
  happenedAt: Date;
  isOwn?: boolean;
  // Conversations only: whether the last message is ours.
  lastFromUs?: boolean;
};

// Older items arrive when a channel is connected for the first time or after
// an outage; announcing comments from last month helps nobody.
export const NOTIFY_MAX_AGE_HOURS = 48;
export const NOTIFY_MAX_ITEMS = 30;
export const NOTIFY_MAX_EMAILS = 20;
const PREVIEW_LENGTH = 280;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Trims, lowercases, drops duplicates and anything that is not an address. */
export const normalizeEmails = (emails: string[]): string[] => [
  ...new Set(
    emails
      .map((e) => String(e || '').trim().toLowerCase())
      .filter((e) => EMAIL_PATTERN.test(e))
  ),
];

/** What is worth an email: written by someone else and recent. */
export const selectNotifiable = (
  items: InboxActivity[],
  now: Date = new Date()
): InboxActivity[] => {
  const oldest = now.getTime() - NOTIFY_MAX_AGE_HOURS * 3600 * 1000;
  return items
    .filter((i) => !i.isOwn && !i.lastFromUs)
    .filter((i) => i.happenedAt.getTime() >= oldest)
    .sort((a, b) => b.happenedAt.getTime() - a.happenedAt.getTime());
};

// Comments and messages are written by strangers: never put them into the
// email as HTML.
export const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const shorten = (text: string) =>
  text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH)}...` : text;

export const buildDigest = (items: InboxActivity[], inboxUrl: string) => {
  const comments = items.filter((i) => i.kind === 'comment').length;
  const messages = items.length - comments;
  const parts = [
    comments ? `${comments} comment${comments === 1 ? '' : 's'}` : '',
    messages ? `${messages} message${messages === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  const subject = `New in the inbox: ${parts.join(', ')}`;

  const shown = items.slice(0, NOTIFY_MAX_ITEMS);
  const rows = shown
    .map(
      (i) => `<tr><td style="padding:10px 0;border-bottom:1px solid #e5e5e5">
<div style="font-size:12px;color:#777">${escapeHtml(i.channel)} (${escapeHtml(
        i.provider
      )}) &middot; ${i.kind === 'comment' ? 'comment' : 'private message'} &middot; ${escapeHtml(
        i.happenedAt.toISOString().slice(0, 16).replace('T', ' ')
      )} UTC</div>
<div style="font-weight:bold;margin:2px 0">${escapeHtml(
        i.authorName || 'unknown'
      )}</div>
<div style="white-space:pre-wrap">${escapeHtml(shorten(i.content || ''))}</div>
</td></tr>`
    )
    .join('');
  const more =
    items.length > shown.length
      ? `<p>And ${items.length - shown.length} more.</p>`
      : '';

  const html = `<p>${escapeHtml(parts.join(' and '))} arrived since the last check.</p>
<table style="width:100%;border-collapse:collapse">${rows}</table>${more}
<p><a href="${escapeHtml(inboxUrl)}">Open the inbox to reply</a></p>`;

  return { subject, html };
};
