import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { Organization } from '@prisma/client';
import { ApiTags } from '@nestjs/swagger';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';

@ApiTags('Inbox')
@Controller('/inbox')
export class InboxController {
  constructor(private _integrationService: IntegrationService) {}

  // Panel czyta stad: gotowe dane z bazy, zero wywolan do platform.
  @Get('/db/:kind')
  async fromDb(
    @GetOrgFromRequest() org: Organization,
    @Param('kind') kind: 'comment' | 'conversation'
  ) {
    return this._integrationService.getInboxFromDb(org, kind);
  }

  // Reczne odswiezenie (przycisk Refresh). Cron robi to samo co godzine.
  @Post('/sync/:kind')
  async sync(
    @GetOrgFromRequest() org: Organization,
    @Param('kind') kind: 'comment' | 'conversation'
  ) {
    await this._integrationService.syncOrganization(org.id, kind);
    return this._integrationService.getInboxFromDb(org, kind);
  }

  @Get('/channels')
  async channels(@GetOrgFromRequest() org: Organization) {
    return this._integrationService.getInboxChannels(org);
  }

  @Get('/channels/:id/comments')
  async channelComments(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Query('refresh') refresh?: string
  ) {
    return this._integrationService.getChannelComments(org, id, refresh === 'true');
  }

  @Get('/channels/:id/chats')
  async channelChats(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Query('refresh') refresh?: string
  ) {
    return this._integrationService.getChannelConversations(
      org,
      id,
      refresh === 'true'
    );
  }

  @Get('/read')
  async readItems(@GetOrgFromRequest() org: Organization) {
    return this._integrationService.getReadItems(org);
  }

  @Post('/read')
  async markRead(
    @GetOrgFromRequest() org: Organization,
    @Body() body: { ids: string[]; read: boolean }
  ) {
    return this._integrationService.markRead(org, body.ids, body.read !== false);
  }

  @Get('/comments')
  async comments(@GetOrgFromRequest() org: Organization) {
    return this._integrationService.getInboxComments(org);
  }

  @Post('/comments/:id/reply')
  async replyToComment(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: { commentId: string; message: string }
  ) {
    return this._integrationService.replyToComment(
      org,
      id,
      body.commentId,
      body.message
    );
  }

  @Post('/comments/:id/moderate')
  async moderateComment(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: { commentId: string; action: 'hide' | 'unhide' | 'delete' }
  ) {
    return this._integrationService.moderateComment(
      org,
      id,
      body.commentId,
      body.action
    );
  }

  @Get('/chats')
  async chats(@GetOrgFromRequest() org: Organization) {
    return this._integrationService.getInboxConversations(org);
  }

  @Post('/chats/:id/send')
  async sendMessage(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body()
    body: {
      recipientId: string;
      message: string;
      replyToId?: string;
      subject?: string;
    }
  ) {
    return this._integrationService.sendInboxMessage(
      org,
      id,
      body.recipientId,
      body.message,
      { replyToId: body.replyToId, subject: body.subject }
    );
  }

  // Assisted reply in someone else's thread: preview first, then a send the
  // person confirms by hand. No scheduling and no public API route on purpose.
  @Post('/threads/:id/preview')
  async previewThread(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: { url: string }
  ) {
    return this._integrationService.previewThread(org, id, body.url);
  }

  @Post('/threads/:id/reply')
  async replyToThread(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: { url: string; message: string; confirmed: boolean }
  ) {
    return this._integrationService.replyToThread(
      org,
      id,
      body.url,
      body.message,
      body.confirmed
    );
  }
}
