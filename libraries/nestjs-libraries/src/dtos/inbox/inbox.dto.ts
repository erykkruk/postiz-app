import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsString,
  MaxLength,
} from 'class-validator';

const MAX_IDS = 200;
const MAX_ID_LENGTH = 300;
const MAX_MESSAGE_LENGTH = 8000;

export class InboxReadDto {
  @IsArray()
  @ArrayMaxSize(MAX_IDS)
  @IsString({ each: true })
  ids: string[];

  @IsBoolean()
  read: boolean;
}

export class InboxReplyDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ID_LENGTH)
  commentId: string;

  @IsString()
  @MaxLength(MAX_MESSAGE_LENGTH)
  message: string;
}

export class InboxSendDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ID_LENGTH)
  recipientId: string;

  @IsString()
  @MaxLength(MAX_MESSAGE_LENGTH)
  message: string;
}
