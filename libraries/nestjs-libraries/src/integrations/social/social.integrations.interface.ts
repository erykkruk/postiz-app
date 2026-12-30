import { Integration } from '@prisma/client';

export interface ClientInformation {
  client_id: string;
  client_secret: string;
  instanceUrl: string;
}
export interface IAuthenticator {
  authenticate(
    params: {
      code: string;
      codeVerifier: string;
      refresh?: string;
    },
    clientInformation?: ClientInformation
  ): Promise<AuthTokenDetails | string>;
  refreshToken(refreshToken: string): Promise<AuthTokenDetails>;
  reConnect?(
    id: string,
    requiredId: string,
    accessToken: string
  ): Promise<Omit<AuthTokenDetails, 'refreshToken' | 'expiresIn'>>;
  generateAuthUrl(
    clientInformation?: ClientInformation
  ): Promise<GenerateAuthUrlResponse>;
  analytics?(
    id: string,
    accessToken: string,
    date: number,
    offset?: number // Days to move the window back: offset = date loads the previous period
  ): Promise<AnalyticsData[]>;
  analyticsPreviousPeriod?: boolean; // analytics() honors `offset`, so the previous period is loaded for comparison
  analyticsDays?(): number[]; // Date ranges (in days) analytics() supports, empty hides the channel analytics
  postAnalytics?(
    integrationId: string,
    accessToken: string,
    postId: string,
    fromDate: number,
    integration?: Integration
  ): Promise<AnalyticsData[]>;
  resolveReleaseId?(
    accessToken: string,
    releaseId: string,
    integration: Integration,
    settings: any,
    releaseURL: string
  ): Promise<
    | { postId: string; releaseURL: string }
    | { pending: true }
    | { unavailable: true }
    | undefined
  >; // Final id + URL to persist when the stored releaseId is still a publish id, pending when the platform has no final id yet, unavailable when the post will never get one, undefined when nothing to resolve
  releaseUrl?(
    accessToken: string,
    releaseId: string,
    integration: Integration
  ): Promise<string | undefined>; // URL of a post the user connected by hand
  changeNickname?(
    id: string,
    accessToken: string,
    name: string
  ): Promise<{ name: string }>;
  changeProfilePicture?(
    id: string,
    accessToken: string,
    url: string
  ): Promise<{ url: string }>;
  missing?(
    id: string,
    accessToken: string
  ): Promise<{ id: string; url: string }[]>;
}

export interface AnalyticsBreakdown {
  label: string; // The dimension, e.g. 'Content type'
  values: Array<{ label: string; total: string }>;
}

export interface AnalyticsData {
  label: string;
  data: Array<{ total: string; date: string }>;
  percentageChange: number;
  average?: boolean; // averaged instead of summed, and shown with a %
  ratio?: boolean; // The values are 0-1 ratios, shown as percentages
  notDaily?: boolean; // The points are not one per day (e.g. a start and an end value): the period total is shown, never charted
  aggregation?: 'sum' | 'average' | 'latest'; // How the daily points make the period value: sum (default), average (daily unique counts like reach) or latest (levels like total followers)
  breakdowns?: AnalyticsBreakdown[]; // The metric split by a dimension (content type, reaction...), shown inside its card
  total?: string; // The period value, set by the analytics service from data and aggregation
  previous?: { total: string; from: string; to: string }; // The same metric over the previous period of the same length, when the provider loads it
}


export type GenerateAuthUrlResponse = {
  url: string;
  codeVerifier: string;
  state: string;
};

export type AuthTokenDetails = {
  id: string;
  name: string;
  error?: string;
  accessToken: string; // The obtained access token
  refreshToken?: string; // The refresh token, if applicable
  expiresIn?: number; // The duration in seconds for which the access token is valid
  picture?: string;
  username: string;
  scopes?: string[]; // The permissions the user granted, when the platform reports them
  additionalSettings?: {
    title: string;
    description: string;
    type: 'checkbox' | 'text' | 'textarea';
    value: any;
    regex?: string;
  }[];
};

