'use client';

import { FC, useCallback, useEffect, useMemo, useState } from 'react';
import { groupBy, orderBy } from 'lodash';
import Image from 'next/image';
import ImageWithFallback from '@gitroom/react/helpers/image.with.fallback';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { OpenClose } from '@gitroom/frontend/components/launches/launches.component';

type Channel = {
  id: string;
  name: string;
  picture?: string;
  provider: string;
  customer?: { id: string; name: string } | null;
  supportsComments: boolean;
  supportsChats: boolean;
  supportsHide?: boolean;
  supportsDelete?: boolean;
  supportsThreadReply?: boolean;
};

type Comment = {
  id: string;
  message: string;
  createdAt: string;
  authorName?: string;
  permalink?: string;
  parentId?: string;
  postText?: string;
  postUrl?: string;
  postPreview?: PostPreview;
};

// The post a comment sits under, from our own published post (see
// inbox.post-preview.ts on the backend).
type PostPreview = {
  text: string;
  url?: string;
  media?: { type: 'image' | 'video'; url: string; thumbnail?: string };
};

const PostPreviewCard: FC<{
  preview?: PostPreview;
  fallbackText?: string;
  fallbackUrl?: string;
}> = ({ preview, fallbackText, fallbackUrl }) => {
  const [expanded, setExpanded] = useState(false);
  const text = preview?.text || fallbackText || '';
  const url = preview?.url || fallbackUrl;
  if (!text && !preview?.media && !url) return null;

  return (
    <div className="flex gap-[12px] bg-customColor2 rounded-[8px] p-[10px]">
      {preview?.media?.type === 'video' && (
        <video
          src={preview.media.url}
          poster={preview.media.thumbnail}
          controls
          muted
          playsInline
          preload="metadata"
          className="w-[140px] max-h-[250px] rounded-[6px] bg-black shrink-0 object-contain"
        />
      )}
      {preview?.media?.type === 'image' && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={preview.media.url}
          alt=""
          className="w-[140px] max-h-[250px] rounded-[6px] shrink-0 object-cover"
        />
      )}
      <div className="flex flex-col gap-[6px] min-w-0 flex-1">
        <div className="text-[11px] text-[#8B8B8B] uppercase tracking-wide">
          Under post
        </div>
        <div
          className={`text-[13px] whitespace-pre-wrap break-words ${
            expanded ? '' : 'line-clamp-6'
          }`}
        >
          {text || <i>no text</i>}
        </div>
        <div className="flex gap-[14px] text-[12px]">
          {text.length > 280 && (
            <button
              className="text-[#8B8B8B] hover:text-white"
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? 'Show less' : 'Show more'}
            </button>
          )}
          {url && (
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className="text-customColor21 underline"
            >
              open post
            </a>
          )}
        </div>
      </div>
    </div>
  );
};

type Message = {
  id: string;
  text: string;
  createdAt: string;
  fromName?: string;
  isFromUs: boolean;
};

type Conversation = {
  id: string;
  participantId?: string;
  participantName?: string;
  updatedAt: string;
  canReplyFreely?: boolean;
  messages: Message[];
  subject?: string;
  replyToId?: string;
};

type ThreadPreview = {
  target: string;
  kind: 'post' | 'comment';
  subreddit?: string;
  title: string;
  author?: string;
  text: string;
  permalink?: string;
  createdAt: string;
  canReply: boolean;
  reason?: string;
};

// One row of the middle list, whether it is a comment or a conversation, so the
// list and the detail panel share a single shape.
type Item = {
  id: string;
  channel: Channel;
  who: string;
  preview: string;
  at: string;
  comment?: Comment;
  conversation?: Conversation;
  // Set when this row answers another comment - the list says so, because a
  // reply read on its own is easy to mistake for a new remark under the post.
  replyTo?: string;
};

