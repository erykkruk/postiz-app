import { Injectable } from '@nestjs/common';
import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { LiveConversation } from '@gitroom/nestjs-libraries/database/prisma/integrations/inbox.commented-posts';

/**
 * A local copy of the comments and conversations from the platforms.
 *
 * The panel reads only from here, which is why it opens instantly instead of
 * waiting on the Graph API. Freshness is handled by the cron that syncs the
 * channels in the background.
 */
@Injectable()
export class InboxRepository {
  constructor(
    private _items: PrismaRepository<'inboxItem'>,
    private _sync: PrismaRepository<'inboxSync'>,
    private _posts: PrismaRepository<'post'>,
    private _organizations: PrismaRepository<'organization'>
  ) {}

  /** Our published posts behind commented publications, for the post preview. */
  publishedPosts(org: string, releaseIds: string[]) {
    if (!releaseIds.length) {
      return Promise.resolve([]);
    }
    return this._posts.model.post.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
        releaseId: { in: releaseIds },
      },
      select: {
        integrationId: true,
        releaseId: true,
        releaseURL: true,
        content: true,
        image: true,
      },
    });
  }

  /**
   * What the team panel shows: everything written by other people plus our
   * answers to them. Our own top-level comments (the link under every post) are
   * left out: they made up 489 of the newest 500 rows and pushed the players'
   * comments out of the list.
   */
  listForPanel(org: string, kind: string) {
    return this._items.model.inboxItem.findMany({
      where: {
        organizationId: org,
        kind,
        integration: { deletedAt: null, disabled: false },
        OR: [{ isOwn: false }, { parentId: { not: null } }],
      },
      orderBy: { happenedAt: 'desc' },
      take: 500,
    });
  }

  list(org: string, kind: string, integrationIds?: string[]) {
    return this._items.model.inboxItem.findMany({
      where: {
        // Our own comments are fetched too: they never reach the list, but they
        // are needed to show our reply inside the thread under a comment.
        organizationId: org,
        kind,
        ...(integrationIds?.length
          ? { integrationId: { in: integrationIds } }
          : {}),
      },
      orderBy: { happenedAt: 'desc' },
      take: 500,
    });
  }

  /**
   * Comments under one publication, ours included.
   *
   * Keyed by the platform's own post id (Post.releaseId), because that is the
   * only identifier both sides share: the inbox knows nothing about our
   * calendar rows.
   */
  commentsForPost(org: string, integrationId: string, postId: string) {
    return this._items.model.inboxItem.findMany({
      where: {
        organizationId: org,
        integrationId,
        kind: 'comment',
        postId,
      },
      orderBy: { happenedAt: 'asc' },
      take: 500,
    });
  }

  /** Posts other people commented under since a moment, newest comment first. */
  liveConversations(
    integrationId: string,
    since: Date
  ): Promise<LiveConversation[]> {
    return this._items.model.inboxItem.findMany({
      where: {
        integrationId,
        kind: 'comment',
        isOwn: false,
        postId: { not: null },
        happenedAt: { gte: since },
      },
      orderBy: { happenedAt: 'desc' },
      distinct: ['postId'],
      select: { postId: true, postText: true, postUrl: true },
    });
  }

  /**
   * Stores fetched items. The (integrationId, externalId, kind) key makes a
   * re-sync update the existing row instead of creating a duplicate, so an
   * `isRead` flag survives later runs.
   */
  async upsertMany(
    org: string,
    integrationId: string,
    kind: string,
    items: Array<{
      externalId: string;
      authorName?: string;
      authorId?: string;
      content: string;
      permalink?: string;
      parentId?: string;
      postId?: string;
      postText?: string;
      postUrl?: string;
      payload?: any;
      happenedAt: Date;
      isOwn?: boolean;
    }>
  ) {
    // Rows we already had, so the caller learns which items are new activity
    // (a new comment, or a conversation with a newer last message).
    const known = new Map(
      (
        await this._items.model.inboxItem.findMany({
          where: {
            integrationId,
            kind,
            externalId: { in: items.map((i) => i.externalId) },
          },
          select: { externalId: true, happenedAt: true },
        })
      ).map((row) => [row.externalId, row.happenedAt.getTime()])
    );
    const fresh = items.filter((item) => {
      const seenAt = known.get(item.externalId);
      return seenAt === undefined || item.happenedAt.getTime() > seenAt;
    });

    const reopened = new Set(
      fresh.map((i) => i.externalId).filter((id) => known.has(id))
    );

    for (const item of items) {
      const data = {
        authorName: item.authorName,
        authorId: item.authorId,
        content: item.content,
        permalink: item.permalink,
        parentId: item.parentId,
        postId: item.postId,
        postText: item.postText,
        postUrl: item.postUrl,
        payload: item.payload ?? undefined,
        happenedAt: item.happenedAt,
        isOwn: !!item.isOwn,
      };

      await this._items.model.inboxItem.upsert({
        where: {
          integrationId_externalId_kind: {
            integrationId,
            externalId: item.externalId,
            kind,
          },
        },
        create: {
          organizationId: org,
          integrationId,
          externalId: item.externalId,
          kind,
          ...data,
        },
        // A conversation is one row for its whole history, so a newer message has
        // to bring it back to the unread ones.
        update:
          kind === 'conversation' && reopened.has(item.externalId)
            ? { ...data, isRead: false }
            : data,
      });
    }

    return fresh;
  }

  async notifyEmails(org: string): Promise<string[]> {
    const row = await this._organizations.model.organization.findUnique({
      where: { id: org },
      select: { inboxNotifyEmails: true },
    });
    return row?.inboxNotifyEmails || [];
  }

  markRead(org: string, ids: string[], read: boolean) {
    return this._items.model.inboxItem.updateMany({
      where: { organizationId: org, externalId: { in: ids } },
      data: { isRead: read },
    });
  }

  syncState(org: string) {
    return this._sync.model.inboxSync.findMany({
      where: { organizationId: org },
    });
  }

  saveSync(org: string, integrationId: string, kind: string, error?: string) {
    const data = { lastSyncAt: new Date(), lastError: error || null };
    return this._sync.model.inboxSync.upsert({
      where: { integrationId_kind: { integrationId, kind } },
      create: { organizationId: org, integrationId, kind, ...data },
      update: data,
    });
  }
}