export interface ISocialMediaIntegration {
  post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]>; // Schedules a new post

  postPending?(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]>; // Like `post`, but may return a `pending` response the workflow resolves via checkPostStatus / finalizePost

  comment?(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]>; // Schedules a new post

  // --- Inbox ---
  // Reading and answering comments written by other people. Publishing our own
  // comments goes through `comment` above; this is the opposite
  // direction. Providers normalize their payload into SocialComment so that
  // generic inbox code never has to branch per platform.

  comments?(
    id: string,
    postId: string,
    accessToken: string,
    options?: CommentsQuery
  ): Promise<SocialComment[]>; // Reads comments under one published post

  reply?(
    id: string,
    commentId: string,
    message: string,
    accessToken: string
  ): Promise<SocialCommentReply>; // Answers one specific comment

  // Collects comments from the channel's recent publications. The provider finds
  // its own posts, because Instagram goes through /media and Facebook through
  // /posts - so the layer above the provider does not have to know the difference.
  recentComments?(
    id: string,
    accessToken: string,
    options?: CommentsQuery
  ): Promise<SocialComment[]>;

  // The post behind comments read with `comments` instead of recentComments. A
  // provider that has it gets its older and promoted posts read too, the ones
  // recentComments does not list. Never throws: a comment without a description
  // is still worth showing.
  postSummary?(
    id: string,
    postId: string,
    accessToken: string
  ): Promise<SocialPostSummary>;

  // Whether `comments` failed for good: the post was deleted or a permission is
  // missing. A rate limit or an outage is not that, asking later helps.
  isPostGone?(err: any): boolean;

  // Comment moderation. Hiding is gentler than deleting: the comment disappears
  // for everyone else while its author still sees it, so nobody comes back angry.
  hideComment?(
    commentId: string,
    hidden: boolean,
    accessToken: string
  ): Promise<{ success: boolean }>;

  deleteComment?(
    commentId: string,
    accessToken: string
  ): Promise<{ success: boolean }>;

  conversations?(
    id: string,
    accessToken: string,
    options?: CommentsQuery
  ): Promise<SocialConversation[]>; // Reads private message threads

  sendConversationMessage?(
    id: string,
    recipientId: string,
    message: string,
    accessToken: string,
    // Platforms that thread replies to a message (Reddit) need the message to
    // answer; the others ignore it.
    options?: { replyToId?: string; subject?: string }
  ): Promise<{ id: string }>; // Answers one conversation

  // --- Assisted reply in someone else's thread ---
  // HUMAN IN THE LOOP ONLY. A person pastes a link, reads the preview, writes
  // the reply and sends it by hand. Never call these from workflows,
  // schedules, autopost or the AI agent: platforms like Reddit ban automated
  // commenting on other people's posts.
  threadPreview?(accessToken: string, url: string): Promise<ThreadPreview>;

  replyToThread?(
    accessToken: string,
    url: string,
    message: string
  ): Promise<SocialCommentReply>;

  // --- Per post statistics ---
  // How one published post performed. Separate from `analytics`, which reports
  // the whole channel over time. Providers normalize into PostStatMetrics so
  // the panel can sum a Facebook reel and an Instagram reel in one column
  // without knowing what each platform calls its own numbers.
  postStats?(
    id: string, // Channel id on the platform, our internalId
    postId: string, // Publication id on the platform, our releaseId
    accessToken: string,
    integration?: Integration
  ): Promise<PostStatMetrics>;
}

// One published post, normalized across platforms.
//
// Every field is optional on purpose: no platform fills them all, and a missing
// number must stay missing rather than become a zero, otherwise a sum over
// channels silently understates the total. The UI hides what it does not get.
export type PostStatMetrics = {
  views?: number; // Plays or impressions, whatever the platform counts as a view
  reach?: number; // Unique accounts, always lower than views
  likes?: number;
  comments?: number;
  shares?: number;
  saves?: number;
  interactions?: number; // Platform's own engagement total, not our sum
  followersGained?: number; // New followers credited to this post
  replays?: number;
  avgWatchMs?: number; // Average time watched per play
  totalWatchMs?: number; // Watch time across all plays
  // Share of viewers still watching at each second. Feeds the retention curve,
  // which is how we pick creatives for organic - not by click-through rate.
  retention?: Array<{ second: number; ratio: number }>;
  permalink?: string;
  // Anything the platform reports that has no shared field yet. Displayed as
  // a raw list, never summed, because the meaning differs per platform.
  extra?: Record<string, number>;
};

export type CommentsQuery = {
  limit?: number; // Provider default when omitted
  since?: number; // Unix seconds, only comments created after this moment
};

// One comment, normalized across providers.
export type SocialComment = {
  id: string; // Platform comment id, the handle `reply` takes
  message: string;
  createdAt: string; // ISO 8601, normalized from each platform's own format
  authorId?: string; // Missing on platforms that hide it, never invent one
  authorName?: string;
  permalink?: string;
  parentId?: string; // Set when this comment answers another comment
  isOwnComment?: boolean; // Undefined when the platform gives no way to tell
  replies?: SocialComment[]; // Only filled by providers that return them inline
  postId?: string; // Publication the comment sits under, filled by recentComments
  postText?: string;
  postUrl?: string;
};

