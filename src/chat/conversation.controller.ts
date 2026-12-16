import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';

import { JwtAuthGuard } from 'src/auth/jwt-auth.guard';

import { ChatGateway } from './chat.gateway';
import { ChatService } from './chat.service';

@UseGuards(JwtAuthGuard)
@SkipThrottle()
@Controller('conversations')
export class ConversationController {
  constructor(
    private readonly chatService: ChatService,
    private readonly chatGateway: ChatGateway,
  ) {}

  @Get()
  async findAll(@Req() req: any) {
    const tenantId = this.getTenantId(req);

    const userId = this.getUserId(req);

    const conversations = await this.chatService.findAllConversations(
      tenantId,
      userId,
    );

    return conversations.map((conversation) => {
      const lastMessage = conversation.messages[0];

      const isExternal = Boolean(conversation.channelId);

      const name =
        isExternal && conversation.group
          ? (conversation.group.name ?? conversation.name)
          : isExternal && conversation.contact
            ? conversation.contact.name
            : conversation.name;

      return {
        id: conversation.id,
        tenantId: conversation.tenantId,

        channelId: conversation.channelId,

        name,

        contact: conversation.contact
          ? {
              id: conversation.contact.id,
              name: conversation.contact.name,
              avatarUrl: conversation.contact.avatarUrl,
            }
          : null,

        group: conversation.group
          ? {
              id: conversation.group.id,
              name: conversation.group.name,
              avatarUrl: conversation.group.avatarUrl,
            }
          : null,

        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt,

        lastMessage: lastMessage
          ? {
              id: lastMessage.id,
              type: lastMessage.type,
              content: lastMessage.content,

              fileUrl: lastMessage.fileUrl,
              fileName: lastMessage.fileName,
              mimeType: lastMessage.mimeType,
              fileSize: lastMessage.fileSize,
              audioDuration: lastMessage.audioDuration,

              createdAt: lastMessage.createdAt,

              authorId: lastMessage.authorId,

              author: lastMessage.author
                ? {
                    id: lastMessage.author.id,
                    name: lastMessage.author.name,
                  }
                : null,
            }
          : null,
      };
    });
  }

  @Get(':id/messages')
  async getMessages(@Param('id') conversationId: string, @Req() req: any) {
    const tenantId = this.getTenantId(req);

    const conversation = await this.chatService.findConversationById(
      tenantId,
      conversationId,
    );

    if (!conversation) {
      throw new NotFoundException('Conversa não encontrada');
    }

    const messages = await this.chatService.getMessagesByConversationId(
      tenantId,
      conversation.id,
      this.getUserId(req),
    );

    return messages.map((message) => {
      const replyToAuthorName = message.replyTo
        ? (message.replyTo.author?.name ??
          message.replyTo.contact?.name ??
          'Resposta')
        : undefined;

      return {
        id: message.id,

        tenantId: message.tenantId,

        conversationId: message.conversationId,

        replyToId: message.replyToId ?? null,

        replyTo: message.replyTo
          ? {
              id: message.replyTo.id,
              content: message.replyTo.content,
              type: message.replyTo.type,
              fileName: message.replyTo.fileName,
              authorId: message.replyTo.authorId,
              contactId: message.replyTo.contactId ?? null,
              authorName: replyToAuthorName,
              author: message.replyTo.author
                ? {
                    id: message.replyTo.author.id,
                    name: message.replyTo.author.name,
                  }
                : null,
              contact: message.replyTo.contact
                ? {
                    id: message.replyTo.contact.id,
                    name: message.replyTo.contact.name,
                  }
                : null,
            }
          : null,

        type: message.type,
        status: message.status,
        reactions: message.reactions,
        content: message.content,
        interactive: message.interactive,

        fileUrl: message.fileUrl,
        fileName: message.fileName,
        mimeType: message.mimeType,
        fileSize: message.fileSize,
        audioDuration: message.audioDuration,
        videoDuration: message.videoDuration,

        createdAt: message.createdAt,

        deletedAt: message.deletedAt,
        deletedForMe: message.deletedForMe,
        editedAt: message.editedAt,

        authorId: message.authorId,

        isFromMe: message.isFromMe ?? Boolean(message.authorId),

        author: message.author
          ? {
              id: message.author.id,
              name: message.author.name,
            }
          : null,

        contact: message.contact
          ? {
              id: message.contact.id,
              name: message.contact.name,
              avatarUrl: message.contact.avatarUrl,
            }
          : null,
      };
    });
  }

