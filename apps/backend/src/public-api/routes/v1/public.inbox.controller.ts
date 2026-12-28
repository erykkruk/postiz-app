import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseEnumPipe,
  Post,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Organization } from '@prisma/client';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import {
  InboxReadDto,
  InboxReplyDto,
  InboxSendDto,
} from '@gitroom/nestjs-libraries/dtos/inbox/inbox.dto';

enum InboxKind {
  comment = 'comment',
  conversation = 'conversation',
}

/**
 * The inbox for our own team panel (panel.playbuzzin.com), with the API key
 * instead of a dashboard login. Same service as /inbox, so both screens show
 * and change the same rows. Moderation and replies in someone else's thread stay
 * in the dashboard on purpose.
 */
@ApiTags('Public API')
@Controller('/public/v1/inbox')
export class PublicInboxController {
  constructor(private _integrationService: IntegrationService) {}

  @Get('/channels')
  channels(@GetOrgFromRequest() org: Organization) {
    return this._integrationService.getInboxChannels(org);
  }

  // Ready rows from the database, no call to a platform.
  @Get('/items/:kind')
  items(
    @GetOrgFromRequest() org: Organization,
    @Param('kind', new ParseEnumPipe(InboxKind)) kind: InboxKind
  ) {
    return this._integrationService.getInboxFromDb(org, kind, true);
  }

  @Post('/sync/:kind')
  async sync(
    @GetOrgFromRequest() org: Organization,
    @Param('kind', new ParseEnumPipe(InboxKind)) kind: InboxKind
  ) {
    await this._integrationService.syncOrganization(org.id, kind);
    return this._integrationService.getInboxFromDb(org, kind, true);
  }

  @Post('/read')
  markRead(@GetOrgFromRequest() org: Organization, @Body() body: InboxReadDto) {
    return this._integrationService.markRead(org, body.ids, body.read);
  }

  @Post('/channels/:id/reply')
  async reply(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: InboxReplyDto
  ) {
    const reply = await this._integrationService.replyToComment(
      org,
      id,
      body.commentId,
      this.text(body.message)
    );
    this.refetch(org, id, InboxKind.comment);
    return reply;
  }

  @Post('/channels/:id/message')
  async message(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: InboxSendDto
  ) {
    const sent = await this._integrationService.sendInboxMessage(
      org,
      id,
      body.recipientId,
      this.text(body.message)
    );
    this.refetch(org, id, InboxKind.conversation);
    return sent;
  }

  // Not awaited: the answer is already out, and reading the channel back can
  // take longer than the panel waits.
  private refetch(org: Organization, id: string, kind: InboxKind) {
    this._integrationService.syncAfterReply(org, id, kind).catch(() => {
      // the hourly sync brings the reply in anyway
    });
  }

  private text(message: string) {
    const text = message.trim();
    if (!text) {
      throw new BadRequestException('The reply is empty');
    }
    return text;
  }
}