// The post a comment sits under, the same fields recentComments fills.
export type SocialPostSummary = {
  postId: string; // The id to read its comments with, see `comments`
  postText?: string;
  postUrl?: string;
};

// What a pasted link points at, shown before a manual reply is written.
export type ThreadPreview = {
  target: string; // Platform id the reply attaches to
  kind: 'post' | 'comment';
  subreddit?: string;
  title: string; // Title of the post the target sits under
  author?: string;
  text: string;
  permalink?: string;
  createdAt: string;
  canReply: boolean;
  reason?: string; // Why a reply is not possible (locked, archived)
};

export type SocialCommentReply = {
  id: string; // Platform id of the reply we just created
  permalink?: string;
};

// --- Direct messages ---
// Separate from comments: comments are public and can be answered any time,
// while a conversation is private and platforms limit when we may reply
// (Meta allows a free-form answer only within 24h of the person's last message).

export type SocialMessage = {
  id: string;
  text: string;
  createdAt: string; // ISO 8601
  fromId?: string;
  fromName?: string;
  isFromUs: boolean; // true when we sent it, so the thread renders correctly
};

export type SocialConversation = {
  id: string; // Conversation id, the handle sendConversationMessage takes
  participantId?: string; // Person we are talking to
  participantName?: string;
  updatedAt: string;
  unread?: boolean;
  // Whether a plain reply is still allowed. Outside the window platforms
  // require tagged messages, so the UI must not offer a normal reply box.
  canReplyFreely?: boolean;
  messages: SocialMessage[];
  subject?: string; // Platforms with message subjects (Reddit)
  replyToId?: string; // Message a reply should answer, when the platform threads them
};

export type ProviderFeaturePage = 'calendar' | 'analytics' | 'automations';

export type ProviderFeature = {
  key: string;
  title: string;
  description: string;
  scopes: string[];
  // the pages that suggest a reconnect to a channel missing this feature (the
  // calendar suggests every feature); none for a feature every channel was
  // connected with
  pages?: ProviderFeaturePage[];
};

export type PostResponse = {
  id: string; // The db internal id of the post
  postId: string; // The ID of the scheduled post returned by the platform
  releaseURL: string; // The URL of the post on the platform
  status: string; // Status of the operation or initial post status, 'pending' means the workflow must poll checkPostStatus
  pendingData?: any; // Opaque provider state used by checkPostStatus / finalizePost, never inspected by generic code
  note?: string; // Something the user should know about a published post, saved on it
};

// Returned by checkPostStatus / finalizePost:
// 'pending' - the platform is still processing, poll again later
// 'ready' - processing is done, the workflow must call finalizePost to run the remaining mutations
// 'completed' - the post is fully published
//
// Contract: once finalizePost's mutations have actually gone through on the
// platform, checkPostStatus must return 'completed' - never 'ready' again -
// otherwise a finalizePost retry after an unknown-outcome failure would re-run
// the mutations and duplicate the post. The only exception: when finalizePost's
// mutation is idempotent (like setting a thumbnail), returning 'ready' again is
// allowed, since re-running it cannot duplicate anything.
export type PendingCheckResponse =
  | { status: 'pending'; pendingData: any }
  | { status: 'ready'; pendingData: any }
  | { status: 'completed'; postId: string; releaseURL: string; note?: string };

export type PostDetails<T = any> = {
  id: string;
  message: string;
  settings: T;
  media?: MediaContent[];
  poll?: PollDetails;
};

export type PollDetails = {
  options: string[]; // Array of poll options
  duration: number; // Duration in hours for which the poll will be active
};

export type MediaContent = {
  type: 'image' | 'video'; // Type of the media content
  path: string;
  alt?: string;
  thumbnail?: string;
  thumbnailTimestamp?: number;
};

export type FetchPageInformationResult = {
  id: string;
  name: string;
  access_token: string;
  picture: string;
  username: string;
};