const when = (iso: string) => {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d.getTime())
    ? ''
    : d.toLocaleString('pl-PL', {
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
};

const explain = (error: any): string => {
  if (error && typeof error === 'object') {
    error = error.message || JSON.stringify(error);
  }
  const e = String(error || '');
  if (e === 'RELOGIN')
    return 'This channel needs to be reconnected in Settings.';
  if (e.startsWith('TIMEOUT'))
    return 'The platform is responding too slowly. Try refreshing.';
  if (e.includes('pages_messaging') || e.includes('(#200)'))
    return 'Missing messaging permission. Reconnect this channel.';
  if (e.includes('(#3)') || e.includes('capability'))
    return 'The Meta app is not approved for messaging on this channel yet.';
  return e;
};

// The backend answers refused writes with a 400 and a readable message.
const errorOf = async (res: Response) => {
  try {
    const body = await res.json();
    return explain(body?.message || String(res.status));
  } catch {
    return String(res.status);
  }
};

// Assisted reply in someone else's Reddit thread. Strictly by hand: the person
// pastes a link, reads what it points at, writes the reply and confirms the
// exact text before it is sent. Nothing here is scheduled or repeated.
const ThreadReply: FC<{ channels: Channel[] }> = ({ channels }) => {
  const fetch = useFetch();
  const toaster = useToaster();
  const [channelId, setChannelId] = useState(channels[0]?.id || '');
  const [url, setUrl] = useState('');
  const [preview, setPreview] = useState<ThreadPreview | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState('');

  const channel = channels.find((c) => c.id === channelId) || channels[0];

  const load = useCallback(async () => {
    if (!channel || !url.trim()) return;
    setBusy(true);
    setError('');
    setSent('');
    setPreview(null);
    try {
      const res = await fetch(`/inbox/threads/${channel.id}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url.trim() }),
      });
      if (!res.ok) throw new Error(await errorOf(res));
      setPreview(await res.json());
    } catch (e: any) {
      setError(e?.message || 'Could not read this link');
    } finally {
      setBusy(false);
    }
  }, [fetch, channel, url]);

  const send = useCallback(async () => {
    if (!channel || !preview || !text.trim()) return;
    if (
      !confirm(
        `Send this reply as ${channel.name} to ${
          preview.subreddit || 'Reddit'
        }?\n\n${text.trim()}`
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/inbox/threads/${channel.id}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: url.trim(),
          message: text.trim(),
          confirmed: true,
        }),
      });
      if (!res.ok) throw new Error(await errorOf(res));
      const reply = await res.json();
      toaster.show('Reply sent', 'success');
      setSent(reply?.permalink || preview.permalink || '');
      setText('');
      setPreview(null);
      setUrl('');
    } catch (e: any) {
      setError(e?.message || 'Reply failed');
    } finally {
      setBusy(false);
    }
  }, [fetch, toaster, channel, preview, text, url]);

  return (
    <div className="flex flex-col gap-[14px]">
      <div className="pb-[12px] border-b border-[#2a3040]">
        <div className="text-[14px] font-bold">Reply to a thread</div>
        <div className="text-[12px] text-[#8B8B8B]">
          Paste a link to a Reddit post or comment, read it, write your reply
          and send it yourself. Nothing is sent automatically.
        </div>
      </div>

      {channels.length > 1 && (
        <select
          className="bg-customColor2 rounded-[8px] p-[9px] text-[14px]"
          value={channel?.id}
          onChange={(e) => {
            setChannelId(e.target.value);
            setPreview(null);
          }}
        >
          {channels.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      )}

      <div className="flex gap-[8px]">
        <input
          className="flex-1 bg-customColor2 rounded-[8px] p-[9px] text-[14px]"
          placeholder="https://www.reddit.com/r/.../comments/..."
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            setPreview(null);
          }}
          onKeyDown={(e) => e.key === 'Enter' && load()}
        />
        <button
          className="bg-customColor2 rounded-[8px] px-[14px] text-[13px] disabled:opacity-40"
          disabled={busy || !url.trim()}
          onClick={load}
        >
          {busy && !preview ? 'Loading...' : 'Load'}
        </button>
      </div>

      {!!error && (
        <div className="text-[13px] text-[#B45309] bg-customColor2 rounded-[8px] p-[11px]">
          {error}
        </div>
      )}

      {!!sent && (
        <div className="text-[13px] bg-customColor2 rounded-[8px] p-[11px]">
          Reply sent.{' '}
          <a
            href={sent}
            target="_blank"
            rel="noreferrer"
            className="text-customColor21 underline"
          >
            open on Reddit
          </a>
        </div>
      )}

      {preview && (
        <>
          <div className="bg-customColor2 rounded-[8px] p-[12px] flex flex-col gap-[6px]">
            <div className="text-[11px] text-[#8B8B8B]">
              {preview.subreddit} &middot;{' '}
              {preview.kind === 'comment' ? 'comment' : 'post'} by{' '}
              {preview.author || 'unknown'} &middot; {when(preview.createdAt)}
            </div>
            <div className="text-[14px] font-bold">{preview.title}</div>
            {!!preview.text && (
              <div className="text-[13px] whitespace-pre-wrap break-words max-h-[260px] overflow-y-auto">
                {preview.text}
              </div>
            )}
            {preview.permalink && (
              <a
                href={preview.permalink}
                target="_blank"
                rel="noreferrer"
                className="text-[12px] text-customColor21 underline"
              >
                open on Reddit
              </a>
            )}
          </div>

          {preview.canReply ? (
            <div className="flex flex-col gap-[8px]">
              <textarea
                className="bg-customColor2 rounded-[8px] p-[10px] text-[14px] min-h-[120px]"
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="Your reply..."
              />
              <button
                className="bg-customColor21 rounded-[8px] px-[18px] py-[8px] text-[13px] self-start disabled:opacity-40"
                disabled={busy || !text.trim()}
                onClick={send}
              >
                {busy ? 'Sending...' : 'Send reply'}
              </button>
            </div>
          ) : (
            <div className="text-[13px] text-[#B45309] bg-customColor2 rounded-[8px] p-[11px]">
              {preview.reason || 'Replies are not possible here.'}
            </div>
          )}
        </>
      )}
    </div>
  );
};

// Channel avatar in the same visual language as the channel menu in Launches:
// the profile picture plus the real platform icon in the corner instead of a
// colored dot, so you can tell Facebook from Instagram at a glance.
const Avatar: FC<{ channel: Channel; size?: number }> = ({
  channel,
  size = 32,
}) => {
  const badge = Math.round(size / 1.95);
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <ImageWithFallback
        src={channel.picture || '/no-picture.jpg'}
        fallbackSrc={`/icons/platforms/${channel.provider}.png`}
        alt={channel.provider}
        width={size}
        height={size}
        className="rounded-[8px] object-cover"
      />
      {channel.provider === 'youtube' ? (
        <img
          src="/icons/platforms/youtube.svg"
          className="absolute z-10 -bottom-[3px] -end-[3px]"
          width={badge}
          alt="youtube"
        />
      ) : (
        <Image
          src={`/icons/platforms/${channel.provider}.png`}
          className="rounded-[6px] absolute z-10 -bottom-[3px] -end-[3px] border border-fifth"
          alt={channel.provider}
          width={badge}
          height={badge}
        />
      )}
    </div>
  );
};

type Group = { id: string; name: string; values: Channel[] };

const ChannelRow: FC<{
  channel: Channel;
  on: boolean;
  supported: boolean;
  unread: number;
  error?: string;
  onClick: () => void;
}> = ({ channel, on, supported, unread, error, onClick }) => (
  <div
    title={on ? 'Click to hide' : 'Click to show'}
    onClick={onClick}
    // An enabled channel is fully visible and a disabled one is dimmed - the same
    // visual language as the channel panel in Analytics.
    className={`flex items-center gap-[12px] py-[9px] px-[4px] cursor-pointer transition-opacity ${
      on ? 'opacity-100' : 'opacity-35 hover:opacity-60'
    }`}
  >
    <Avatar channel={channel} size={36} />
    <div className="flex-1 min-w-0">
      <div className={`text-[14px] truncate ${on ? '' : 'text-[#8B8B8B]'}`}>
        {channel.name}
      </div>
      {!supported && (
        <div className="text-[11px] text-[#6f7889]">not available</div>
      )}
    </div>
    {error ? (
      <span className="text-[13px] text-[#B45309]" title={explain(error)}>
        !
      </span>
    ) : unread > 0 ? (
      <span className="text-[11px] bg-customColor21 rounded-full px-[7px] min-w-[20px] text-center">
        {unread}
      </span>
    ) : null}
  </div>
);

// Channels grouped under their customer, like the channel menu in the calendar
// (Launches). The collapsed state is kept in localStorage per group so it
// survives a reload.
const ChannelGroup: FC<{
  group: Group;
  single: boolean;
  counts: Record<string, number>;
  selected: Set<string>;
  tab: 'comments' | 'chats';
  syncError: (id: string) => string | undefined;
  toggle: (id: string) => void;
  toggleGroup: (group: Group) => void;
}> = ({
  group,
  single,
  counts,
  selected,
  tab,
  syncError,
  toggle,
  toggleGroup,
}) => {
  const key = `inbox_group_${group.id || 'none'}_isOpen`;
  const [isOpen, setIsOpen] = useState(true);

  useEffect(() => {
    setIsOpen(!!+(localStorage.getItem(key) || '1'));
  }, [key]);

  const changeOpenClose = useCallback(() => {
    setIsOpen((prev) => {
      localStorage.setItem(key, prev ? '0' : '1');
      return !prev;
    });
  }, [key]);

  const unread = group.values.reduce((sum, c) => sum + (counts[c.id] || 0), 0);
  const allOn = group.values.every((c) => selected.has(c.id));

  return (
    <div className="mb-[6px]">
      {/* Grupa bez nazwy (kanaly bez klienta) nie dostaje naglowka, jesli jest jedyna. */}
      {(!!group.name || !single) && (
        <div className="flex items-center gap-[6px] px-[4px] py-[6px]">
          <div
            className="cursor-pointer flex items-center gap-[6px] min-w-0"
            onClick={changeOpenClose}
          >
            <OpenClose isOpen={isOpen} />
            <span className="text-[12px] uppercase tracking-wide text-[#8B8B8B] truncate">
              {group.name || 'No client'}
            </span>
          </div>
          {unread > 0 && (
            <span className="text-[10px] bg-customColor21 rounded-full px-[6px] min-w-[18px] text-center">
              {unread}
            </span>
          )}
          <button
            className="ms-auto text-[11px] text-customColor21 shrink-0"
            onClick={() => toggleGroup(group)}
          >
            {allOn ? 'none' : 'all'}
          </button>
        </div>
      )}
      <div className={isOpen ? '' : 'hidden'}>
        {group.values.map((c) => (
          <ChannelRow
            key={c.id}
            channel={c}
            on={selected.has(c.id)}
            supported={
              tab === 'comments' ? c.supportsComments : c.supportsChats
            }
            unread={counts[c.id] || 0}
            error={syncError(c.id)}
            onClick={() => toggle(c.id)}
          />
        ))}
      </div>
    </div>
  );
};

export const Inbox: FC<{ mode: 'comments' | 'chats' }> = ({ mode }) => {
  const fetch = useFetch();
  const toaster = useToaster();
  const tab = mode;

  const [channels, setChannels] = useState<Channel[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [rows, setRows] = useState<any[]>([]);
  const [sync, setSync] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [read, setRead] = useState<Set<string>>(new Set());
  const [activeId, setActiveId] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [onlyUnread, setOnlyUnread] = useState(false);
  const [threadMode, setThreadMode] = useState(false);

  const loadChannels = useCallback(async () => {
    const [list, readIds] = await Promise.all([
      (await fetch('/inbox/channels')).json(),
      (await fetch('/inbox/read')).json().catch(() => []),
    ]);
    setChannels(list);
    setSelected(new Set(list.map((c: Channel) => c.id)));
    setRead(new Set(readIds || []));
  }, [fetch]);

  useEffect(() => {
    loadChannels();
  }, [loadChannels]);

  // Everything in a single query against our own database. The cron polls the
  // platforms in the background, so the panel opens immediately no matter how
  // many channels are connected or how slow Meta is today.
  const loadData = useCallback(
    async (sync = false) => {
      setLoading(true);
      try {
        const kind = tab === 'comments' ? 'comment' : 'conversation';
        const res = sync
          ? await (
              await fetch(`/inbox/sync/${kind}`, { method: 'POST' })
            ).json()
          : await (await fetch(`/inbox/db/${kind}`)).json();

        setRows(res.items || []);
        setSync(res.sync || []);
        setRead(
          new Set(
            (res.items || []).filter((i: any) => i.isRead).map((i: any) => i.id)
          )
        );
      } catch {
        setRows([]);
      } finally {
        setLoading(false);
      }
    },
    [fetch, tab]
  );

  useEffect(() => {
    loadData();
  }, [loadData]);

  // One flat list of items from every selected channel, newest first.
  const items: Item[] = useMemo(() => {
    const byId = new Map(channels.map((c) => [c.id, c]));
    // Every fetched comment, ours included, so a reply can name the author it
    // answers even when that comment sits on a channel that is not selected.
    const authorOf = new Map<string, string>(
      rows.map((r: any) => [r.id, r.isOwn ? 'you' : r.authorName || 'unknown'])
    );
    return (
      rows
        // Our own replies are not something to action - they only show up inside
        // the thread once a comment is opened.
        .filter((r) => selected.has(r.integrationId) && !r.isOwn)
        .map((r) => {
          const channel = byId.get(r.integrationId);
          if (!channel) return null;
          const conv = r.conversation;
          return {
            id: r.id,
            channel,
            who: r.authorName || 'unknown',
            preview: r.message || '(no content)',
            at: r.createdAt,
            comment: tab === 'comments' ? r : undefined,
            conversation: conv || undefined,
            replyTo: r.parentId
              ? authorOf.get(r.parentId) || 'a comment'
              : undefined,
          } as Item;
        })
        .filter(Boolean) as Item[]
    );
  }, [rows, channels, selected, tab]);

  const shown = onlyUnread ? items.filter((i) => !read.has(i.id)) : items;
  const unreadCount = items.filter((i) => !read.has(i.id)).length;
  const active = shown.find((i) => i.id === activeId) || null;
  const anyLoading = loading;
  const threadChannels = useMemo(
    () => channels.filter((c) => c.supportsThreadReply),
    [channels]
  );

  const counts = useMemo(() => {
    const out: Record<string, number> = {};
    rows.forEach((r) => {
      if (r.isOwn) return;
      if (!r.isRead && !read.has(r.id)) {
        out[r.integrationId] = (out[r.integrationId] || 0) + 1;
      }
    });
    return out;
  }, [rows, read]);

  // Kanaly pogrupowane po kliencie - ta sama kolejnosc co menu w Launches:
  // grupa bez klienta idzie pierwsza, reszta alfabetycznie.
  const groups: Group[] = useMemo(
    () =>
      orderBy(
        Object.values(groupBy(channels, (c) => c.customer?.id || '')).map(
          (values) => ({
            id: values[0].customer?.id || '',
            name: values[0].customer?.name || '',
            values: orderBy(values, ['provider', 'name'], ['asc', 'asc']),
          })
        ),
        ['name'],
        ['asc']
      ),
    [channels]
  );

  const toggleChannel = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }, []);

  const toggleGroup = useCallback((group: Group) => {
    setSelected((prev) => {
      const next = new Set(prev);
      const allOn = group.values.every((c) => next.has(c.id));
      group.values.forEach((c) => (allOn ? next.delete(c.id) : next.add(c.id)));
      return next;
    });
  }, []);

  // A channel sync error is shown next to that channel, so it is obvious which
  // account needs attention.
  const syncError = useCallback(
    (integrationId: string) =>
      sync.find(
        (x) =>
          x.integrationId === integrationId &&
          x.kind === (tab === 'comments' ? 'comment' : 'conversation')
      )?.lastError,
    [sync, tab]
  );

  const setReadState = useCallback(
    async (ids: string[], value: boolean) => {
      setRead((prev) => {
        const next = new Set(prev);
        ids.forEach((id) => (value ? next.add(id) : next.delete(id)));
        return next;
      });
      try {
        await fetch('/inbox/read', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids, read: value }),
        });
      } catch {
        // stan lokalny juz zmieniony, ponowna proba przy nastepnej akcji
      }
    },
    [fetch]
  );

  // Otwarcie pozycji oznacza ja jako przeczytana - tak dziala kazda skrzynka.
  const open = useCallback(
    (item: Item) => {
      setActiveId(item.id);
      setThreadMode(false);
      setText('');
      if (!read.has(item.id)) setReadState([item.id], true);
    },
    [read, setReadState]
  );

  const act = useCallback(
    async (url: string, body: any, ok: string, channel: Channel) => {
      setBusy(true);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(await errorOf(res));
        toaster.show(ok, 'success');
        setText('');
        loadData(true);
      } catch (e: any) {
        toaster.show(
          e?.message ? `Action failed: ${e.message}` : 'Action failed',
          'warning'
        );
      } finally {
        setBusy(false);
      }
    },
    [fetch, toaster, loadData]
  );

  return (
    <div className="flex gap-[12px] h-[calc(100vh-130px)]">
      {/* Channels */}
      <div className="w-[250px] shrink-0 border-e border-[#2a3040] pe-[12px] overflow-y-auto">
        <div className="flex items-center justify-between mb-[14px] px-[4px]">
          <span className="text-[18px] font-bold">Channels</span>
          <button
            className="text-[11px] text-customColor21"
            onClick={() =>
              setSelected(
                selected.size === channels.length
                  ? new Set()
                  : new Set(channels.map((c) => c.id))
              )
            }
          >
            {selected.size === channels.length ? 'none' : 'all'}
          </button>
        </div>

        {groups.map((group) => (
          <ChannelGroup
            key={group.id || '__none__'}
            group={group}
            single={groups.length === 1}
            counts={counts}
            selected={selected}
            tab={tab}
            syncError={syncError}
            toggle={toggleChannel}
            toggleGroup={toggleGroup}
          />
        ))}
      </div>

      {/* Lista */}
      <div className="w-[340px] shrink-0 border-e border-[#2a3040] pe-[12px] flex flex-col overflow-hidden">
        <div className="flex items-center gap-[8px] pb-[10px] mb-[4px] border-b border-[#2a3040]">
          <button
            onClick={() => setOnlyUnread(!onlyUnread)}
            className={`text-[12px] px-[10px] py-[5px] rounded-[7px] ${
              onlyUnread ? 'bg-customColor21' : 'bg-customColor2'
            }`}
          >
            {onlyUnread ? 'Unread only' : 'All'}
          </button>
          <span className="text-[12px] text-[#8B8B8B]">
            {anyLoading ? 'loading...' : `${unreadCount} unread`}
          </span>
          {tab === 'comments' && threadChannels.length > 0 && (
            <button
              className="ms-auto text-[12px] text-customColor21"
              onClick={() => {
                setActiveId('');
                setThreadMode(true);
              }}
            >
              Reply to a thread
            </button>
          )}
          <button
            className={`${
              tab === 'comments' && threadChannels.length > 0 ? '' : 'ms-auto '
            }text-[12px] text-customColor21`}
            onClick={() => loadData(true)}
            disabled={anyLoading}
          >
            Refresh
          </button>
        </div>

        <div className="flex-1 overflow-y-auto">
          {shown.map((item) => {
            const isRead = read.has(item.id);
            const isActive = item.id === activeId;
            return (
              <div
                key={item.id}
                onClick={() => open(item)}
                // The open thread gets an accent bar and a tint - in a long chat list
                // a background shade alone was too easy to miss.
                className={`flex gap-[10px] py-[11px] pe-[6px] ps-[9px] cursor-pointer border-b border-[#232936] border-s-[3px] transition-colors ${
                  isActive
                    ? 'bg-customColor21/15 border-s-customColor21'
                    : 'border-s-transparent hover:bg-customColor2/30'
                } ${isRead && !isActive ? 'opacity-60' : ''}`}
              >
                <Avatar channel={item.channel} size={26} />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-[6px]">
                    {!isRead && (
                      <span className="w-[6px] h-[6px] rounded-full bg-customColor21 shrink-0" />
                    )}
                    <span
                      className={`text-[12px] truncate ${
                        isRead ? '' : 'font-bold'
                      }`}
                    >
                      {item.who}
                    </span>
                    <span className="text-[10px] text-[#8B8B8B] ms-auto shrink-0">
                      {when(item.at)}
                    </span>
                  </div>
                  {!!item.replyTo && (
                    <div className="text-[10px] text-[#6f7889] truncate">
                      reply to {item.replyTo}
                    </div>
                  )}
                  <div
                    className={`text-[12px] truncate ${
                      isRead ? 'text-[#8B8B8B]' : ''
                    }`}
                  >
                    {item.preview}
                  </div>
                  <div className="text-[10px] text-[#6f7889] truncate">
                    {item.channel.name}
                  </div>
                </div>
              </div>
            );
          })}

          {!anyLoading && !shown.length && (
            <div className="text-center py-[40px] text-[#8B8B8B] text-[13px] px-[16px]">
              {onlyUnread
                ? 'Nothing unread. Switch to "All".'
                : tab === 'comments'
                ? 'No comments. Your own are filtered out.'
                : 'No conversations.'}
            </div>
          )}
        </div>
      </div>

      {/* Szczegoly */}
      <div className="flex-1 min-w-0 ps-[6px] overflow-y-auto">
        {!active && threadMode && tab === 'comments' ? (
          <ThreadReply channels={threadChannels} />
        ) : !active ? (
          <div className="h-full flex items-center justify-center text-[#8B8B8B] text-[14px]">
            Select a {tab === 'comments' ? 'comment' : 'conversation'} from the
            list
          </div>
        ) : (
          <div className="flex flex-col gap-[14px]">
            <div className="flex items-center gap-[10px] pb-[12px] border-b border-[#2a3040]">
              <Avatar channel={active.channel} size={34} />
              <div className="min-w-0">
                <div className="text-[14px] font-bold truncate">
                  {active.who}
                </div>
                <div className="text-[11px] text-[#8B8B8B] truncate">
                  {active.channel.name} &middot; {active.channel.provider}{' '}
                  &middot; {when(active.at)}
                </div>
              </div>
              <button
                className="ms-auto text-[12px] text-[#8B8B8B] hover:text-white shrink-0"
                onClick={() => setReadState([active.id], !read.has(active.id))}
              >
                {read.has(active.id) ? 'Mark as unread' : 'Mark as read'}
              </button>
            </div>

            {active.comment && (
              <>
                {/* Watek: komentarze powiazane z tym samym, w kolejnosci
                    czasu - dzieki temu widac nasza odpowiedz i to, co
                    rozmowca napisal po niej. */}
                {(() => {
                  const thread = rows
                    .filter(
                      (r) =>
                        r.integrationId === active.channel.id &&
                        r.id !== active.id &&
                        (r.parentId === active.id ||
                          (active.comment?.parentId &&
                            (r.parentId === active.comment.parentId ||
                              r.id === active.comment.parentId)))
                    )
                    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));

                  if (!thread.length) return null;

                  return (
                    <div className="flex flex-col gap-[8px] border-s-2 border-[#2a3040] ps-[12px]">
                      <div className="text-[11px] text-[#8B8B8B] uppercase tracking-wide">
                        Thread
                      </div>
                      {thread.map((t) => (
                        <div
                          key={t.id}
                          className={`text-[13px] p-[9px] rounded-[8px] ${
                            t.isOwn
                              ? 'bg-customColor21/25 border border-customColor21/40'
                              : 'bg-customColor2'
                          }`}
                        >
                          <div className="text-[11px] text-[#8B8B8B] mb-[3px]">
                            {t.isOwn ? 'You' : t.authorName || 'unknown'}{' '}
                            &middot; {when(t.createdAt)}
                          </div>
                          <div className="whitespace-pre-wrap break-words">
                            {t.message || <i>no content</i>}
                          </div>
                        </div>
                      ))}
                    </div>
                  );
                })()}

                <PostPreviewCard
                  key={active.id}
                  preview={active.comment.postPreview}
                  fallbackText={active.comment.postText}
                  fallbackUrl={active.comment.postUrl}
                />
                <div className="text-[15px] whitespace-pre-wrap break-words">
                  {active.comment.message || <i>no content</i>}
                </div>

                <div className="flex gap-[14px] text-[13px]">
                  {active.comment.permalink && (
                    <a
                      href={active.comment.permalink}
                      target="_blank"
                      rel="noreferrer"
                      className="text-customColor21 underline"
                    >
                      open on platform
                    </a>
                  )}
                  {active.channel.supportsHide && (
                  <button
                    className="text-[#8B8B8B] hover:text-white"
                    onClick={() =>
                      act(
                        `/inbox/comments/${active.channel.id}/moderate`,
                        { commentId: active.id, action: 'hide' },
                        'Comment hidden',
                        active.channel
                      )
                    }
                  >
                    Hide
                  </button>
                  )}
                  {active.channel.supportsDelete && (
                  <button
                    className="text-[#B45309]"
                    onClick={() => {
                      if (
                        confirm(
                          'Delete this comment permanently? This cannot be undone.'
                        )
                      ) {
                        act(
                          `/inbox/comments/${active.channel.id}/moderate`,
                          { commentId: active.id, action: 'delete' },
                          'Comment deleted',
                          active.channel
                        );
                      }
                    }}
                  >
                    Delete
                  </button>
                  )}
                </div>

                <div className="flex flex-col gap-[8px]">
                  <textarea
                    className="bg-customColor2 rounded-[8px] p-[10px] text-[14px] min-h-[90px]"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    placeholder="Your reply..."
                  />
                  <button
                    className="bg-customColor21 rounded-[8px] px-[18px] py-[8px] text-[13px] self-start disabled:opacity-40"
                    disabled={busy || !text.trim()}
                    onClick={() =>
                      act(
                        `/inbox/comments/${active.channel.id}/reply`,
                        { commentId: active.id, message: text },
                        'Reply sent',
                        active.channel
                      )
                    }
                  >
                    {busy ? 'Sending...' : 'Reply'}
                  </button>
                </div>
              </>
            )}

            {active.conversation && (
              <>
                {!!active.conversation.subject && (
                  <div className="text-[13px] text-[#8B8B8B]">
                    Subject: {active.conversation.subject}
                  </div>
                )}
                <div className="flex flex-col gap-[7px]">
                  {active.conversation.messages.map((m) => (
                    <div
                      key={m.id}
                      className={`text-[14px] p-[10px] rounded-[12px] max-w-[80%] ${
                        m.isFromUs
                          ? 'bg-customColor21 self-end'
                          : 'bg-customColor2 self-start'
                      }`}
                    >
                      {m.text}
                      <div className="text-[10px] opacity-60 mt-[3px]">
                        {when(m.createdAt)}
                      </div>
                    </div>
                  ))}
                </div>

                {active.conversation.canReplyFreely === false ? (
                  <div className="text-[13px] text-[#B45309] bg-customColor2 rounded-[8px] p-[11px]">
                    More than 24h since their last message. Meta no longer
                    allows a plain reply.
                  </div>
                ) : (
                  <div className="flex flex-col gap-[8px]">
                    <textarea
                      className="bg-customColor2 rounded-[8px] p-[10px] text-[14px] min-h-[90px]"
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                      placeholder="Write a message..."
                    />
                    <button
                      className="bg-customColor21 rounded-[8px] px-[18px] py-[8px] text-[13px] self-start disabled:opacity-40"
                      disabled={busy || !text.trim()}
                      onClick={() =>
                        act(
                          `/inbox/chats/${active.channel.id}/send`,
                          {
                            recipientId: active.conversation!.participantId,
                            message: text,
                            replyToId: active.conversation!.replyToId,
                            subject: active.conversation!.subject,
                          },
                          'Message sent',
                          active.channel
                        )
                      }
                    >
                      {busy ? 'Sending...' : 'Send'}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
