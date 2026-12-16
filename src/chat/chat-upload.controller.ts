import {
  BadRequestException,
  Body,
  Controller,
  Param,
  Post,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { MessageType } from '@prisma/client';
import { diskStorage } from 'multer';
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import type { Express } from 'express';

import { JwtAuthGuard } from 'src/auth/jwt-auth.guard';
import { ChatService } from './chat.service';
import { ChatEventsService } from './chat-events.service';
import { prepareChatMedia } from 'src/common/prepare-chat-media';

interface AuthenticatedRequest {
  user: {
    id: string;
    email: string;
    tenantId: string;
  };
}

const MAX_FILE_SIZE = 10 * 1024 * 1024;

const ALLOWED_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',

  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',

  'audio/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',

  'video/mp4',
  'video/webm',
  'video/quicktime',

  'image/webp',
];

@Controller('chat')
export class ChatUploadController {
  constructor(
    private readonly chatService: ChatService,
    private readonly chatEvents: ChatEventsService,
  ) {}

  @Post('conversations/:conversationId/attachments')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: './uploads/chat',

        filename: (_request, file, callback) => {
          const extension = extname(file.originalname).toLowerCase();
          const fileName = `${randomUUID()}${extension}`;

          callback(null, fileName);
        },
      }),

      limits: {
        fileSize: MAX_FILE_SIZE,
      },

      fileFilter: (_request, file, callback) => {
        if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
          callback(
            new BadRequestException(
              `Tipo de arquivo não permitido: ${file.mimetype}`,
            ),
            false,
          );

          return;
        }

        callback(null, true);
      },
    }),
  )
  async uploadAttachment(
    @Param('conversationId') conversationId: string,
    @UploadedFile() file: Express.Multer.File,
    @Req() request: AuthenticatedRequest,
    @Body() body?: { replyToMessageId?: string; caption?: string },
  ) {
    if (!file) {
      throw new BadRequestException(
        'Arquivo não enviado. O campo multipart deve ser "file".',
      );
    }

    const conversation = await this.chatService.findConversationById(
      request.user.tenantId,
      conversationId,
    );

    if (!conversation) {
      throw new BadRequestException('Conversa não encontrada');
    }

    const messageType = this.resolveMessageType(file.mimetype);
    if (messageType === MessageType.AUDIO || messageType === MessageType.VIDEO) {
      try {
        const prepared = await prepareChatMedia(file.path, messageType === MessageType.AUDIO ? 'audio' : 'video');
        file.path = prepared.filePath;
        file.filename = prepared.fileName;
        file.originalname = `${file.originalname.replace(/\.[^.]+$/, '')}${extname(prepared.fileName)}`;
        file.mimetype = prepared.mimeType;
        file.size = prepared.fileSize;
      } catch (error) {
        throw new BadRequestException(error instanceof Error ? error.message : 'Mídia inválida');
      }
    }
    const fileUrl = `/uploads/chat/${file.filename}`;

    if (conversation.channelId) {
      return this.chatService.sendExternalAttachment({
        conversationId,
        tenantId: request.user.tenantId,
        authorId: request.user.id,
        type: messageType,
        filePath: file.path,
        fileUrl,
        fileName: file.originalname,
        mimeType: file.mimetype,
        fileSize: file.size,
        caption: body?.caption,
        quotedMessageId: body?.replyToMessageId,
      });
    }

    const savedMessage = await this.chatService.saveMessageByConversation({
      conversationId,
      tenantId: request.user.tenantId,
      authorId: request.user.id,
      type: messageType,
      content: body?.caption ?? null,
      fileUrl,
      fileName: file.originalname,
      mimeType: file.mimetype,
      fileSize: file.size,
      replyToId: body?.replyToMessageId ?? null,
      isFromMe: true,
    });

    const realtimeMessage = {
      ...savedMessage,
      channelId: conversation.channelId ?? null,
      isFromMe: true,
    };

    this.chatEvents.emitNewMessage(conversationId, realtimeMessage);
    this.chatEvents.emitConversationUpdated(
      request.user.tenantId,
      conversation,
      realtimeMessage,
    );

    return realtimeMessage;
  }

  private resolveMessageType(mimeType: string): MessageType {
    if (mimeType.startsWith('image/')) {
      return MessageType.IMAGE;
    }

    if (mimeType.startsWith('audio/')) {
      return MessageType.AUDIO;
    }

    if (mimeType.startsWith('video/')) {
      return MessageType.VIDEO;
    }

    return MessageType.FILE;
  }
}
