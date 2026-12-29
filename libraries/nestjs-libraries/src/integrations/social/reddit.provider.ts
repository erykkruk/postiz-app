import {
  AnalyticsData,
  AuthTokenDetails,
  CommentsQuery,
  PendingCheckResponse,
  PostDetails,
  PostResponse,
  PostStatMetrics,
  SocialComment,
  SocialCommentReply,
  ProviderFeature,
  SocialProvider,
  ThreadPreview,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  REDDIT_ORIGIN,
  RedditConversation,
  flattenCommentTree,
  groupMessages,
  inboxCommentReplies,
  parseRedditUrl,
  postStatsFromInfo,
  rateLimitWaitMs,
  redditWriteError,
  stripPrefix,
  toCommentFullname,
  toPostFullname,
  uniqueById,
} from '@gitroom/nestjs-libraries/integrations/social/reddit.helpers';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';
import { RedditSettingsDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/reddit.dto';
import { timer } from '@gitroom/helpers/utils/timer';
import {
  BadBody,
  Disconnect,
  RefreshToken,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { lookup } from 'mime-types';
import FormDataUpload from 'form-data';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';
import { Integration } from '@prisma/client';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import dayjs from 'dayjs';

// Travels through the workflow history between postPending, checkPostStatus
// and finalizePost. The cursor makes every subreddit submit its own
// finalizePost call, and `armed` is the submit-in-flight handshake: set by
// checkPostStatus BEFORE finalizePost runs (the workflow commits it first), so
// an interrupted submit is detected by the next check instead of re-run.
type RedditPendingData = {
  subreddits: RedditSettingsDto['subreddit'];
  message: string;
  mediaPath?: string;
  mediaThumbnail?: string;
  cursor: number;
  results: { postId: string; releaseURL: string; note?: string }[];
  armed?: {
    sr: string;
    title: string;
    // When this attempt was armed: bounds the listing lookup (so an older
    // post with the same title is never mistaken for this one) and the
    // resubmit guard (a timed-out finalize may still be running for up to
    // the 10-minute activity ceiling).
    armedAt: number;
    // Media submissions appear in the listing minutes after the submit
    // (Reddit creates them asynchronously), so their recovery lookups get a
    // longer grace before concluding the submit never landed.
    media: boolean;
    // true once Reddit accepted the submit (media posts answer with only a
    // websocket url) - the id is then recovered from the submitted listing,
    // and the submit must NEVER run again.
    submitted: boolean;
    lookups: number;
  };
};

const RATE_LIMIT_MAX_WAIT_MS = 60 * 1000;
// Pause between reads of several comment trees in one sync. Reddit allows
// about 100 requests a minute per app; one a second leaves room for everyone.
const PAUSE_BETWEEN_READS_MS = 1000;
const RECENT_POSTS_LIMIT = 10;
const COMMENTS_PER_POST = 100;
const COMMENT_TREE_DEPTH = 8;
const INBOX_PAGE_SIZE = 100;
const PREVIEW_TEXT_LIMIT = 2000;
const SUBJECT_LIMIT = 100;

export class RedditProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 1; // Reddit has strict rate limits (1 request per second)
  identifier = 'reddit';
  name = 'Reddit';
  isBetweenSteps = false;
  // history: our own submissions listing; privatemessages: the Reddit inbox
  // (private messages and replies to our comments). Channels connected before
  // these were added must be reconnected to grant them.
  scopes = ['read', 'identity', 'submit', 'flair', 'history', 'privatemessages'];
  linkPreviewUrl = (settings?: any) =>
    settings?.subreddit?.find((p: any) => p?.value?.type === 'link')?.value?.url;
  features: ProviderFeature[] = [
    {
      key: 'media_post_links',
      title: 'Links and comments for image and video posts',
      description:
        'Postiz now needs one more Reddit permission to find the link of image and video posts. Without it they link to the subreddit and their comments are not posted.',
      scopes: ['history'],
      pages: ['calendar'],
    },
  ];
  editor = 'normal' as const;
  dto = RedditSettingsDto;

  maxLength() {
    return 10000;
  }

  // Reddit's API rules ask every client for a unique, descriptive User-Agent
  // and throttle generic ones (node's default) hard. REDDIT_USER_AGENT lets the
  // deployment add the "(by /u/<developer>)" part Reddit recommends.
  private userAgent() {
    return (
      process.env.REDDIT_USER_AGENT ||
      `web:postiz-self-hosted:${process.env.NEXT_PUBLIC_VERSION || 'dev'} (self-hosted Postiz)`
    );
  }

  override async fetch(
    url: string,
    options: RequestInit = {},
    identifier = '',
    totalRetries = 0,
    ignoreConcurrency = false,
    message = ''
  ): Promise<Response> {
    const isReddit = /^https:\/\/(?:[a-z]+\.)?reddit\.com\//.test(url);
    const response = await super.fetch(
      url,
      isReddit
        ? {
            ...options,
            headers: {
              ...((options.headers as Record<string, string>) || {}),
              'User-Agent': this.userAgent(),
            },
          }
        : options,
      identifier,
      totalRetries,
      ignoreConcurrency,
      message
    );

    // The base fetch retries 429s on its own; here the budget Reddit reports
    // is respected up front, so a sync never runs into them in the first place.
    // Only the outermost call waits (the retries come back through it).
    if (isReddit && totalRetries === 0) {
      const wait = rateLimitWaitMs(
        response.headers.get('x-ratelimit-remaining'),
        response.headers.get('x-ratelimit-reset'),
        RATE_LIMIT_MAX_WAIT_MS
      );
      if (wait) {
        await timer(wait);
      }
    }

    return response;
  }

  override handleErrors(
    body: string,
    status: number,
    url?: string
  ): { type: 'retry'; value: string } | undefined {
    // Reddit can answer with a large HTML page: keep only its visible text.
    console.error(
      `Reddit request failed (${status}):`,
      String(body)
        .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 2000),
      url ? `(${url})` : ''
    );

    if (body.indexOf('blocked by network security') > -1) {
      return {
        type: 'retry' as const,
        value: 'Reddit blocked the request, please try again',
      };
    }

    return undefined;
  }

  override async checkValidity(
    posts: Array<ValidityMedia[]>,
    settings: any
  ): Promise<string | true> {
    if (
      settings?.subreddit?.some(
        (p: any) => p?.value?.type === 'media' && posts?.[0]?.length !== 1
      )
    ) {
      return 'When posting a media post, you must attached exactly one media file.';
    }

    if (
      posts?.[0]?.length &&
      settings?.subreddit?.some(
        (p: any) => p?.value?.type === 'self' || p?.value?.type === 'link'
      )
    ) {
      return 'To attach media, set the post type of every subreddit to Media.';
    }

    if (
      posts?.some((p) =>
        p?.some((a) => !a?.thumbnail && (a?.path?.indexOf?.('mp4') ?? -1) > -1)
      )
    ) {
      return 'You must attach a thumbnail to your video post.';
    }

    return true;
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    const { access_token: accessToken, expires_in: expiresIn } = await (
      await this.fetch('https://www.reddit.com/api/v1/access_token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(
            `${process.env.REDDIT_CLIENT_ID}:${process.env.REDDIT_CLIENT_SECRET}`
          ).toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        }),
      })
    ).json();

    const { name, id, icon_img } = await (
      await this.fetch('https://oauth.reddit.com/api/v1/me', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    ).json();

    return {
      id,
      name,
      accessToken,
      refreshToken: refreshToken,
      expiresIn,
      picture: icon_img?.split?.('?')?.[0] || '',
      username: name,
    };
  }

  async generateAuthUrl() {
    const state = makeSecureId(6);
    const codeVerifier = makeSecureId(30);
    const url = `https://www.reddit.com/api/v1/authorize?client_id=${
      process.env.REDDIT_CLIENT_ID
    }&response_type=code&state=${state}&redirect_uri=${encodeURIComponent(
      `${process.env.FRONTEND_URL}/integrations/social/reddit`
    )}&duration=permanent&scope=${encodeURIComponent(this.scopes.join(' '))}`;
    return {
      url,
      codeVerifier,
      state,
    };
  }

  async authenticate(params: { code: string; codeVerifier: string }) {
    const {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: expiresIn,
      scope,
    } = await (
      await this.fetch('https://www.reddit.com/api/v1/access_token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(
            `${process.env.REDDIT_CLIENT_ID}:${process.env.REDDIT_CLIENT_SECRET}`
          ).toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: params.code,
          redirect_uri: `${process.env.FRONTEND_URL}/integrations/social/reddit`,
        }),
      })
    ).json();

    this.checkScopes(this.scopes, scope);

    const { name, id, icon_img } = await (
      await this.fetch('https://oauth.reddit.com/api/v1/me', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    ).json();

    return {
      id,
      name,
      accessToken,
      refreshToken,
      expiresIn,
      picture: icon_img?.split?.('?')?.[0] || '',
      username: name,
      scopes: String(scope || '').split(' ').filter(Boolean),
    };
  }

  private async uploadFileToReddit(accessToken: string, path: string) {
    const mimeType = lookup(path);
    const {
      args: { action, fields },
    } = await (
      await this.fetch(
        'https://oauth.reddit.com/api/media/asset',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            filepath: path.split('/').pop()!,
            mimetype: mimeType || 'application/octet-stream',
          }),
        },
        'reddit',
        0,
        true
      )
    ).json();

    // Stream the file into Reddit's S3 form instead of buffering it in memory.
    // S3 requires the exact part length, which comes from a HEAD request.
    const fileSize = await this.mediaSize(path, this.identifier);
    const stream = await this.mediaStream(path, this.identifier);

    const upload = (fields as { name: string; value: string }[]).reduce(
      (acc, value) => {
        acc.append(value.name, value.value);
        return acc;
      },
      new FormDataUpload()
    );

    upload.append('file', stream, {
      filename: path.split('/').pop(),
      contentType: (mimeType as string) || 'application/octet-stream',
      knownLength: fileSize,
    });

    const d = await this.getSsrfSafeAxios().post('https:' + action, upload, {
      headers: upload.getHeaders(),
    });

    // S3 only echoes a <Location> body when the POST succeeds with 201; guard
    // the parse so an empty/unexpected body fails with a clear error instead
    // of a TypeError.
    const location = [
      ...String(d.data || '').matchAll(/<Location>(.*?)<\/Location>/g),
    ][0]?.[1];
    if (!location) {
      throw new BadBody(
        this.identifier,
        String(d.data || '{}'),
        Buffer.from('{}'),
        'Reddit media upload did not return a location'
      );
    }

    return location;
  }

  // Read-only recovery of a submission: the submit endpoint answers media
  // posts with only a websocket url, and an interrupted activity may have
  // submitted without us seeing the response - the user's newest submissions
  // answer both cases without ever re-submitting.
  private async findSubmittedPost(
    accessToken: string,
    username: string,
    sr: string,
    title: string,
    armedAt: number
  ): Promise<{ id: string; url: string } | undefined> {
    const { data } = await (
      await this.fetch(
        `https://oauth.reddit.com/user/${username}/submitted?limit=25&sort=new`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        },
        'reddit',
        0,
        true
      )
    ).json();

    // Only submissions created after this attempt was armed (with a minute of
    // clock slack): an older post with the same title in the same subreddit -
    // an earlier schedule, a template repost - must never be mistaken for
    // this one. Fall back to a one-hour window for pendingData that predates
    // the armedAt field.
    const cutoff = armedAt ? armedAt - 60 * 1000 : Date.now() - 60 * 60 * 1000;

    const found = (data?.children || []).find(
      (c: any) =>
        (c?.data?.subreddit || '').toLowerCase() === sr &&
        (!title || (c?.data?.title || '') === title) &&
        (c?.data?.created_utc || 0) * 1000 > cutoff
    );

    if (!found?.data?.id) {
      return undefined;
    }

    return {
      id: found.data.id,
      url: found.data.permalink
        ? `https://www.reddit.com${found.data.permalink}`
        : `https://www.reddit.com/r/${sr}`,
    };
  }

  private completedResponse(
    results: RedditPendingData['results']
  ): PendingCheckResponse {
    return {
      status: 'completed',
      postId: results
        .map((p) => p.postId)
        .filter(Boolean)
        .join(','),
      releaseURL: results
        .map((p) => p.releaseURL)
        .filter(Boolean)
        .join(','),
      note: results.find((p) => p.note)?.note,
    };
  }

  async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails<RedditSettingsDto>[]
  ): Promise<PostResponse[]> {
    const [post] = postDetails;

    // Nothing is submitted here: finalizePost publishes ONE subreddit per call
    // (advancing the cursor between calls), so a crashed activity can never
    // replay the whole loop - the old code restarted from the first subreddit
    // and duplicated every already-published one.
    return [
      {
        id: post.id,
        releaseURL: '',
        postId: '',
        status: 'pending',
        pendingData: {
          subreddits: post.settings.subreddit,
          message: post.message,
          mediaPath: post.media?.[0]?.path,
          mediaThumbnail: post.media?.[0]?.thumbnail,
          cursor: 0,
          results: [],
        } as RedditPendingData,
      },
    ];
  }

  override async checkPostStatus(
    accessToken: string,
    pendingData: RedditPendingData,
    integration: Integration
  ): Promise<PendingCheckResponse> {
    const data = { ...pendingData };

    // A previous finalizePost may have died mid-submit (or submitted a media
    // post that only answers over a websocket): ask Reddit what actually
    // happened before authorizing anything else.
    if (data.armed) {
      let found: { id: string; url: string } | undefined;

      // Legacy rows may have no username stored: the listing can never be
      // read, so fall straight through to the grace budget below.
      if (integration.profile) {
        try {
          found = await this.findSubmittedPost(
            accessToken,
            integration.profile,
            data.armed.sr,
            data.armed.title,
            data.armed.armedAt
          );
        } catch (err) {
          if (err instanceof RefreshToken) {
            throw err;
          }

          // A failed lookup still consumes the grace budget below: a
          // permanently broken listing must never wedge the post into
          // pending until the whole check budget burns down.
        }
      }

      if (found) {
        data.results = [
          ...data.results,
          { postId: found.id, releaseURL: found.url },
        ];
        data.cursor += 1;
        data.armed = undefined;
      } else if (data.armed.submitted) {
        // Reddit accepted this submit; media posts are created asynchronously
        // and can lag in the listing for minutes. Keep looking for the real
        // id (comments and webhooks need it), then accept without one rather
        // than ever re-submitting (which would duplicate the post).
        if (data.armed.lookups < 9) {
          data.armed = { ...data.armed, lookups: data.armed.lookups + 1 };
          return { status: 'pending', pendingData: data };
        }

        data.results = [
          ...data.results,
          {
            postId: '',
            releaseURL: `https://www.reddit.com/r/${data.armed.sr}`,
            note: 'Reddit published this post but did not tell us its link, so it links to the subreddit and any comments were not posted.',
          },
        ];
        data.cursor += 1;
        data.armed = undefined;
      } else if (
        data.armed.media &&
        (Date.now() - data.armed.armedAt < 10 * 60 * 1000 ||
          data.armed.lookups < 9)
      ) {
        // A media finalize that timed out may STILL be running on a worker
        // (activities are not cancelled) for up to its 10-minute
        // startToCloseTimeout, and its accepted submit can appear in the
        // listing minutes later - never authorize a resubmit inside that
        // window. The wall-clock window alone is not enough: a real timeout
        // consumes it entirely before control returns, so the lookups floor
        // guarantees several minutes of listing checks AFTER the failure
        // regardless of how long the dead activity ran.
        data.armed = { ...data.armed, lookups: data.armed.lookups + 1 };
        return { status: 'pending', pendingData: data };
      } else if (!data.armed.media && data.armed.lookups < 1) {
        // Self/link posts appear in the listing instantly: one grace miss
        // covers listing lag.
        data.armed = { ...data.armed, lookups: data.armed.lookups + 1 };
        return { status: 'pending', pendingData: data };
      } else {
        // Armed but no accepted response was ever seen and the in-flight
        // window has passed: conclude the submit never landed and let
        // finalizePost run it again.
        data.armed = undefined;
      }
    }

    if (data.cursor >= (data.subreddits?.length || 0)) {
      return this.completedResponse(data.results);
    }

    // Arm the next subreddit BEFORE finalizePost submits it: the workflow
    // commits this state first, so if finalize dies mid-submit the next check
    // finds the armed marker and asks Reddit instead of resubmitting blindly.
    const value = data.subreddits[data.cursor].value;
    data.armed = {
      sr: value.subreddit.replace(/^\/?r\//, '').replace(/^\/+|\/+$/g, '').toLowerCase(),
      title: value.title || '',
      armedAt: Date.now(),
      media: value.type === 'media',
      submitted: false,
      lookups: 0,
    };

    return { status: 'ready', pendingData: data };
  }

  override async finalizePost(
    accessToken: string,
    pendingData: RedditPendingData,
    integration: Integration
  ): Promise<PendingCheckResponse> {
    const data = { ...pendingData };
    const entry = data.subreddits?.[data.cursor];

    if (!entry || !data.armed) {
      // Nothing armed for this cursor: let the check re-derive the state.
      return { status: 'pending', pendingData: data };
    }

    const value = entry.value;
    const kind =
      value.type === 'media'
        ? hasExtension(data.mediaPath || '', 'mp4')
          ? 'video'
          : 'image'
        : value.type;

    const postData = {
      api_type: 'json',
      title: value.title || '',
      kind:
        ['link', 'self', 'image', 'video', 'videogif'].indexOf(kind) > -1
          ? kind
          : 'self',
      ...(value.flair ? { flair_id: value.flair.id } : {}),
      ...(value.nsfw ? { nsfw: 'true' } : {}),
      ...(value.spoiler ? { spoiler: 'true' } : {}),
      ...(value.type === 'link'
        ? {
            url: value.url,
          }
        : {}),
      ...(value.type === 'media'
        ? {
            url: await this.uploadFileToReddit(accessToken, data.mediaPath!),
            ...(hasExtension(data.mediaPath || '', 'mp4')
              ? {
                  video_poster_url: await this.uploadFileToReddit(
                    accessToken,
                    data.mediaThumbnail!
                  ),
                }
              : {}),
          }
        : {}),
      text: data.message,
      sr: value.subreddit.replace(/^\/?r\//, '').replace(/^\/+|\/+$/g, '').toLowerCase(),
    };

    const all = await (
      await this.fetch('https://oauth.reddit.com/api/submit', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(postData),
      })
    ).json();

    // Reddit rejects submissions with a 200 and an errors array: surface the
    // real reason instead of failing later with an unknown outcome.
    if (all?.json?.errors?.length) {
      // A rate limit is a refusal, nothing was submitted: disarm the marker so
      // the next check re-arms this subreddit and submits it again once the
      // window has passed, instead of failing the whole post.
      if (all.json.errors.every((e: any[]) => e?.[0] === 'RATELIMIT')) {
        data.armed = undefined;
        return { status: 'pending', pendingData: data };
      }

      throw new BadBody(
        this.identifier,
        JSON.stringify(all),
        Buffer.from('{}'),
        `Reddit rejected the post to r/${postData.sr}: ${all.json.errors
          .map((e: any[]) => e?.[1] || e?.[0] || '')
          .join(', ')}`
      );
    }

    // Self/link posts answer with the created post directly.
    if (all?.json?.data?.id) {
      data.results = [
        ...data.results,
        {
          postId: all.json.data.id,
          releaseURL:
            all.json.data.url || `https://www.reddit.com/r/${postData.sr}`,
        },
      ];
      data.cursor += 1;
      data.armed = undefined;

      if (data.cursor >= data.subreddits.length) {
        return this.completedResponse(data.results);
      }

      return { status: 'pending', pendingData: data };
    }

    // Media posts only answer with a websocket url: mark the submit as
    // accepted, the next check recovers the post id from the submitted
    // listing - a held-open websocket has no place inside an activity.
    data.armed = { ...data.armed, submitted: true };
    return { status: 'pending', pendingData: data };
  }

  // Old blocking behavior, kept for workflow versions before v1.0.6 that still
  // run and don't know how to resolve a `pending` response - they submit every
  // subreddit inside the activity like before.
  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<RedditSettingsDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [response] = await this.postPending(id, accessToken, postDetails);

    let pendingData = response.pendingData;
    const started = Date.now();

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const check = await this.checkPostStatus(
        accessToken,
        pendingData,
        integration
      );

      if (check.status === 'ready') {
        const finalize = await this.finalizePost(
          accessToken,
          check.pendingData,
          integration
        );

        if (finalize.status === 'completed') {
          return [
            {
              id: response.id,
              postId: finalize.postId,
              releaseURL: finalize.releaseURL,
              status: 'published',
            },
          ];
        }

        pendingData = finalize.pendingData;
      } else if (check.status === 'completed') {
        return [
          {
            id: response.id,
            postId: check.postId,
            releaseURL: check.releaseURL,
            status: 'published',
          },
        ];
      } else {
        pendingData = check.pendingData;
      }

      // Cap below the 10-minute activity timeout of the old workflows using
      // this method: some subreddits may already be live at this point, so
      // timing the activity out (which retries and re-submits) is far worse
      // than failing here - the old websocket wait could hang forever.
      if (Date.now() - started > 8 * 60 * 1000) {
        throw new BadBody(
          this.identifier,
          '{}',
          Buffer.from('{}'),
          'Reddit took too long to answer, please check your account before posting again'
        );
      }

      // Keeps the old 5-second spacing between subreddit submissions.
      await timer(5000);
    }
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<RedditSettingsDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;

    // Reddit uses thing_id format like t3_xxx for posts
    const thingId = postId.startsWith('t3_') ? postId : `t3_${postId}`;

    const {
      json: {
        data: {
          things: [
            {
              data: { id: commentId, permalink },
            },
          ],
        },
      },
    } = await (
      await this.fetch('https://oauth.reddit.com/api/comment', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          text: commentPost.message,
          thing_id: thingId,
          api_type: 'json',
        }),
      })
    ).json();

    return [
      {
        postId: commentId,
        releaseURL: 'https://www.reddit.com' + permalink,
        id: commentPost.id,
        status: 'published',
      },
    ];
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    fromDate: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    // postId is comma-separated if posted to multiple subreddits, stored
    // without the t3_ prefix the info endpoint expects
    const fullnames = postId
      .split(',')
      .map((p) => p.trim())
      .filter((p) => /^(t3_)?[a-z0-9]+$/i.test(p))
      .map((p) => (p.startsWith('t3_') ? p : `t3_${p}`));

    if (!fullnames.length) {
      return [];
    }

    try {
      const { data } = await (
        await this.fetch(
          `https://oauth.reddit.com/api/info?id=${fullnames.join(',')}`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          },
          'reddit',
          0,
          true
        )
      ).json();

      const posts = (data?.children || [])
        .map((c: any) => c?.data)
        .filter((p: any) => p?.id);

      if (!posts.length) {
        return [];
      }

      const sum = (key: string) =>
        posts.reduce((acc: number, p: any) => acc + (Number(p[key]) || 0), 0);

      const ratios = posts
        .map((p: any) => p.upvote_ratio)
        .filter((p: any) => typeof p === 'number');

      const result: AnalyticsData[] = [
        {
          label: 'Score',
          percentageChange: 0,
          data: [{ total: String(sum('score')), date: today }],
        },
        {
          label: 'Comments',
          percentageChange: 0,
          data: [{ total: String(sum('num_comments')), date: today }],
        },
      ];

      // A ratio is never summed: the mean across the subreddits, as a percentage
      if (ratios.length) {
        const ratio =
          ratios.reduce((acc: number, p: number) => acc + p, 0) / ratios.length;

        result.push({
          label: 'Upvote Ratio',
          percentageChange: 0,
          average: true,
          data: [
            { total: String(Math.round(ratio * 10000) / 100), date: today },
          ],
        });
      }

      return result;
    } catch (err: any) {
      // Expired or revoked token, checkPostAnalytics refreshes it and retries once
      if (err instanceof RefreshToken || err instanceof Disconnect) {
        throw err;
      }
      console.error(
        'Error fetching Reddit post analytics:',
        err?.cause?.code || err?.message || err
      );
      return [];
    }
  }

  @Tool({
    description: 'Get list of subreddits with information',
    dataSchema: [
      {
        key: 'word',
        type: 'string',
        description: 'Search subreddit by string',
      },
    ],
  })
  async subreddits(accessToken: string, data: any) {
    // A pasted "r/name" or reddit.com/r/name URL: search by the name alone (the
    // full URL matches nothing) and put that exact subreddit first if it exists.
    const named = String(data.word || '').match(/(?:^|\/)r\/([A-Za-z0-9_]+)/);
    const word = named ? named[1] : data.word;
    const exact = named
      ? await this.subredditByName(accessToken, named[1])
      : [];

    const {
      data: { children },
    } = await (
      await this.fetch(
        `https://oauth.reddit.com/subreddits/search?show=public&q=${word}&sort=activity&show_users=false&limit=10`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        },
        'reddit',
        0,
        false
      )
    ).json();

    return [
      ...exact,
      ...children
        .filter(
          ({ data }: { data: any }) =>
            data.subreddit_type === 'public' &&
            data.submission_type !== 'image' &&
            !exact.some((e) => e.id === data.id)
        )
        .map(({ data: { title, url, id } }: any) => ({
          title,
          name: url,
          id,
        })),
    ];
  }

  private async subredditByName(accessToken: string, name: string) {
    let about: any;
    try {
      about = await (
        await this.fetch(
          `https://oauth.reddit.com/r/${name}/about`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
          },
          'reddit',
          0,
          false
        )
      ).json();
    } catch (err) {
      if (err instanceof RefreshToken || err instanceof Disconnect) {
        throw err;
      }
      return [];
    }

    if (
      about?.kind !== 't5' ||
      about.data.subreddit_type !== 'public' ||
      about.data.submission_type === 'image'
    ) {
      return [];
    }

    return [
      { title: about.data.title, name: about.data.url, id: about.data.id },
    ];
  }

  private getPermissions(submissionType: string, allow_images: string) {
    const permissions = [];
    if (['any', 'self'].indexOf(submissionType) > -1) {
      permissions.push('self');
    }

    if (['any', 'link'].indexOf(submissionType) > -1) {
      permissions.push('link');
    }

    if (allow_images) {
      permissions.push('media');
    }

    return permissions;
  }

  @Tool({
    description: 'Get list of flairs and restrictions for a subreddit',
    dataSchema: [
      {
        key: 'subreddit',
        type: 'string',
        description:
          'Search flairs and restrictions by subreddit key should be "/r/[name]"',
      },
    ],
  })
  async restrictions(accessToken: string, data: { subreddit: string }) {
    const {
      data: { submission_type, allow_images, ...all2 },
    } = await (
      await this.fetch(
        `https://oauth.reddit.com/${data.subreddit}/about`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        },
        'reddit',
        0,
        false
      )
    ).json();

    const { is_flair_required, ...all } = await (
      await this.fetch(
        `https://oauth.reddit.com/api/v1/${
          data.subreddit.split('/r/')[1]
        }/post_requirements`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        },
        'reddit',
        0,
        false
      )
    ).json();

    // eslint-disable-next-line no-async-promise-executor
    const newData = await new Promise<{ id: string; name: string }[]>(
      async (res) => {
        try {
          const flair = await (
            await this.fetch(
              `https://oauth.reddit.com/${data.subreddit}/api/link_flair_v2`,
              {
                method: 'GET',
                headers: {
                  Authorization: `Bearer ${accessToken}`,
                  'Content-Type': 'application/x-www-form-urlencoded',
                },
              },
              'reddit',
              0,
              false
            )
          ).json();

          res(flair);
        } catch (err) {
          return res([]);
        }
      }
    );

    return {
      subreddit: data.subreddit,
      allow: this.getPermissions(submission_type, allow_images),
      is_flair_required: is_flair_required && newData.length > 0,
      flairs:
        newData?.map?.((p: any) => ({
          id: p.id,
          name: p.text,
        })) || [],
    };
  }

  // --- Inbox, statistics and assisted replies ---

  private authHeaders(accessToken: string) {
    return {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    };
  }

  private async getJson(accessToken: string, url: string, label: string) {
    return (
      await this.fetch(
        url,
        { method: 'GET', headers: this.authHeaders(accessToken) },
        label,
        0,
        true
      )
    ).json();
  }

  // The account name is needed for the submissions listing and to tell our own
  // messages apart; it never changes for a channel, so it is asked once.
  private accountNames = new Map<string, string>();

  private async accountName(id: string, accessToken: string) {
    const known = this.accountNames.get(id);
    if (known) {
      return known;
    }
    const me = await this.getJson(
      accessToken,
      'https://oauth.reddit.com/api/v1/me',
      'reddit me'
    );
    if (!me?.name) {
      throw new BadBody(this.identifier, '{}', '{}', 'Reddit did not return the account name');
    }
    this.accountNames.set(id, me.name);
    return me.name as string;
  }

  // Comments and private message replies both go through /api/comment; Reddit
  // refuses with HTTP 200 and an errors array, which is turned into a readable
  // error instead of a crash on the missing data.
  private async writeComment(
    accessToken: string,
    parentFullname: string,
    text: string
  ): Promise<SocialCommentReply> {
    const response = await (
      await this.fetch(
        'https://oauth.reddit.com/api/comment',
        {
          method: 'POST',
          headers: this.authHeaders(accessToken),
          body: new URLSearchParams({
            api_type: 'json',
            thing_id: parentFullname,
            text,
          }),
        },
        'reddit reply',
        0,
        true
      )
    ).json();

    const error = redditWriteError(response);
    if (error) {
      throw new BadBody(this.identifier, '{}', '{}', error);
    }

    const created = response?.json?.data?.things?.[0]?.data;
    return {
      id: created?.name || created?.id || '',
      permalink: created?.permalink
        ? `${REDDIT_ORIGIN}${created.permalink}`
        : undefined,
    };
  }

  // Reads the comment tree under one of our posts. postId is the id stored in
  // Post.releaseId (id36, without the t3_ prefix).
  async comments(
    id: string,
    postId: string,
    accessToken: string,
    options?: CommentsQuery
  ): Promise<SocialComment[]> {
    const article = stripPrefix(postId);
    const limit = Math.min(options?.limit ?? COMMENTS_PER_POST, COMMENTS_PER_POST);
    const [link, tree] = await this.getJson(
      accessToken,
      `https://oauth.reddit.com/comments/${article}?limit=${limit}&depth=${COMMENT_TREE_DEPTH}&sort=new&raw_json=1`,
      'reddit comments'
    );

    const post = link?.data?.children?.[0]?.data || {};
    const since = options?.since;

    return flattenCommentTree(tree, id, {
      id: article,
      title: post.title,
      permalink: post.permalink,
    }).filter(
      (comment) => !since || new Date(comment.createdAt).getTime() / 1000 > since
    );
  }

  async reply(
    id: string,
    commentId: string,
    message: string,
    accessToken: string
  ): Promise<SocialCommentReply> {
    return this.writeComment(accessToken, toCommentFullname(commentId), message);
  }

  // Comments under our newest posts plus replies to our comments anywhere on
  // Reddit (they arrive in the Reddit inbox). Read one after another with a
  // pause, Reddit counts requests per minute.
  async recentComments(
    id: string,
    accessToken: string,
    options?: CommentsQuery
  ): Promise<SocialComment[]> {
    const name = await this.accountName(id, accessToken);
    const submitted = await this.getJson(
      accessToken,
      `https://oauth.reddit.com/user/${name}/submitted?limit=${
        options?.limit ?? RECENT_POSTS_LIMIT
      }&sort=new&raw_json=1`,
      'reddit submitted'
    );

    const collected: SocialComment[] = [];

    try {
      const inbox = await this.getJson(
        accessToken,
        `https://oauth.reddit.com/message/inbox?limit=${INBOX_PAGE_SIZE}&mark=false&raw_json=1`,
        'reddit inbox'
      );
      collected.push(...inboxCommentReplies(inbox, id));
    } catch (err) {
      if (err instanceof RefreshToken) {
        throw err;
      }
      // Without the privatemessages scope (channel connected before it was
      // added) the inbox is refused; comments under our posts still work.
    }

    const withComments = (submitted?.data?.children || [])
      .map((c: any) => c?.data)
      .filter((p: any) => p?.id && (p.num_comments || 0) > 0);

    for (const post of withComments) {
      await timer(PAUSE_BETWEEN_READS_MS);
      collected.push(
        ...(await this.comments(id, post.id, accessToken, {
          since: options?.since,
        }))
      );
    }

    const since = options?.since;
    return uniqueById(collected).filter(
      (comment) => !since || new Date(comment.createdAt).getTime() / 1000 > since
    );
  }

  // Classic Reddit private messages. Reddit's newer chat is not available
  // through the API, so chat requests never show up here.
  async conversations(
    id: string,
    accessToken: string,
    options?: CommentsQuery
  ): Promise<RedditConversation[]> {
    const name = await this.accountName(id, accessToken);
    const inbox = await this.getJson(
      accessToken,
      `https://oauth.reddit.com/message/inbox?limit=${INBOX_PAGE_SIZE}&mark=false&raw_json=1`,
      'reddit inbox'
    );
    await timer(PAUSE_BETWEEN_READS_MS);
    const sent = await this.getJson(
      accessToken,
      `https://oauth.reddit.com/message/sent?limit=${INBOX_PAGE_SIZE}&raw_json=1`,
      'reddit sent'
    );

    return groupMessages(inbox, sent, name).slice(0, options?.limit ?? 25);
  }

  // Answers inside the existing thread when the other person wrote last; a
  // thread only we wrote in gets a new message to that person instead (a reply
  // to our own message would land in our own inbox).
  async sendConversationMessage(
    id: string,
    recipientId: string,
    message: string,
    accessToken: string,
    options?: { replyToId?: string; subject?: string }
  ): Promise<{ id: string }> {
    if (options?.replyToId && /^t4_[a-z0-9]+$/i.test(options.replyToId)) {
      const reply = await this.writeComment(accessToken, options.replyToId, message);
      return { id: reply.id };
    }

    if (!recipientId) {
      throw new BadBody(this.identifier, '{}', '{}', 'No recipient for this message');
    }

    const response = await (
      await this.fetch(
        'https://oauth.reddit.com/api/compose',
        {
          method: 'POST',
          headers: this.authHeaders(accessToken),
          body: new URLSearchParams({
            api_type: 'json',
            to: recipientId,
            subject: (options?.subject ? `re: ${options.subject}` : 'Message').slice(
              0,
              SUBJECT_LIMIT
            ),
            text: message,
          }),
        },
        'reddit compose',
        0,
        true
      )
    ).json();

    const error = redditWriteError(response);
    if (error) {
      throw new BadBody(this.identifier, '{}', '{}', error);
    }

    return { id: '' };
  }

  // Public counters of one publication: upvotes, score, upvote ratio,
  // comments. A post sent to several subreddits is stored as "id1,id2".
  async postStats(
    id: string,
    postId: string,
    accessToken: string
  ): Promise<PostStatMetrics> {
    const ids = String(postId || '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
      .map(toPostFullname);

    if (!ids.length) {
      return {};
    }

    const info = await this.getJson(
      accessToken,
      `https://oauth.reddit.com/api/info?id=${ids.join(',')}&raw_json=1`,
      'reddit post stats'
    );

    return postStatsFromInfo(info);
  }

  // --- Assisted reply in someone else's thread ---
  // Human in the loop only: a person pastes a link, reads the preview, writes
  // the reply and presses send. Never called by workflows, schedules or the AI
  // agent (no @Tool on purpose); Reddit bans automated commenting.

  private async readTarget(accessToken: string, url: string) {
    const target = parseRedditUrl(url);
    if ('error' in target) {
      throw new BadBody(this.identifier, '{}', '{}', target.error);
    }

    const postFullname = toPostFullname(target.postId);
    const info = await this.getJson(
      accessToken,
      `https://oauth.reddit.com/api/info?id=${[
        ...new Set([target.fullname, postFullname]),
      ].join(',')}&raw_json=1`,
      'reddit thread'
    );

    const things = (info?.data?.children || []).map((c: any) => c?.data || {});
    const thing = things.find((t: any) => t.name === target.fullname);
    const post = things.find((t: any) => t.name === postFullname) || {};

    if (!thing) {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        'Reddit did not find this post or comment. It may be deleted or private.'
      );
    }

    return { target, thing, post };
  }

  async threadPreview(accessToken: string, url: string): Promise<ThreadPreview> {
    const { target, thing, post } = await this.readTarget(accessToken, url);
    const locked = !!(thing.locked || post.locked);
    const archived = !!(thing.archived || post.archived);

    return {
      target: target.fullname,
      kind: target.kind,
      subreddit: post.subreddit_name_prefixed || thing.subreddit_name_prefixed,
      title: post.title || '',
      author: thing.author,
      text: String(
        (target.kind === 'comment' ? thing.body : thing.selftext) || ''
      ).slice(0, PREVIEW_TEXT_LIMIT),
      permalink: thing.permalink ? `${REDDIT_ORIGIN}${thing.permalink}` : undefined,
      createdAt: new Date((thing.created_utc || 0) * 1000).toISOString(),
      canReply: !locked && !archived,
      reason: locked
        ? 'This thread is locked.'
        : archived
        ? 'This thread is archived.'
        : undefined,
    };
  }

  async replyToThread(
    accessToken: string,
    url: string,
    message: string
  ): Promise<SocialCommentReply> {
    // Read again right before writing: the thread may have been locked since
    // the preview, and the target always comes from the link the person saw.
    const preview = await this.threadPreview(accessToken, url);
    if (!preview.canReply) {
      throw new BadBody(this.identifier, '{}', '{}', preview.reason || 'Reply not allowed');
    }

    return this.writeComment(accessToken, preview.target, message);
  }
}