  @Post(':id/messages/:messageId/buttons/:buttonId')
  async respondToButton(@Param('id') conversationId: string, @Param('messageId') messageId: string, @Param('buttonId') buttonId: string, @Req() req: any) {
    try {
      return await this.chatService.respondToButton(this.getTenantId(req), this.getUserId(req), conversationId, messageId, buttonId);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Não foi possível responder');
    }
  }

  @Post(':id/messages')
  async sendMessage(
    @Param('id') conversationId: string,
    @Body() body: { message?: string; replyToMessageId?: string; buttons?: string[] },
    @Req() req: any,
  ) {
    const tenantId = this.getTenantId(req);
    const authorId = this.getUserId(req);

    const content = body?.message?.trim();

    if (!content) {
      throw new BadRequestException('Mensagem é obrigatória');
    }

    const conversation = await this.chatService.findConversationById(
      tenantId,
      conversationId,
    );

    if (!conversation) {
      throw new NotFoundException('Conversa não encontrada');
    }

    if (!conversation.channelId) {
      throw new BadRequestException('Essa conversa não é uma conversa externa');
    }

    const savedMessage = await this.chatService.sendExternalMessage({
      conversationId: conversation.id,
      tenantId,
      authorId,
      message: content,
      quotedMessageId: body?.replyToMessageId,
      buttons: body.buttons,
    });

    return {
      id: savedMessage.id,

      tenantId: savedMessage.tenantId,
      conversationId: savedMessage.conversationId,
      contactId: savedMessage.contactId,

      replyToId: savedMessage.replyToId ?? null,
      replyTo: savedMessage.replyTo ?? null,

      type: savedMessage.type,
      content: savedMessage.content,

      fileUrl: savedMessage.fileUrl,
      fileName: savedMessage.fileName,
      mimeType: savedMessage.mimeType,
      fileSize: savedMessage.fileSize,
      audioDuration: savedMessage.audioDuration,

      createdAt: savedMessage.createdAt,

      authorId: savedMessage.authorId,

      isFromMe: savedMessage.isFromMe ?? Boolean(savedMessage.authorId),

      channelId: savedMessage.channelId ?? conversation.channelId ?? null,

      author: savedMessage.author
        ? {
            id: savedMessage.author.id,
            name: savedMessage.author.name,
          }
        : null,
    };
  }

  @Post()
  async create(@Body() body: { name?: string }, @Req() req: any) {
    const tenantId = this.getTenantId(req);

    const name = body?.name?.trim();

    if (!name) {
      throw new BadRequestException('Nome da conversa é obrigatório');
    }

    const conversation = await this.chatService.roomCreate({
      name,
      tenantId,
    });

    const payload = {
      id: conversation.id,
      tenantId: conversation.tenantId,
      name: conversation.name,
      channelId: conversation.channelId,

      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
    };

    this.chatGateway.emitRoomCreatedToTenant(tenantId, payload);

    return payload;
  }

  private getTenantId(req: any): string {
    const tenantId = req.user?.tenantId;

    if (!tenantId) {
      throw new BadRequestException('Tenant inválido');
    }

    return tenantId;
  }

  private getUserId(req: any): string {
    const userId = req.user?.id;

    if (!userId) {
      throw new BadRequestException('Usuário autenticado inválido');
    }

    return userId;
  }
}