export interface SocialProvider
  extends IAuthenticator,
    ISocialMediaIntegration {
  identifier: string;
  refreshWait?: boolean;
  // A token rejected by finalizePost means its mutation did not run (it makes
  // one mutating call): the post activity then refreshes the token and repeats
  // finalizePost itself. Without it the workflow refreshes and goes back to
  // checkPostStatus, which for an arm -> confirm -> publish provider finds the
  // confirmed attempt and stops with a false "may have already published".
  // Never set it when finalizePost can throw RefreshToken after a mutation
  // that cannot be repeated.
  refreshRepeat?: boolean;
  convertToJPEG?: boolean;
  stripLinks?: (settings?: any) => boolean;
  // posts without media publish settings.url as a link preview card, so the
  // organization's automatic link preview fills it from the post text
  autoLinkPreview?: boolean;
  // the link a post without autoLinkPreview still publishes as a card
  linkPreviewUrl?: (settings?: any) => string | undefined;
  refreshCron?: boolean;
  // The token is never refreshed before an analytics / missing call: it
  // cannot be refreshed and does not expire on its stored expiration date,
  // or those calls don't use it
  noRefreshBeforeCall?: boolean;
  refreshErrorMessage?(err: any): string | undefined;
  dto?: any;
  maxLength: (additionalSettings?: any, settings?: any) => number;
  checkValidity(
    posts: Array<{ path: string; thumbnail?: string; alt?: string }[]>,
    settings: any,
    additionalSettings: any[]
  ): Promise<string | true>;
  checkPostStatus(
    accessToken: string,
    pendingData: any,
    integration: Integration
  ): Promise<PendingCheckResponse>;
  migrationMatch(
    auth: Pick<AuthTokenDetails, 'id' | 'username'>,
    integration: Omit<Integration, 'token' | 'refreshToken'>
  ): boolean;
  finalizePost(
    accessToken: string,
    pendingData: any,
    integration: Integration
  ): Promise<PendingCheckResponse>;
  isWeb3?: boolean;
  isChromeExtension?: boolean;
  extensionCookies?: { name: string; domain: string }[];
  editor: 'none' | 'normal' | 'markdown' | 'html';
  inlineImages?: (settings?: any) => boolean;
  customFields?: () => Promise<
    {
      key: string;
      label: string;
      defaultValue?: string;
      validation: string;
      // 'select' renderuje liste wyboru i wymaga podania `options`.
      type: 'text' | 'password' | 'select';
      hint?: string;
      options?: { value: string; label: string }[];
    }[]
  >;
  name: string;
  toolTip?: string;
  oneTimeToken?: boolean;
  isBetweenSteps: boolean;
  // several pages of one login can be picked at once, each saved as a channel
  multiAdd?: boolean;
  pageRequiredToPost?: boolean;
  isPageId?: (internalId: string) => boolean;
  scopes: string[];
  // Asked for at connect only when automations are on (see requestedScopes),
  // never required: a connect without them still works
  optionalScopes?: string[];
  // What a channel connected without a feature's scopes misses: it keeps
  // working and is offered a reconnect (see IntegrationService.missingFeatures)
  features?: ProviderFeature[];
  externalUrl?: (
    url: string
  ) => Promise<{ client_id: string; client_secret: string }>;
  mention?: (
    token: string,
    data: { query: string },
    id: string,
    integration: Integration
  ) => Promise<
    | { id: string; label: string; image: string; doNotCache?: boolean }[]
    | { none: true }
  >;
  mentionFormat?(idOrHandle: string, name: string): string;
  fetchPageInformation?(
    accessToken: string,
    data: any
  ): Promise<FetchPageInformationResult>;
  // Automations: the platform webhooks of comments and messages
  grantedScopes?(integration: Integration): Promise<string[] | undefined>; // The permissions the channel's token has now, asked from the platform: fills them for channels connected before they were saved
  automationWebhookGroup?: string; // Providers with the same group share one webhook callback and take each other's deliveries, so they must read the same payload format (Meta apps have a single Instagram callback for Facebook Login and Instagram Login)
  automationVerification?(
    request: AutomationWebhookRequest
  ): Promise<string | boolean>; // GET: the challenge to answer or false, POST: whether the signature is valid
  automationEvents?(payload: any): AutomationEvent[]; // Every comment and message of one webhook delivery
  subscribeToAutomations?(integration: Integration): Promise<void>; // Without it the platform sends no webhook for this channel
  automationCommentExists?(
    integration: Integration,
    comment: AutomationComment
  ): Promise<boolean>; // Asked before answering: the comment is still there, from that person, on that post and recent. A forged or replayed webhook is never answered
}

export interface AutomationWebhookRequest {
  method: string;
  query: Record<string, any>;
  headers: Record<string, any>;
  body?: any;
  rawBody?: Buffer;
}

export type AutomationEvent =
  | {
      type: 'comment';
      accountId: string; // The channel's internalId
      postIds: string[]; // The releaseIds the commented post can be stored with
      commentId: string;
      senderId: string;
      senderName?: string;
      text: string;
    }
  | {
      type: 'message';
      accountId: string;
      senderId: string;
      text: string;
    };

export interface AutomationComment {
  id: string;
  postId: string;
  senderId: string;
}
