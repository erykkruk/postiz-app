import { ArrayMaxSize, IsArray, IsEmail } from 'class-validator';
import { NOTIFY_MAX_EMAILS } from '@gitroom/nestjs-libraries/database/prisma/integrations/inbox.notification';

export class InboxNotificationsDto {
  @IsArray()
  @ArrayMaxSize(NOTIFY_MAX_EMAILS)
  @IsEmail({}, { each: true })
  emails: string[];
}
