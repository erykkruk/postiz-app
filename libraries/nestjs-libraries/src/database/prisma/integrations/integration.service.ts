import {
  forwardRef,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import { IntegrationRepository } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.repository';
import { InboxRepository } from '@gitroom/nestjs-libraries/database/prisma/integrations/inbox.repository';
import { PostStatsRepository } from '@gitroom/nestjs-libraries/database/prisma/integrations/post-stats.repository';
import {
  COMMENT_COUNTS_TIMEOUT_MS,
  COMMENTED_POSTS_AT_ONCE,
  COMMENTED_POSTS_LOCK_S,
  COMMENTED_POSTS_PAUSE_MS,
  COMMENTED_POSTS_TIMEOUT_MS,
  countsToSave,
  LIVE_CONVERSATION_DAYS,
  PostRead,
  postsToRead,
  PostToRead,
  RECENT_COMMENTS_LIMIT,
  shouldStop,
} from '@gitroom/nestjs-libraries/database/prisma/integrations/inbox.commented-posts';
import {
  findPostPreview,
  indexPostPreviews,
  releaseIdCandidates,
} from '@gitroom/nestjs-libraries/database/prisma/integrations/inbox.post-preview';
import {
  buildDigest,
  InboxActivity,
  normalizeEmails,
  selectNotifiable,
} from '@gitroom/nestjs-libraries/database/prisma/integrations/inbox.notification';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import {
  AnalyticsData,
  AuthTokenDetails,
  SocialComment,
  SocialConversation,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { Integration, Organization } from '@prisma/client';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import dayjs from 'dayjs';
import { timer } from '@gitroom/helpers/utils/timer';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { automationsEnabled } from '@gitroom/helpers/utils/automations.enabled';
import {
  NotEnoughScopes,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { IntegrationTimeDto } from '@gitroom/nestjs-libraries/dtos/integrations/integration.time.dto';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { PlugDto } from '@gitroom/nestjs-libraries/dtos/plugs/plug.dto';
import { chunk, difference, uniq, uniqBy } from 'lodash';
import utc from 'dayjs/plugin/utc';
import { AutopostRepository } from '@gitroom/nestjs-libraries/database/prisma/autopost/autopost.repository';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { tokenNeedsRefresh } from '@gitroom/nestjs-libraries/database/prisma/integrations/token.expiry';
import { TemporalService } from 'nestjs-temporal-core';
import { randomBytes } from 'crypto';
import { ApplicationFailure } from '@temporalio/common';
import {
  EncryptionService,
  integrationEncryptedFields,
} from '@gitroom/nestjs-libraries/services/encryption.service';

dayjs.extend(utc);

@Injectable()
export class IntegrationService {
  private storage = UploadFactory.createStorage();
  constructor(
    private _integrationRepository: IntegrationRepository,
    private _autopostsRepository: AutopostRepository,
    private _integrationManager: IntegrationManager,
    private _notificationService: NotificationService,
    @Inject(forwardRef(() => RefreshIntegrationService))
    private _refreshIntegrationService: RefreshIntegrationService,
    private _temporalService: TemporalService,
    private _inboxRepository: InboxRepository,
    private _encryptionService: EncryptionService,
    private _postStatsRepository: PostStatsRepository
  ) {}

  async changeActiveCron(orgId: string) {
    const data = await this._autopostsRepository.getAutoposts(orgId);

    for (const item of data.filter((f) => f.active)) {
      try {
        await this._temporalService.terminateWorkflow(`autopost-${item.id}`);
      } catch (err) {}
    }

    return true;
  }

  getMentions(platform: string, q: string) {
    return this._integrationRepository.getMentions(platform, q);
  }

  insertMentions(
    platform: string,
    mentions: { name: string; username: string; image: string }[]
  ) {
    return this._integrationRepository.insertMentions(platform, mentions);
  }

  async setTimes(
    orgId: string,
    integrationId: string,
    times: IntegrationTimeDto
  ) {
    return this._integrationRepository.setTimes(orgId, integrationId, times);
  }

  updateProviderSettings(org: string, id: string, additionalSettings: string) {
    return this._integrationRepository.updateProviderSettings(
      org,
      id,
      additionalSettings
    );
  }

  checkPreviousConnections(org: string, id: string) {
    return this._integrationRepository.checkPreviousConnections(org, id);
  }

  async createOrUpdateIntegration(
    additionalSettings:
      | {
          title: string;
          description: string;
          type: 'checkbox' | 'text' | 'textarea';
          value: any;
          regex?: string;
        }[]
      | undefined,
    oneTimeToken: boolean,
    org: string,
    name: string,
    picture: string | undefined,
    type: 'article' | 'social',
    internalId: string,
    provider: string,
    token: string,
    refreshToken = '',
    expiresIn?: number,
    username?: string,
    isBetweenSteps = false,
    refresh?: string,
    timezone?: number,
    customInstanceDetails?: string,
    rootInternalId?: string,
    expectedRootInternalId?: string | null
  ) {
    const uploadedPicture = picture
      ? picture?.indexOf('imagedelivery.net') > -1
        ? picture
        : await this.storage.uploadSimple(picture).catch((err) => {
            console.log('Failed to upload profile picture:', picture, err);
            return undefined;
          })
      : undefined;

    return this._integrationRepository.createOrUpdateIntegration(
      additionalSettings,
      oneTimeToken,
      org,
      name,
      uploadedPicture,
      type,
      internalId,
      provider,
      token,
      refreshToken,
      expiresIn,
      username,
      isBetweenSteps,
      refresh,
      timezone,
      customInstanceDetails,
      rootInternalId,
      expectedRootInternalId
    );
  }

  saveScopes(org: string, id: string, scopes: string[]) {
    return this._integrationRepository.saveScopes(org, id, scopes);
  }

  // Channels connected before their permissions were saved: the platform is
  // asked what their token has, in the background and once a day at most per
  // channel, so a channel that already has a permission is not asked to
  // reconnect for it. Only when a feature needs them (automations).
  async fillMissingScopes(
    org: string,
    integrations: Pick<
      Integration,
      'id' | 'scopes' | 'providerIdentifier' | 'disabled' | 'refreshNeeded'
    >[]
  ) {
    if (!automationsEnabled()) {
      return;
    }

    for (const integration of integrations) {
      if (
        integration.scopes ||
        integration.disabled ||
        integration.refreshNeeded ||
        !this._integrationManager.getSocialIntegration(
          integration.providerIdentifier
        )?.grantedScopes
      ) {
        continue;
      }

      try {
        if (
          !(await ioRedis.set(
            `fill_scopes:${integration.id}`,
            '1',
            'EX',
            86400,
            'NX'
          ))
        ) {
          continue;
        }

        const full = await this._integrationRepository.getIntegrationById(
          org,
          integration.id
        );
        if (!full || full.scopes || full.deletedAt) {
          continue;
        }

        const scopes = await this._integrationManager.getSocialIntegration(
          full.providerIdentifier
        ).grantedScopes!(full);
        if (scopes?.length) {
          await this._integrationRepository.fillScopes(org, full.id, scopes);
        }
      } catch (err) {
        /** tried again tomorrow **/
      }
    }
  }

  // The permissions a channel has: the ones it was connected with, or for
  // channels connected before they were saved, the required ones (a connect
  // without them fails) except those a reconnect feature needs: these were
  // added after it was connected
  getGrantedScopes(integration: Pick<Integration, 'scopes' | 'providerIdentifier'>) {
    try {
      const scopes = JSON.parse(integration.scopes || 'null');
      if (Array.isArray(scopes)) {
        return scopes as string[];
      }
    } catch (err) {
      /** saved before **/
    }

    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    return (provider?.scopes || []).filter(
      (scope) =>
        !(provider?.features || []).some(
          (feature) =>
            feature.pages?.length && feature.scopes.includes(scope)
        )
    );
  }

  // A channel that works but would gain features from a reconnect
  reconnectSuggested(
    integration: Pick<
      Integration,
      | 'scopes'
      | 'providerIdentifier'
      | 'disabled'
      | 'refreshNeeded'
      | 'inBetweenSteps'
      | 'internalId'
      | 'rootInternalId'
    >
  ) {
    return (
      !integration.disabled &&
      !integration.refreshNeeded &&
      !this.needsPageSelection(
        integration,
        this._integrationManager.getSocialIntegration(
          integration.providerIdentifier
        )
      ) &&
      !!this.missingFeatures(integration).length
    );
  }

  // The features a reconnect would add to a channel
  missingFeatures(integration: Pick<Integration, 'scopes' | 'providerIdentifier'>) {
    const granted = this.getGrantedScopes(integration);
    return (
      this._integrationManager.getSocialIntegration(
        integration.providerIdentifier
      )?.features || []
    )
      .filter(
        (feature) =>
          feature.pages?.length &&
          !feature.scopes.every((s) => granted.includes(s))
      )
      .map(({ key, title, description, pages }) => ({
        key,
        title,
        description,
        pages,
      }));
  }

  updateIntegrationGroup(org: string, id: string, group: string) {
    return this._integrationRepository.updateIntegrationGroup(org, id, group);
  }

  updateOnCustomerName(org: string, id: string, name: string) {
    return this._integrationRepository.updateOnCustomerName(org, id, name);
  }

  getIntegrationsList(org: string) {
    return this._integrationRepository.getIntegrationsList(org);
  }

  getChannelHealth(org: string, includeDeleted = false) {
    return this._integrationRepository.getChannelHealth(org, includeDeleted);
  }

  // Only for providers that cannot post without a selected page: the channel
  // is still in between steps, or its internalId still equals the account id
  // because a token refresh flipped inBetweenSteps off
  needsPageSelection(
    integration: Pick<
      Integration,
      'inBetweenSteps' | 'internalId' | 'rootInternalId'
    >,
    provider: SocialProvider
  ) {
    return (
      !!provider?.pageRequiredToPost &&
      (integration.inBetweenSteps ||
        (!!integration.rootInternalId &&
          integration.internalId === integration.rootInternalId &&
          !provider.isPageId?.(integration.internalId)))
    );
  }

  getIntegrationForOrder(id: string, order: string, user: string, org: string) {
    return this._integrationRepository.getIntegrationForOrder(
      id,
      order,
      user,
      org
    );
  }

  updateCustomName(org: string, id: string, name: string) {
    return this._integrationRepository.updateCustomName(org, id, name);
  }

  updateNameAndUrl(id: string, name: string, url: string) {
    return this._integrationRepository.updateNameAndUrl(id, name, url);
  }

  getIntegrationById(org: string, id: string) {
    return this._integrationRepository.getIntegrationById(org, id);
  }

  getIntegrationByInternalId(org: string, internalId: string) {
    return this._integrationRepository.getIntegrationByInternalId(
      org,
      internalId
    );
  }

  async refreshToken(provider: SocialProvider, refresh: string) {
    try {
      const { refreshToken, accessToken, expiresIn } =
        await provider.refreshToken(refresh);

      if (!refreshToken || !accessToken || !expiresIn) {
        return false;
      }

      return { refreshToken, accessToken, expiresIn };
    } catch (e) {
      return false;
    }
  }

  async disconnectChannel(orgId: string, integration: Integration, err = '') {
    await this._integrationRepository.disconnectChannel(orgId, integration.id);
    await this.informAboutRefreshError(orgId, integration, err);
  }

  // A reconnect that came back from a different provider (MIGRATE_PROVIDERS):
  // match the disconnected channel by profile and move it to the new provider
  // in place, so scheduled posts, settings and customers survive. Throws the
  // same error as a mismatched reconnect when the migration is not configured
  // or the user connected a different account.
  async migrateIntegration(
    org: string,
    oldInternalId: string,
    newProvider: string,
    auth: { id: string; username: string }
  ) {
    const existing = await this._integrationRepository.getIntegrationByInternalId(
      org,
      oldInternalId
    );

    if (!existing) {
      throw new NotEnoughScopes(
        'Please refresh the channel that needs to be refreshed'
      );
    }

    if (
      this._integrationManager.getMigrationTarget(
        existing.providerIdentifier
      ) !== newProvider
    ) {
      throw new NotEnoughScopes(
        `Please connect the same account (@${existing.profile}) that needs to be refreshed`
      );
    }

    const oldProvider = this._integrationManager.getSocialIntegration(
      existing.providerIdentifier
    );

    if (!oldProvider.migrationMatch(auth, existing)) {
      throw new NotEnoughScopes(
        `Please connect the same account (@${existing.profile}) that needs to be refreshed`
      );
    }

    if (
      await this._integrationRepository.getIntegrationByInternalId(org, auth.id)
    ) {
      throw new NotEnoughScopes(
        'This account is already connected as another channel, please delete one of them first'
      );
    }

    return this._integrationRepository.migrateIntegration(
      org,
      existing.id,
      auth.id,
      newProvider,
      existing.rootInternalId === existing.internalId
        ? auth.id
        : existing.rootInternalId
    );
  }

  // A fresh connect of a migration target (MIGRATE_PROVIDERS) for an account
  // the org already has on the source provider: adopt that channel instead of
  // creating a confusing duplicate - the channel is migrated in place exactly
  // like a reconnect, and the follow-up upsert stores the fresh tokens. A no-op
  // when nothing matches, so a genuinely new account still creates a channel.
  async migrateIntegrationOnConnect(
    org: string,
    newProvider: string,
    auth: { id: string; username: string }
  ) {
    const sources = this._integrationManager.getMigrationSources(newProvider);
    if (
      !sources.length ||
      this._integrationManager.getSocialIntegration(newProvider).isBetweenSteps
    ) {
      return;
    }

    // the account already exists on the new provider: the normal upsert
    // updates it, nothing to adopt
    if (
      await this._integrationRepository.getIntegrationByInternalId(org, auth.id)
    ) {
      return;
    }

    const existing = (
      await this._integrationRepository.getIntegrationsList(org)
    ).find(
      (p) =>
        sources.includes(p.providerIdentifier) &&
        this._integrationManager
          .getSocialIntegration(p.providerIdentifier)
          .migrationMatch(auth, p)
    );

    if (!existing) {
      return;
    }

    return this._integrationRepository.migrateIntegration(
      org,
      existing.id,
      auth.id,
      newProvider,
      existing.rootInternalId === existing.internalId
        ? auth.id
        : existing.rootInternalId
    );
  }

  async informAboutRefreshError(
    orgId: string,
    integration: Integration,
    err = ''
  ) {
    await this._notificationService.inAppNotification(
      orgId,
      `Could not refresh your ${integration.providerIdentifier} channel`,
      `Could not refresh your ${integration.providerIdentifier} channel ${err}. Please go back to the system and connect it again ${process.env.FRONTEND_URL}/launches`,
      true,
      false,
      'info'
    );
  }

  async refreshNeeded(org: string, id: string) {
    return this._integrationRepository.refreshNeeded(org, id);
  }

  async setBetweenRefreshSteps(id: string) {
    return this._integrationRepository.setBetweenRefreshSteps(id);
  }

  async refreshTokens() {
    const integrations = await this._integrationRepository.needsToBeRefreshed();
    for (const integration of integrations) {
      const provider = this._integrationManager.getSocialIntegration(
        integration.providerIdentifier
      );

      const data = await this.refreshToken(provider, integration.refreshToken!);

      if (!data) {
        const flagged = await this._integrationRepository.refreshNeeded(
          integration.organizationId,
          integration.id
        );
        if (flagged) {
          await this.informAboutRefreshError(
            integration.organizationId,
            integration
          );
        }
        continue;
      }

      const { refreshToken, accessToken, expiresIn } = data;

      await this.createOrUpdateIntegration(
        undefined,
        // a root that is a page id (older channels) names no login: other
        // organizations' channels of that page can belong to other logins
        !!provider.oneTimeToken &&
          !provider.isPageId?.(integration.rootInternalId || ''),
        integration.organizationId,
        integration.name,
        undefined,
        'social',
        integration.internalId,
        integration.providerIdentifier,
        accessToken,
        refreshToken,
        expiresIn,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        // stored only if no reconnect moved the channel meanwhile
        integration.rootInternalId
      );
    }
  }

  async disableChannel(org: string, id: string) {
    return this._integrationRepository.disableChannel(org, id);
  }

  async enableChannel(org: string, totalChannels: number, id: string) {
    const integrations = (
      await this._integrationRepository.getIntegrationsList(org)
    ).filter((f) => !f.disabled);
    if (
      !!process.env.STRIPE_PUBLISHABLE_KEY &&
      integrations.length >= totalChannels
    ) {
      throw new Error('You have reached the maximum number of channels');
    }

    return this._integrationRepository.enableChannel(org, id);
  }

  async getPostsForChannel(org: string, id: string) {
    return this._integrationRepository.getPostsForChannel(org, id);
  }

  async deleteChannel(org: string, id: string) {
    return this._integrationRepository.deleteChannel(org, id);
  }

  async disableIntegrations(org: string, totalChannels: number) {
    return this._integrationRepository.disableIntegrations(org, totalChannels);
  }

  async enableAllIntegrations(org: string) {
    return this._integrationRepository.enableAllIntegrations(org);
  }

  async checkForDeletedOnceAndUpdate(org: string, page: string) {
    return this._integrationRepository.checkForDeletedOnceAndUpdate(org, page);
  }

  async saveProviderPage(org: string, id: string, data: any) {
    const getIntegration = await this._integrationRepository.getIntegrationById(
      org,
      id
    );
    if (!getIntegration) {
      throw new HttpException('Integration not found', HttpStatus.NOT_FOUND);
    }
    const provider = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );

    if (
      !getIntegration.inBetweenSteps &&
      !this.needsPageSelection(getIntegration, provider)
    ) {
      throw new HttpException('Invalid request', HttpStatus.BAD_REQUEST);
    }

    if (!provider.fetchPageInformation) {
      throw new HttpException(
        'Provider does not support page selection',
        HttpStatus.BAD_REQUEST
      );
    }

    const getIntegrationInformation = await provider.fetchPageInformation(
      getIntegration.token,
      data
    );

    // a page the login cannot read comes back without an id
    if (!getIntegrationInformation?.id) {
      throw new HttpException(
        'This page could not be loaded, please try again',
        HttpStatus.BAD_REQUEST
      );
    }

    await this.checkForDeletedOnceAndUpdate(
      org,
      String(getIntegrationInformation.id)
    );

    // The account is already a channel of another provider (the other login
    // of the same platform): updateIntegration only takes over a channel of
    // the same provider, the save would fail on the unique account id
    const connected =
      await this._integrationRepository.getIntegrationByInternalId(
        org,
        String(getIntegrationInformation.id)
      );
    if (
      connected &&
      connected.id !== id &&
      connected.providerIdentifier !== getIntegration.providerIdentifier
    ) {
      throw new HttpException(
        'This account is already connected as another channel, please delete one of them first',
        HttpStatus.BAD_REQUEST
      );
    }

    const saved = await this._integrationRepository.updateIntegration(
      id,
      {
        picture: getIntegrationInformation.picture,
        internalId: String(getIntegrationInformation.id),
        organizationId: org,
        name: getIntegrationInformation.name,
        inBetweenSteps: false,
        token: getIntegrationInformation.access_token,
        profile: getIntegrationInformation.username,
      },
      getIntegration
    );

    if (!saved) {
      throw new HttpException('Invalid request', HttpStatus.BAD_REQUEST);
    }

    return { success: true };
  }

  // --- Inbox: komentarze i wiadomosci ---

  /**
   * Hard timeout for a single channel. Without it the tab hangs forever:
   * SocialAbstract.fetch retries failed calls with a backoff, so one channel
   * without the right permission can take minutes instead of failing fast.
   */
  withTimeout<T>(promise: Promise<T>, ms: number, label: string) {
    return Promise.race([
      promise,
      new Promise<T>((_, reject) =>
        setTimeout(() => reject(new Error(`TIMEOUT: ${label}`)), ms)
      ),
    ]);
  }

  /** Channel token, refreshed when it ends soon. Null means the channel must be reconnected. */
  async freshToken(org: Organization, integration: any) {
    // Since v2.26 getIntegrationsList omits token and refreshToken, so a row
    // from the list has none and every inbox sync ended as RELOGIN. Load the
    // full, decrypted row whenever the token is missing.
    if (integration?.id && !integration.token) {
      integration = await this._integrationRepository.getIntegrationById(
        org.id,
        integration.id
      );
    }
    if (!integration?.token) {
      return null;
    }
    if (!tokenNeedsRefresh(integration.tokenExpiration)) {
      return integration.token;
    }
    const data = await this._refreshIntegrationService.refresh(integration);
    // refresh returns false when the channel has to be reconnected.
    if (!data || typeof data === 'boolean' || !data.accessToken) {
      return null;
    }
    return data.accessToken;
  }

  /** Ukrywa albo odkrywa komentarz. Lagodniejsze od usuniecia. */
  async moderateComment(
    org: Organization,
    id: string,
    commentId: string,
    action: 'hide' | 'unhide' | 'delete'
  ) {
    const integration = await this.getIntegrationById(org.id, id);
    if (!integration) {
      throw new Error('Invalid integration');
    }
    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    const token = await this.freshToken(org, integration);
    if (!token) {
      throw new Error('RELOGIN');
    }

    if (action === 'delete') {
      if (!provider?.deleteComment) {
        throw new Error('Provider does not support deleting comments');
      }
      return provider.deleteComment(commentId, token);
    }

    if (!provider?.hideComment) {
      throw new Error('Provider does not support hiding comments');
    }
    return provider.hideComment(commentId, action === 'hide', token);
  }

  /**
   * Fetches one channel from the platform and stores the result locally.
   * Called by the cron, never by the view - the view reads ready rows from the database.
   */
  async syncChannel(
    org: string,
    integration: any,
    kind: 'comment' | 'conversation'
  ): Promise<InboxActivity[]> {
    const activity = (
      fresh: Array<{
        authorName?: string;
        content: string;
        happenedAt: Date;
        isOwn?: boolean;
        payload?: any;
      }>
    ): InboxActivity[] =>
      fresh.map((item) => {
        const messages = item.payload?.messages || [];
        return {
          kind,
          channel: integration.name,
          provider: integration.providerIdentifier,
          authorName: item.authorName,
          content: item.content,
          happenedAt: item.happenedAt,
          isOwn: item.isOwn,
          lastFromUs:
            kind === 'conversation' && messages.length
              ? !!messages[messages.length - 1].isFromUs
              : false,
        };
      });

    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      const token = await this.freshToken({ id: org } as any, integration);
      if (!token) {
        await this._inboxRepository.saveSync(
          org,
          integration.id,
          kind,
          'RELOGIN'
        );
        return [];
      }

      let fresh: Parameters<typeof activity>[0] = [];

      if (kind === 'comment') {
        if (!provider?.recentComments) return [];

        const all = await this._integrationRepository.getIntegrationsList(org);
        const ownIds = new Set(
          all.map((i: any) => String(i.internalId)).filter(Boolean)
        );
        const ownHandles = new Set(
          all
            .map((i: any) =>
              String(i.profile || '').replace(/^@/, '').toLowerCase()
            )
            .filter(Boolean)
        );

        const comments = await this.withTimeout(
          provider.recentComments(integration.internalId, token, {
            limit: RECENT_COMMENTS_LIMIT,
          }),
          90000,
          integration.name
        );

        const save = (items: SocialComment[]) =>
          this._inboxRepository.upsertMany(
            org,
            integration.id,
            kind,
            items.map((c) => ({
              externalId: c.id,
              authorName: c.authorName,
              authorId: c.authorId,
              content: c.message || '',
              permalink: c.permalink,
              parentId: c.parentId,
              postId: c.postId,
              postText: c.postText,
              postUrl: c.postUrl,
              happenedAt: new Date(c.createdAt),
              isOwn:
                !!(c.authorId && ownIds.has(String(c.authorId))) ||
                !!(
                  c.authorName &&
                  ownHandles.has(c.authorName.replace(/^@/, '').toLowerCase())
                ),
            }))
          );

        fresh = [
          ...(await save(comments)),
          ...(await this.syncCommentedPosts(
            integration,
            provider,
            token,
            comments,
            save
          )),
        ];
      } else {
        if (!provider?.conversations) return [];

        const conversations = await this.withTimeout(
          provider.conversations(integration.internalId, token, { limit: 25 }),
          90000,
          integration.name
        );

        fresh = await this._inboxRepository.upsertMany(
          org,
          integration.id,
          kind,
          conversations.map((conv) => {
            const last = conv.messages[conv.messages.length - 1];
            return {
              externalId: conv.id,
              authorName: conv.participantName,
              authorId: conv.participantId,
              content: last ? last.text : '',
              // The whole thread goes into the payload so the panel can render it
              // without hitting the platform again.
              payload: conv as any,
              happenedAt: new Date(conv.updatedAt),
              isOwn: false,
            };
          })
        );
      }

      await this._inboxRepository.saveSync(org, integration.id, kind);
      return activity(fresh);
    } catch (err: any) {
      await this._inboxRepository.saveSync(
        org,
        integration.id,
        kind,
        this.describeError(err)
      );
      return [];
    }
  }

  /**
   * Comments recentComments does not reach: under promoted creatives, which a
   * profile never lists, and under posts older than its newest few. A post is
   * read when somebody commented under it lately, or when its comment count,
   * kept by the statistics sync, has moved since the last time.
   *
   * Never throws: a failure here is not a failure of the channel, and whatever
   * was not read waits for the next run.
   */
  private async syncCommentedPosts(
    integration: any,
    provider: SocialProvider,
    token: string,
    justRead: SocialComment[],
    save: (
      comments: SocialComment[]
    ) => ReturnType<InboxRepository['upsertMany']>
  ) {
    const fresh: Awaited<ReturnType<typeof save>> = [];
    if (!provider.comments || !provider.postSummary) {
      return fresh;
    }

    const key = `inbox:comment-counts:${integration.id}`;
    const deadline = Date.now() + COMMENTED_POSTS_TIMEOUT_MS;
    // Without Redis its commands wait for a connection instead of failing.
    const redis = <T>(command: Promise<T>) =>
      this.withTimeout(command, COMMENT_COUNTS_TIMEOUT_MS, key);

    // What recentComments returns: each comment with the post it sits under.
    const read = async ({ postId, summary }: PostToRead) => {
      const post =
        summary ||
        (await provider.postSummary!(integration.internalId, postId, token));
      const comments = await provider.comments!(
        integration.internalId,
        post.postId,
        token
      );
      return comments.map((c) => ({ ...c, ...post }));
    };

    try {
      const due = postsToRead({
        posts: await this._postStatsRepository.commentedPosts(integration.id),
        conversations: await this._inboxRepository.liveConversations(
          integration.id,
          dayjs().subtract(LIVE_CONVERSATION_DAYS, 'day').toDate()
        ),
        counts: await redis(ioRedis.hgetall(key)),
        justRead,
        // Every answer from the panel syncs its channel: the conversation has to
        // come back each time, a share of the backlog only once in a while.
        liveOnly: !(await redis(
          ioRedis.set(`${key}:lock`, '1', 'EX', COMMENTED_POSTS_LOCK_S, 'NX')
        )),
      });

      for (const batch of chunk(due, COMMENTED_POSTS_AT_ONCE)) {
        const left = deadline - Date.now();
        if (left <= 0) {
          break;
        }

        const reads = await Promise.all(
          batch.map(async (post): Promise<PostRead> => {
            try {
              const comments = await this.withTimeout(
                read(post),
                left,
                integration.name
              );
              fresh.push(...(await save(comments)));
              return { post, result: 'read' };
            } catch (err: any) {
              console.error(
                `Inbox: comments of post ${post.postId} not read:`,
                this.describeError(err?.details?.[0] ?? err)
              );
              return {
                post,
                result: provider.isPostGone?.(err) ? 'gone' : 'failed',
              };
            }
          })
        );

        await redis(ioRedis.hset(key, countsToSave(reads)));
        if (shouldStop(reads)) {
          break;
        }
        await timer(COMMENTED_POSTS_PAUSE_MS);
      }
    } catch (err: any) {
      console.error(
        `Inbox: older and promoted posts of ${integration.name} not read:`,
        this.describeError(err)
      );
    }

    // A promoted reel has two rows in the statistics, both with its comments.
    return uniqBy(fresh, 'externalId');
  }

  /** Syncs every channel of an organization, in parallel. */
  async syncOrganization(org: string, kind: 'comment' | 'conversation') {
    const integrations = await this._integrationRepository.getIntegrationsList(
      org
    );
    const fresh = await Promise.all(
      integrations
        .filter((i: any) => i.type === 'social' && !i.disabled)
        .map((i: any) => this.syncChannel(org, i, kind))
    );
    return fresh.flat();
  }

  /**
   * Emails one digest of new comments and messages to the addresses set in
   * Settings > Inbox notifications. A failed email never fails the sync.
   */
  async notifyInboxActivity(org: string, items: InboxActivity[]) {
    try {
      const notifiable = selectNotifiable(items);
      if (!notifiable.length) {
        return;
      }
      const emails = normalizeEmails(
        await this._inboxRepository.notifyEmails(org)
      );
      if (!emails.length) {
        return;
      }
      const onlyMessages = notifiable.every((i) => i.kind === 'conversation');
      const { subject, html } = buildDigest(
        notifiable,
        `${process.env.FRONTEND_URL}/${onlyMessages ? 'messages' : 'comments'}`
      );
      for (const email of emails) {
        await this._notificationService.sendEmail(email, subject, html);
      }
    } catch (err: any) {
      console.error('Inbox notification email failed:', err?.message);
    }
  }

  /**
   * Fetches one channel again after an answer went out, so our reply shows up
   * right away instead of after the hourly run. Never throws: syncChannel keeps
   * its own errors.
   */
  async syncAfterReply(
    org: Organization,
    id: string,
    kind: 'comment' | 'conversation'
  ) {
    const integration = await this.getIntegrationById(org.id, id);
    if (integration) {
      await this.syncChannel(org.id, integration, kind);
    }
  }

  /** Dane do panelu, prosto z bazy - bez ani jednego wywolania do platformy. */
  async getInboxFromDb(
    org: Organization,
    kind: 'comment' | 'conversation',
    forTeamPanel = false
  ) {
    const [items, syncs] = await Promise.all([
      forTeamPanel
        ? this._inboxRepository.listForPanel(org.id, kind)
        : this._inboxRepository.list(org.id, kind),
      this._inboxRepository.syncState(org.id),
    ]);

    const previews =
      kind === 'comment'
        ? indexPostPreviews(
            await this._inboxRepository.publishedPosts(
              org.id,
              uniq(
                items.flatMap((i: any) =>
                  releaseIdCandidates(i.postId, i.postUrl)
                )
              )
            )
          )
        : new Map();

    return {
      items: items.map((i: any) => ({
        postPreview:
          kind === 'comment'
            ? findPostPreview(previews, i.integrationId, i.postId, i.postUrl)
            : undefined,
        id: i.externalId,
        integrationId: i.integrationId,
        authorName: i.authorName,
        message: i.content,
        permalink: i.permalink,
        parentId: i.parentId,
        postText: i.postText,
        postUrl: i.postUrl,
        createdAt: i.happenedAt,
        isRead: i.isRead,
        isOwn: i.isOwn,
        conversation: i.payload || undefined,
      })),
      sync: syncs.map((sy: any) => ({
        integrationId: sy.integrationId,
        kind: sy.kind,
        lastSyncAt: sy.lastSyncAt,
        lastError: sy.lastError,
      })),
    };
  }

  /**
   * Comments under one publication, arranged into threads.
   *
   * Replies come back from the platforms flat, each carrying the id of the
   * comment it answers, so the nesting is rebuilt here rather than in the view.
   * A reply whose parent we never fetched is kept at the top level: dropping it
   * would hide a real comment just because its neighbour is missing.
   */
  async getPostComments(
    org: Organization,
    integrationId: string,
    postId: string
  ) {
    const rows = await this._inboxRepository.commentsForPost(
      org.id,
      integrationId,
      postId
    );

    const shape = (row: any) => ({
      id: row.externalId,
      authorName: row.authorName,
      message: row.content,
      permalink: row.permalink,
      createdAt: row.happenedAt,
      isOwn: row.isOwn,
      parentId: row.parentId as string | null,
      replies: [] as any[],
    });

    const byId = new Map<string, any>();
    for (const row of rows) {
      byId.set(row.externalId, shape(row));
    }

    const roots: any[] = [];
    for (const item of byId.values()) {
      const parent = item.parentId ? byId.get(item.parentId) : undefined;
      if (parent) {
        parent.replies.push(item);
      } else {
        roots.push(item);
      }
    }

    return {
      total: rows.length,
      items: roots,
    };
  }

  /** Channel list for the inbox panel. Fast - it never calls the platforms. */
  async getInboxChannels(org: Organization) {
    const integrations = await this._integrationRepository.getIntegrationsList(
      org.id
    );

    return integrations
      .filter((i: any) => i.type === 'social' && !i.disabled)
      .map((i: any) => {
        const provider = this._integrationManager.getSocialIntegration(
          i.providerIdentifier
        );
        return {
          id: i.id,
          name: i.name,
          picture: i.picture,
          provider: i.providerIdentifier,
          profile: i.profile,
          // The id on the platform: a page without a handle has no other link.
          internalId: i.internalId,
          // The customer relation is already loaded by getIntegrationsList -
          // the panel groups channels by it the same way the calendar menu does.
          customer: i.customer ? { id: i.customer.id, name: i.customer.name } : null,
          supportsComments: !!provider?.recentComments,
          supportsChats: !!provider?.conversations,
          supportsHide: !!provider?.hideComment,
          supportsDelete: !!provider?.deleteComment,
          supportsThreadReply: !!provider?.replyToThread,
        };
      });
  }

  // --- Oznaczenia "przeczytane" ---
  // Kept in Redis rather than the database: no Prisma migration needed in production,
  // a przezywa restarty, bo Redis ma wlasny wolumen. Zbior per organizacja,
  // so the whole team sees the same read state, not just one browser.
  private readKey(org: string) {
    return `inbox:read:${org}`;
  }

  async getReadItems(org: Organization): Promise<string[]> {
    try {
      return await ioRedis.smembers(this.readKey(org.id));
    } catch {
      return [];
    }
  }

  async markRead(org: Organization, ids: string[], read: boolean) {
    if (!ids?.length) {
      return { success: true };
    }
    try {
      if (read) {
        await ioRedis.sadd(this.readKey(org.id), ...ids);
        // Without an expiry the set grows forever; 90 days is far longer than
        // the window in which anyone comes back to an old comment.
        await ioRedis.expire(this.readKey(org.id), 60 * 60 * 24 * 90);
      } else {
        await ioRedis.srem(this.readKey(org.id), ...ids);
      }
    } catch {
      // a Redis outage must not block replying
    }
    // Written to the database as well - Redis is fast, but the database is the
    // source of truth that survives restarts and is shared by the whole team.
    try {
      await this._inboxRepository.markRead(org.id, ids, read);
    } catch {
      // a missing row must not block marking as read
    }

    return { success: true };
  }

  /** Czytelny opis bledu. Providery rzucaja rozne ksztalty: Error, obiekt
   *  Graph API, czasem goly string - bez tego w UI ladowalo "[object Object]". */
  describeError(err: any): string {
    if (!err) return 'Unknown error';
    if (typeof err === 'string') {
      // SocialAbstract wraps the platform response in {identifier, json},
      // gdzie json to zserializowany blad Graph API - rozpakowujemy go,
      // so the UI never renders raw JSON.
      const nested = this.unwrapPlatformError(err);
      if (nested) return nested;
      return err.slice(0, 200);
    }

    if (typeof err.json === 'string') {
      const nested = this.unwrapPlatformError(err.json);
      if (nested) return nested;
    }

    const direct = err.message || err.error?.message || err.body?.error?.message;
    if (typeof direct === 'string' && direct) {
      const nested = this.unwrapPlatformError(direct);
      return (nested || direct).slice(0, 200);
    }

    try {
      return JSON.stringify(err).slice(0, 200);
    } catch {
      return 'Unknown error';
    }
  }

  /** Wyciaga error.message z zagniezdzonego JSON-a platformy. */
  private unwrapPlatformError(text: string): string | null {
    if (!text.includes('{')) return null;
    try {
      let parsed: any = JSON.parse(text.slice(text.indexOf('{')));
      if (typeof parsed?.json === 'string') {
        parsed = JSON.parse(parsed.json);
      }
      const message = parsed?.error?.message || parsed?.message;
      return typeof message === 'string' ? message.slice(0, 200) : null;
    } catch {
      return null;
    }
  }

  /**
   * Returns the cached result when it is still fresh.
   *
   * The inbox hits the platforms on every visit to the tab, and the Graph API
   * can take over ten seconds per channel. The cache makes the view appear
   * immediately while fresh data is fetched in the background.
   */
  private inboxCacheKey(org: string, id: string, kind: string) {
    return `inbox:${org}:${id}:${kind}`;
  }

  private async readInboxCache(org: string, id: string, kind: string) {
    try {
      const raw = await ioRedis.get(this.inboxCacheKey(org, id, kind));
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  private async writeInboxCache(
    org: string,
    id: string,
    kind: string,
    value: any
  ) {
    try {
      // 10 minutes: longer than a typical browsing session, shorter than the gap
      // between publications, so new comments are picked up anyway.
      await ioRedis.set(
        this.inboxCacheKey(org, id, kind),
        JSON.stringify(value),
        'EX',
        600
      );
    } catch {
      // a cache miss must not break the response
    }
  }

  /** Comments for a SINGLE channel. The frontend queries channels separately so
   *  one slow channel cannot block the whole view and results appear gradually.
   *  `force` pomija cache (przycisk odswiezania). */
  async getChannelComments(org: Organization, id: string, force = false) {
    const integration = await this.getIntegrationById(org.id, id);
    if (!integration) {
      throw new Error('Invalid integration');
    }

    const integrations = await this._integrationRepository.getIntegrationsList(
      org.id
    );
    const ownIds = new Set(
      integrations.map((i: any) => String(i.internalId)).filter(Boolean)
    );
    const ownHandles = new Set(
      integrations
        .map((i: any) => String(i.profile || '').replace(/^@/, '').toLowerCase())
        .filter(Boolean)
    );

    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    if (!provider?.recentComments) {
      return { comments: [] as SocialComment[] };
    }

    if (!force) {
      const cached = await this.readInboxCache(org.id, id, 'comments');
      if (cached) {
        return { ...cached, cached: true };
      }
    }

    const token = await this.freshToken(org, integration);
    if (!token) {
      return { error: 'RELOGIN', comments: [] as SocialComment[] };
    }

    try {
      const comments = await this.withTimeout(
        provider.recentComments(integration.internalId, token, { limit: 6 }),
        50000,
        integration.name
      );
      const result = {
        comments: comments.filter(
          (c) =>
            !(c.authorId && ownIds.has(String(c.authorId))) &&
            !(
              c.authorName &&
              ownHandles.has(c.authorName.replace(/^@/, '').toLowerCase())
            )
        ),
      };
      await this.writeInboxCache(org.id, id, 'comments', result);
      return result;
    } catch (err: any) {
      return { error: this.describeError(err), comments: [] };
    }
  }

  /** Conversations for a SINGLE channel. `force` bypasses the cache. */
  async getChannelConversations(org: Organization, id: string, force = false) {
    const integration = await this.getIntegrationById(org.id, id);
    if (!integration) {
      throw new Error('Invalid integration');
    }
    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    if (!provider?.conversations) {
      return { conversations: [] as SocialConversation[] };
    }

    if (!force) {
      const cached = await this.readInboxCache(org.id, id, 'chats');
      if (cached) {
        return { ...cached, cached: true };
      }
    }

    const token = await this.freshToken(org, integration);
    if (!token) {
      return { error: 'RELOGIN', conversations: [] as SocialConversation[] };
    }
    try {
      const conversations = await this.withTimeout(
        provider.conversations(integration.internalId, token, { limit: 25 }),
        50000,
        integration.name
      );
      const result = { conversations };
      await this.writeInboxCache(org.id, id, 'chats', result);
      return result;
    } catch (err: any) {
      return {
        error: this.describeError(err),
        conversations: [],
      };
    }
  }

  /**
   * Collects comments from every channel of an organization.
   *
   * Comments written by our own channels (for example the first comment with a
   * link that Postiz adds when publishing) are filtered out - the inbox is for
   * things that still need a reply.
   */
  async getInboxComments(org: Organization) {
    const integrations = await this._integrationRepository.getIntegrationsList(
      org.id
    );

    const ownIds = new Set(
      integrations.map((i: any) => String(i.internalId)).filter(Boolean)
    );
    const ownHandles = new Set(
      integrations
        .map((i: any) => String(i.profile || '').replace(/^@/, '').toLowerCase())
        .filter(Boolean)
    );

    // Channels are queried in parallel - sequentially, 13 channels took minutes
    // i zakladka wisiala na "Wczytuje...".
    const usable = integrations.filter(
      (i: any) =>
        i.type === 'social' &&
        !i.disabled &&
        this._integrationManager.getSocialIntegration(i.providerIdentifier)
          ?.recentComments
    );

    return Promise.all(
      usable.map(async (integration: any) => {
        const base = {
          channel: integration.name,
          channelId: integration.id,
          picture: integration.picture,
          provider: integration.providerIdentifier,
        };

        try {
          const token = await this.freshToken(org, integration);
          if (!token) {
            return { ...base, error: 'RELOGIN', comments: [] };
          }

          const provider = this._integrationManager.getSocialIntegration(
            integration.providerIdentifier
          );

          const comments = await this.withTimeout(
            provider.recentComments!(integration.internalId, token, {
              limit: 8,
            }),
            25000,
            integration.name
          );

          return {
            ...base,
            comments: comments.filter(
              (c) =>
                !(c.authorId && ownIds.has(String(c.authorId))) &&
                !(
                  c.authorName &&
                  ownHandles.has(c.authorName.replace(/^@/, '').toLowerCase())
                )
            ),
          };
        } catch (err: any) {
          return {
            ...base,
            error: this.describeError(err),
            comments: [],
          };
        }
      })
    );
  }

  async replyToComment(
    org: Organization,
    id: string,
    commentId: string,
    message: string
  ) {
    const integration = await this.getIntegrationById(org.id, id);
    if (!integration) {
      throw new Error('Invalid integration');
    }
    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    if (!provider?.reply) {
      throw new Error('Provider does not support replies');
    }
    const token = await this.freshToken(org, integration);
    if (!token) {
      throw new HttpException('RELOGIN', HttpStatus.BAD_REQUEST);
    }
    return this.readable(() =>
      provider.reply!(integration.internalId, commentId, message, token)
    );
  }

  /**
   * Runs a write the person triggered by hand and turns a platform refusal
   * (rate limit, locked thread) into a 400 with a readable message, so the
   * panel can say why instead of a bare "Action failed".
   */
  private async readable<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (err: any) {
      if (err instanceof HttpException) {
        throw err;
      }
      throw new HttpException(this.describeError(err), HttpStatus.BAD_REQUEST);
    }
  }

  private async threadChannel(org: Organization, id: string) {
    const integration = await this.getIntegrationById(org.id, id);
    if (!integration || integration.disabled) {
      throw new HttpException('Invalid integration', HttpStatus.BAD_REQUEST);
    }
    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    if (!provider?.threadPreview || !provider?.replyToThread) {
      throw new HttpException(
        'This channel does not support replies to threads',
        HttpStatus.BAD_REQUEST
      );
    }
    const token = await this.freshToken(org, integration);
    if (!token) {
      throw new HttpException('RELOGIN', HttpStatus.BAD_REQUEST);
    }
    return { provider, token };
  }

  /** What a pasted thread link points at, read before a manual reply. */
  async previewThread(org: Organization, id: string, url: string) {
    const { provider, token } = await this.threadChannel(org, id);
    return this.readable(() => provider.threadPreview!(token, url));
  }

  /**
   * Manual reply in someone else's thread. Only ever called from the panel
   * after the person confirmed the exact text; there is deliberately no
   * scheduled, bulk or public API path to it.
   */
  async replyToThread(
    org: Organization,
    id: string,
    url: string,
    message: string,
    confirmed: boolean
  ) {
    if (confirmed !== true) {
      throw new HttpException(
        'The reply must be confirmed by a person',
        HttpStatus.BAD_REQUEST
      );
    }
    if (!String(message || '').trim()) {
      throw new HttpException('The reply is empty', HttpStatus.BAD_REQUEST);
    }
    const { provider, token } = await this.threadChannel(org, id);
    return this.readable(() => provider.replyToThread!(token, url, message));
  }

  /** Prywatne rozmowy. Kanaly bez uprawnien zwracaja wpis z polem error. */
  async getInboxConversations(org: Organization) {
    const integrations = await this._integrationRepository.getIntegrationsList(
      org.id
    );

    const usable = integrations.filter(
      (i: any) =>
        i.type === 'social' &&
        !i.disabled &&
        this._integrationManager.getSocialIntegration(i.providerIdentifier)
          ?.conversations
    );

    return Promise.all(
      usable.map(async (integration: any) => {
        const base = {
          channel: integration.name,
          channelId: integration.id,
          picture: integration.picture,
          provider: integration.providerIdentifier,
        };

        try {
          const token = await this.freshToken(org, integration);
          if (!token) {
            return { ...base, error: 'RELOGIN', conversations: [] };
          }

          const provider = this._integrationManager.getSocialIntegration(
            integration.providerIdentifier
          );

          const conversations = await this.withTimeout(
            provider.conversations!(integration.internalId, token, {
              limit: 25,
            }),
            25000,
            integration.name
          );

          return { ...base, conversations };
        } catch (err: any) {
          return {
            ...base,
            error: this.describeError(err),
            conversations: [],
          };
        }
      })
    );
  }

  async sendInboxMessage(
    org: Organization,
    id: string,
    recipientId: string,
    message: string,
    options?: { replyToId?: string; subject?: string }
  ) {
    const integration = await this.getIntegrationById(org.id, id);
    if (!integration) {
      throw new Error('Invalid integration');
    }
    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    if (!provider?.sendConversationMessage) {
      throw new Error('Provider does not support messages');
    }
    const token = await this.freshToken(org, integration);
    if (!token) {
      throw new HttpException('RELOGIN', HttpStatus.BAD_REQUEST);
    }
    return this.readable(() =>
      provider.sendConversationMessage!(
        integration.internalId,
        recipientId,
        message,
        token,
        options
      )
    );
  }

  // Several pages of one login (multiAdd providers). The login's row takes
  // the first page that is not a channel yet and is saved last; every other
  // page gets a copy of it, made and saved one by one while it still holds
  // the login's token. A page that is already a channel of the workspace is a
  // reconnect: its save updates that channel and drops the copy, so it needs
  // no free slot. A page that fails leaves the others saved.
  async saveProviderPages(
    org: string,
    id: string,
    allPages: any[],
    canAddChannel: () => Promise<boolean>
  ) {
    if (allPages.length > 100) {
      throw new HttpException('Too many pages selected', HttpStatus.BAD_REQUEST);
    }
    const pages = allPages.filter(
      (page, index) =>
        allPages.findIndex((p) => JSON.stringify(p) === JSON.stringify(page)) ===
        index
    );
    if (!pages.length) {
      throw new HttpException('Invalid request', HttpStatus.BAD_REQUEST);
    }

    const getIntegration = await this._integrationRepository.getIntegrationById(
      org,
      id
    );
    if (!getIntegration) {
      throw new HttpException('Integration not found', HttpStatus.NOT_FOUND);
    }
    const provider = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );
    if (
      !provider.multiAdd ||
      !provider.fetchPageInformation ||
      !this.needsPageSelection(getIntegration, provider)
    ) {
      throw new HttpException('Invalid request', HttpStatus.BAD_REQUEST);
    }

    // one page at a time, the provider rate-limits the login's token
    const connected: boolean[] = [];
    const loaded: boolean[] = [];
    for (const page of pages) {
      try {
        const information = await provider.fetchPageInformation(
          getIntegration.token,
          page
        );
        const existing = information?.id
          ? await this._integrationRepository.getIntegrationByInternalId(
              org,
              String(information.id)
            )
          : null;
        // a disconnected channel holds no slot, reviving it needs one
        const isConnected = !!existing && !existing.refreshNeeded;
        loaded.push(!!information?.id);
        connected.push(isConnected);
      } catch (err) {
        loaded.push(false);
        connected.push(false);
      }
    }

    const firstNew = loaded.findIndex((ok, i) => ok && !connected[i]);
    const own =
      firstNew > -1 ? firstNew : Math.max(0, loaded.indexOf(true));
    const failed: { index: number; error: string }[] = [];
    const fail = (index: number, err: any) =>
      failed.push({
        index,
        error: err instanceof HttpException ? err.message : 'Could not add page',
      });

    for (let i = 0; i < pages.length; i++) {
      if (i === own) {
        continue;
      }
      let copy: { id: string } | null = null;
      try {
        if (!connected[i] && !(await canAddChannel())) {
          failed.push({
            index: i,
            error: 'The channel limit of your plan was reached',
          });
          continue;
        }
        copy = await this._integrationRepository.copyInBetweenIntegration(
          org,
          id
        );
        if (!copy) {
          fail(i, null);
          continue;
        }
        await this.saveProviderPage(org, copy.id, pages[i]);
      } catch (err) {
        if (copy) {
          await this._integrationRepository
            .removeInBetweenIntegration(org, copy.id)
            .catch(() => null);
        }
        fail(i, err);
      }
    }

    try {
      await this.saveProviderPage(org, id, pages[own]);
    } catch (err) {
      fail(own, err);
    }

    return { success: !failed.length, failed };
  }

  // Connect links (public API): the link opens a Postiz page that explains what
  // connecting the channel means, and only from there the person is sent to
  // the platform. Like the invite links of the dashboard, only providers that
  // connect with a plain redirect can be linked.
  async createConnectLink(
    org: string,
    integration: string,
    redirectUrl?: string,
    allowMultiple?: boolean
  ) {
    if (
      !this._integrationManager
        .getAllowedSocialsIntegrations()
        .includes(integration) ||
      this._integrationManager.isHiddenProvider(integration)
    ) {
      throw new HttpException('Integration not allowed', HttpStatus.BAD_REQUEST);
    }

    if (
      !this._integrationManager
        .getLinkableSocialsIntegrations()
        .includes(integration)
    ) {
      throw new HttpException(
        'This integration cannot be connected with a link',
        HttpStatus.BAD_REQUEST
      );
    }

    const token = randomBytes(32).toString('hex');
    await ioRedis.set(
      `connectLink:${token}`,
      JSON.stringify({
        org,
        integration,
        redirectUrl,
        allowMultiple: !!allowMultiple,
        redirectTo: redirectUrl
          ? this.connectLinkRedirectHost(redirectUrl)
          : undefined,
      }),
      'EX',
      3600
    );

    return { url: `${process.env.FRONTEND_URL}/integrations/connect/${token}` };
  }

  // The browser is sent to this URL with the result added to its query string,
  // and the page shows its host: it has to be http(s), parse the way a browser
  // reads it and carry no fragment
  private connectLinkRedirectHost(redirectUrl: string) {
    try {
      const { protocol, host } = new URL(redirectUrl);
      if (
        ['http:', 'https:'].includes(protocol) &&
        !redirectUrl.includes('#')
      ) {
        return host;
      }
    } catch (err) {}

    throw new HttpException(
      'The redirect URL must be an http(s) URL without a fragment',
      HttpStatus.BAD_REQUEST
    );
  }

  private async loadConnectLink(token: string) {
    const link = JSON.parse(
      (await ioRedis.get(`connectLink:${token}`)) || 'null'
    ) as {
      org: string;
      integration: string;
      redirectUrl?: string;
      allowMultiple?: boolean;
      redirectTo?: string;
    } | null;
    if (!link) {
      throw new HttpException(
        'This connection link expired, please ask for a new one',
        HttpStatus.NOT_FOUND
      );
    }
    return link;
  }

  // The organization the channel is added to, the controller checks its plan
  async getConnectLinkOrganization(token: string) {
    return (await this.loadConnectLink(token)).org;
  }

  // What the page shows: the platform, and where the person ends up afterwards
  async getConnectLink(token: string) {
    const { integration, redirectTo } = await this.loadConnectLink(token);
    const provider = this._integrationManager.getSocialIntegration(integration);
    return {
      identifier: provider.identifier,
      name: provider.name,
      ...(redirectTo ? { redirectTo } : {}),
    };
  }

  // The person agreed: from here it is the same flow as connecting from the
  // dashboard, the platform sends them back to /integrations/social/:provider.
  // The link stays valid until it expires, so they can come back and try again
  async startConnectLink(token: string, browser: string) {
    const { org, integration, redirectUrl, allowMultiple } =
      await this.loadConnectLink(token);
    const provider = this._integrationManager.getSocialIntegration(integration);

    try {
      const { codeVerifier, state, url } = await provider.generateAuthUrl();

      await ioRedis.set(`organization:${state}`, org, 'EX', 3600);
      await ioRedis.set(`login:${state}`, codeVerifier, 'EX', 3600);
      await ioRedis.set(`browser:${state}`, browser, 'EX', 3600);
      await ioRedis.set(`provider:${state}`, provider.identifier, 'EX', 3600);
      if (redirectUrl) {
        await ioRedis.set(`redirect:${state}`, redirectUrl, 'EX', 3600);
      }
      if (!allowMultiple) {
        await ioRedis.set(`singlePage:${state}`, '1', 'EX', 3600);
      }

      return { url };
    } catch (err) {
      throw new HttpException(
        'Failed to generate auth URL',
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
  }

  async checkAnalytics(
    org: Organization,
    integration: string,
    date: string,
    forceRefresh = false
  ): Promise<AnalyticsData[]> {
    // Days to load, missing or invalid on some public API calls (same default as the app)
    const days = Number(date) > 0 ? Number(date) : 7;
    const getIntegration = await this.getIntegrationById(org.id, integration);

    if (!getIntegration) {
      throw new Error('Invalid integration');
    }

    if (getIntegration.type !== 'social') {
      return [];
    }

    const integrationProvider = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );

    // A deleted channel is neither refreshed nor called
    if (getIntegration.deletedAt) {
      return [];
    }

    if (
      (dayjs(getIntegration?.tokenExpiration).isBefore(dayjs()) &&
        !integrationProvider.noRefreshBeforeCall) ||
      forceRefresh
    ) {
      const data = await this._refreshIntegrationService.refresh(
        getIntegration
      );
      if (!data) {
        return [];
      }

      const { accessToken } = data;

      if (accessToken) {
        getIntegration.token = accessToken;

        if (integrationProvider.refreshWait) {
          await timer(10000);
        }
      } else {
        await this.disconnectChannel(org.id, getIntegration);
        return [];
      }
    }

    const getIntegrationData = await ioRedis.get(
      `integration:${org.id}:${integration}:${days}`
    );
    if (getIntegrationData) {
      return JSON.parse(getIntegrationData);
    }

    if (integrationProvider.analytics) {
      try {
        const loadAnalytics = await integrationProvider.analytics(
          getIntegration.internalId,
          getIntegration.token,
          days
        );

        // The same window one period earlier, for the comparison, when the
        // provider can load it, for the ranges the app offers and only when
        // there is something to compare. Otherwise no comparison.
        const previousAnalytics =
          integrationProvider.analyticsPreviousPeriod &&
          loadAnalytics?.length &&
          integrationProvider.analyticsDays?.().includes(days)
            ? await integrationProvider
                .analytics(
                  getIntegration.internalId,
                  getIntegration.token,
                  days,
                  days
                )
                .catch((): AnalyticsData[] => [])
            : [];

        const analytics = this.withPeriodTotals(
          loadAnalytics,
          previousAnalytics,
          days
        );

        await ioRedis.set(
          `integration:${org.id}:${integration}:${days}`,
          JSON.stringify(analytics),
          'EX',
          !process.env.NODE_ENV || process.env.NODE_ENV === 'development'
            ? 1
            : 3600
        );
        return analytics;
      } catch (e) {
        if (e instanceof RefreshToken) {
          return this.checkAnalytics(org, integration, date, true);
        }
      }
    }

    return [];
  }

  // Each metric's value for the whole period (the sum of its points, their
  // average or the latest one, as the provider says), and the same value one
  // period earlier when it was loaded
  withPeriodTotals(
    analytics: AnalyticsData[],
    previous: AnalyticsData[] = [],
    days = 0
  ): AnalyticsData[] {
    return (analytics || []).map((metric) => {
      const total = this.periodTotal(metric);
      const earlier = previous.find((p) => p.label === metric.label);

      // Platforms that report days late (YouTube, LinkedIn followers) return
      // fewer days for the current period: compare the same number of days
      // from the start of each period, not a full period with a partial one
      const comparable =
        earlier &&
        metric.data?.length > 1 &&
        earlier.data?.length > metric.data.length
          ? { ...earlier, data: earlier.data.slice(0, metric.data.length) }
          : earlier;

      const before = days ? this.periodTotal(comparable) : undefined;

      return {
        ...metric,
        ...(total !== undefined ? { total } : {}),
        ...(before !== undefined
          ? {
              previous: {
                total: before,
                from: dayjs()
                  .subtract(days * 2, 'day')
                  .format('YYYY-MM-DD'),
                to: dayjs().subtract(days, 'day').format('YYYY-MM-DD'),
              },
            }
          : {}),
      };
    });
  }

  private periodTotal(metric?: AnalyticsData): string | undefined {
    const values = (metric?.data || [])
      .map((point) => Number(point.total))
      .filter((point) => Number.isFinite(point));

    if (!metric || !values.length) {
      return undefined;
    }

    if (metric.aggregation === 'latest') {
      return String(values[values.length - 1]);
    }

    const sum = values.reduce((all, point) => all + point, 0);
    if (metric.average || metric.aggregation === 'average') {
      return String(Math.round((sum / values.length) * 100) / 100);
    }

    return String(sum);
  }

  customers(orgId: string) {
    return this._integrationRepository.customers(orgId);
  }

  async updateCustomerName(orgId: string, id: string, name: string) {
    const exists = await this._integrationRepository.getCustomerByName(
      orgId,
      name
    );
    if (exists && exists.id !== id) {
      throw new HttpException(
        'A group with this name already exists',
        HttpStatus.BAD_REQUEST
      );
    }
    return this._integrationRepository.updateCustomerName(orgId, id, name);
  }

  getPlugsByIntegrationId(org: string, integrationId: string) {
    return this._integrationRepository.getPlugsByIntegrationId(
      org,
      integrationId
    );
  }

  async processInternalPlug(
    data: {
      post: string;
      originalIntegration: string;
      integration: string;
      plugName: string;
      orgId: string;
      delay: number;
      information: any;
    },
    forceRefresh = false
  ): Promise<any> {
    const originalIntegration =
      await this._integrationRepository.getIntegrationById(
        data.orgId,
        data.originalIntegration
      );

    const getIntegration = await this._integrationRepository.getIntegrationById(
      data.orgId,
      data.integration
    );

    if (!getIntegration || !originalIntegration) {
      return;
    }

    const getAllInternalPlugs = this._integrationManager
      .getInternalPlugs(getIntegration.providerIdentifier)
      .internalPlugs.find((p: any) => p.identifier === data.plugName);

    if (!getAllInternalPlugs) {
      return;
    }

    const getSocialIntegration = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );

    // @ts-ignore
    await getSocialIntegration?.[getAllInternalPlugs.methodName]?.(
      getIntegration,
      originalIntegration,
      data.post,
      data.information
    );

    return;
  }

  async processPlugs(data: {
    plugId: string;
    postId: string;
    delay: number;
    totalRuns: number;
    currentRun: number;
  }) {
    const getPlugById = await this._integrationRepository.getPlug(data.plugId);
    if (!getPlugById) {
      return true;
    }

    const integration = this._integrationManager.getSocialIntegration(
      getPlugById.integration.providerIdentifier
    );

    // @ts-ignore
    const process = await integration[getPlugById.plugFunction](
      getPlugById.integration,
      data.postId,
      JSON.parse(getPlugById.data).reduce((all: any, current: any) => {
        all[current.name] = current.value;
        return all;
      }, {})
    );

    if (process) {
      return true;
    }

    if (data.totalRuns === data.currentRun) {
      return true;
    }

    return false;
  }

  async createOrUpdatePlug(
    orgId: string,
    integrationId: string,
    body: PlugDto
  ) {
    const { activated } = await this._integrationRepository.createOrUpdatePlug(
      orgId,
      integrationId,
      body
    );

    return {
      activated,
    };
  }

  async changePlugActivation(orgId: string, plugId: string, status: boolean) {
    const { id, integrationId, plugFunction } =
      await this._integrationRepository.changePlugActivation(
        orgId,
        plugId,
        status
      );

    return { id };
  }

  async getPlugs(orgId: string, integrationId: string) {
    return this._integrationRepository.getPlugs(orgId, integrationId);
  }

  async loadExisingData(
    methodName: string,
    integrationId: string,
    id: string[]
  ) {
    const exisingData = await this._integrationRepository.loadExisingData(
      methodName,
      integrationId,
      id
    );
    const loadOnlyIds = exisingData.map((p) => p.value);
    return difference(id, loadOnlyIds);
  }

  // The tokens of a channel that came from a workflow. A workflow carries the
  // channel from one activity to the next, so an activity can get its tokens
  // encrypted (an activity handed them out that way) or plain (the workflow
  // started before the tokens were encrypted, or the install has no
  // encryption), and even one of each. Every activity that uses a token of a
  // channel it got from a workflow goes through here first; a plain token is
  // used as it is.
  async decryptTokens<T extends Partial<Integration>>(integration: T) {
    return integration
      ? this._encryptionService.decryptFields(
          integration,
          integrationEncryptedFields
        )
      : integration;
  }

  // One page of the encryptTokensWorkflow: encrypts the tokens that are still
  // stored plain. New tokens are already stored encrypted, this is for the
  // ones that were stored before the encryption.
  async encryptStoredTokens(afterId?: string) {
    if (!this._encryptionService.canEncrypt()) {
      // a configuration that has to change first, no retry will fix it
      throw ApplicationFailure.nonRetryable(
        'The encryption is off, set ENCRYPTION_PROVIDER and remove ENCRYPTION_READ_ONLY'
      );
    }

    const integrations = await this._integrationRepository.getPlainTokens(
      afterId
    );

    // A channel that cannot be encrypted is counted and skipped, it must not
    // stop all the channels after it
    let changed = 0;
    let failed = 0;
    for (const integration of integrations) {
      try {
        if (
          await this._integrationRepository.encryptStoredTokens(integration)
        ) {
          changed++;
        }
      } catch (err) {
        failed++;
        console.error(
          `Could not encrypt the stored tokens of integration ${integration.id}:`,
          (err as Error)?.message
        );
      }
    }

    return {
      changed,
      failed,
      lastId: integrations[integrations.length - 1]?.id,
    };
  }

  async findFreeDateTime(
    orgId: string,
    integrationsId?: string
  ): Promise<number[]> {
    const findTimes = await this._integrationRepository.getPostingTimes(
      orgId,
      integrationsId
    );
    return uniq(
      findTimes.reduce((all: any, current: any) => {
        return [
          ...all,
          ...JSON.parse(current.postingTimes).map(
            (p: { time: number }) => p.time
          ),
        ];
      }, [] as number[])
    );
  }
}
