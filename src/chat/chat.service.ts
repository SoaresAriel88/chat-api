import { Injectable } from '@nestjs/common';
import { ChannelType, Conversation, MessageType, Prisma } from '@prisma/client';

import { PrismaService } from 'src/database/prisma.service';
import { ChannelsFactory } from 'src/channels/channels.factory';
import { QuotedMessageContext } from 'src/channels/providers/channel-provider.interface';

import { InteractiveMessage, QuickReply, validateQuickReplies } from 'src/channels/providers/quick-replies';

import { ChatEventsService } from './chat-events.service';

@Injectable()
export class ChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly channelsFactory: ChannelsFactory,
    private readonly chatEvents: ChatEventsService,
  ) {}

  async roomCreate(data: {
    name: string;
    tenantId: string;
    channelId?: string;
  }): Promise<Conversation> {
    const tenantId = data.tenantId?.trim();
    const name = data.name?.trim();

    if (!tenantId) {
      throw new Error('Tenant inválido');
    }

    if (!name) {
      throw new Error('Nome da sala é obrigatório');
    }

    if (data.channelId) {
      const channel = await this.prisma.channel.findFirst({
        where: {
          id: data.channelId,
          tenantId,
        },
      });

      if (!channel) {
        throw new Error('Canal não encontrado para esta empresa');
      }
    }

    return this.prisma.conversation.create({
      data: {
        name,

        tenant: {
          connect: {
            id: tenantId,
          },
        },

        channel: data.channelId
          ? {
              connect: {
                id: data.channelId,
              },
            }
          : undefined,
      },
    });
  }

  async findRoomByName(tenantId: string, name: string) {
    const normalizedTenantId = tenantId?.trim();
    const normalizedName = name?.trim();

    if (!normalizedTenantId || !normalizedName) {
      return null;
    }

    return this.prisma.conversation.findFirst({
      where: {
        tenantId: normalizedTenantId,
        name: normalizedName,
      },
    });
  }

  async findConversationById(tenantId: string, id: string) {
    const normalizedTenantId = tenantId?.trim();
    const normalizedId = id?.trim();

    if (!normalizedTenantId || !normalizedId) {
      return null;
    }

    return this.prisma.conversation.findFirst({
      where: {
        tenantId: normalizedTenantId,
        id: normalizedId,
      },
    });
  }

  async findRoomByIdOrName(identifier: string, tenantId: string) {
    const normalizedIdentifier = identifier?.trim();
    const normalizedTenantId = tenantId?.trim();

    if (!normalizedIdentifier || !normalizedTenantId) {
      return null;
    }

    return this.prisma.conversation.findFirst({
      where: {
        tenantId: normalizedTenantId,
        OR: [{ id: normalizedIdentifier }, { name: normalizedIdentifier }],
      },
    });
  }

  async findAllConversations(tenantId: string, userId: string) {
    const normalizedTenantId = tenantId?.trim();

    if (!normalizedTenantId) {
      throw new Error('ID da empresa é obrigatório');
    }

    const conversations = await this.prisma.conversation.findMany({
      where: {
        tenantId: normalizedTenantId,
      },
      orderBy: {
        updatedAt: 'desc',
      },
      include: {
        contact: {
          select: {
            id: true,
            name: true,
            avatarUrl: true,
          },
        },
        group: {
          select: {
            id: true,
            name: true,
            externalId: true,
            avatarUrl: true,
          },
        },
        messages: {
          orderBy: {
            createdAt: 'desc',
          },
          take: 1,
          include: {
            author: {
              select: {
                id: true,
                name: true,
              },
            },
            contact: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    });

    return Promise.all(
      conversations.map(async (conversation) => {
        const participant =
          await this.prisma.conversationParticipant.findUnique({
            where: {
              userId_conversationId: {
                userId,
                conversationId: conversation.id,
              },
            },
            select: {
              lastReadAt: true,
            },
          });

        const unreadCount = await this.prisma.message.count({
          where: {
            conversationId: conversation.id,
            tenantId,
            authorId: null,
            ...(participant?.lastReadAt
              ? { createdAt: { gt: participant.lastReadAt } }
              : {}),
          },
        });

        return {
          ...conversation,
          unreadCount,
        };
      }),
    );
  }

  async getMessagesByConversationId(tenantId: string, conversationId: string, userId: string) {
    if (!userId?.trim()) throw new Error('Usuário não autenticado');
    const normalizedTenantId = tenantId?.trim();
    const normalizedConversationId = conversationId?.trim();

    if (!normalizedTenantId) {
      throw new Error('ID da empresa é obrigatório');
    }

    if (!normalizedConversationId) {
      throw new Error('ID da conversa é obrigatório');
    }

    const conversation = await this.prisma.conversation.findFirst({
      where: {
        id: normalizedConversationId,
        tenantId: normalizedTenantId,
      },
    });

    if (!conversation) {
      throw new Error('Conversa não encontrada');
    }

    const messages = await this.prisma.message.findMany({
      where: {
        tenantId: normalizedTenantId,
        conversationId: normalizedConversationId,
      },
      orderBy: {
        createdAt: 'asc',
      },
      include: {
        deletes: { where: { userId, tenantId }, select: { id: true } },
        reactions: {
          select: {
            id: true,
            emoji: true,
            contactId: true,
            authorId: true,
          },
        },
        author: {
          select: {
            id: true,
            name: true,
          },
        },
        contact: {
          select: {
            id: true,
            name: true,
            avatarUrl: true,
          },
        },
        replyTo: {
          select: {
            id: true,
            content: true,
            type: true,
            fileName: true,
            authorId: true,
            contactId: true,
            whatsappMessageId: true,
            author: {
              select: {
                id: true,
                name: true,
              },
            },
            contact: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    });
    return messages.map(({ deletes, ...message }) => ({
      ...message,
      deletedForMe: deletes.length > 0,
    }));
  }

  async removeMessage(
    messageId: string,
    tenantId: string,
    actorUserId: string,
    actorIsAdmin: boolean,
    mode: 'everyone' | 'me' = 'everyone',
  ) {
    if (mode !== 'everyone' && mode !== 'me') throw new Error('Modo de exclusão inválido');
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, tenantId },
      include: {
        conversation: {
          include: {
            channel: true,
            group: true,
            contact: {
              include: {
                identities: true,
              },
            },
          },
        },
      },
    });

    if (!message) {
      throw new Error('Mensagem não encontrada nesta empresa');
    }

    if (mode === 'everyone' && !actorIsAdmin && message.authorId !== actorUserId) {
      throw new Error('Você só pode apagar as próprias mensagens');
    }

    if (mode === 'me') {
      await this.prisma.messageDelete.upsert({
        where: {
          messageId_userId: {
            messageId,
            userId: actorUserId,
          },
        },
        update: {},
        create: {
          messageId,
          userId: actorUserId,
          tenantId,
        },
      });

      return {
        ...message,
        id: message.id,
        deletedAt: null,
        mode: 'me',
      };
    }

    const deleteResult: { error?: Error } = {};

    if (message.conversation.channel) {
      const provider = this.channelsFactory.getProvider(
        message.conversation.channel.type,
      );

      const recipient = this.resolveExternalRecipient(message.conversation);

      const externalMessageId =
        message.whatsappMessageId ?? message.telegramMessageId ?? '';

      if (provider.deleteMessage && externalMessageId) {
        try {
          await provider.deleteMessage({
            channel: message.conversation.channel,
            to: recipient,
            messageId: externalMessageId,
          });
        } catch (error) {
          deleteResult.error = error as Error;
        }
      }
    }

    const updated = await this.prisma.message.update({
      where: { id: messageId },
      data: { deletedAt: new Date() },
    });

    return {
      ...updated,
      mode: 'everyone',
      deleteError: deleteResult.error?.message,
    };
  }

  async editExternalMessage(data: {
    messageId: string;
    tenantId: string;
    actorUserId: string;
    newText: string;
  }) {
    const message = await this.prisma.message.findFirst({
      where: { id: data.messageId, tenantId: data.tenantId },
      include: {
        conversation: {
          include: {
            channel: true,
            group: true,
            contact: {
              include: {
                identities: true,
              },
            },
          },
        },
      },
    });

    if (!message) {
      throw new Error('Mensagem não encontrada nesta empresa');
    }

    if (message.authorId !== data.actorUserId) {
      throw new Error('Você só pode editar as próprias mensagens');
    }

    if (!message.conversation.channel) {
      throw new Error('Essa mensagem não pertence a um canal externo');
    }

    const provider = this.channelsFactory.getProvider(
      message.conversation.channel.type,
    );

    const recipient = this.resolveExternalRecipient(message.conversation);
    const externalMessageId =
      message.whatsappMessageId ?? message.telegramMessageId ?? '';

    if (provider.editMessage && externalMessageId) {
      await provider.editMessage({
        channel: message.conversation.channel,
        to: recipient,
        messageId: externalMessageId,
        newText: data.newText.trim(),
      });
    }

    const updated = await this.prisma.message.update({
      where: { id: message.id },
      data: {
        content: data.newText.trim(),
        editedAt: new Date(),
      },
    });

    this.chatEvents.emitMessageEdited(message.conversationId, message.id, {
      content: updated.content,
      editedAt: updated.editedAt!.toISOString(),
    });

    return updated;
  }

  async saveMessageByConversation(data: {
    conversationId: string;
    tenantId: string;
    authorId?: string | null;
    contactId?: string | null;
    replyToId?: string | null;
    whatsappMessageId?: string | null;
    telegramMessageId?: string | null;
    isFromMe?: boolean;

    type?: MessageType;
    content?: string | null;
    interactive?: InteractiveMessage;

    fileUrl?: string | null;
    fileName?: string | null;
    mimeType?: string | null;
    fileSize?: number | null;

    audioDuration?: number | null;
    videoDuration?: number | null;
  }) {
    const conversationId = data.conversationId?.trim();
    const tenantId = data.tenantId?.trim();
    const authorId = data.authorId?.trim() || null;
    const contactId = data.contactId?.trim() || null;

    const type = data.type ?? MessageType.TEXT;
    const content = data.content?.trim() || null;
    const fileUrl = data.fileUrl?.trim() || null;
    const fileName = data.fileName?.trim() || null;
    const mimeType = data.mimeType?.trim() || null;

    if (!tenantId) {
      throw new Error('ID da empresa é obrigatório');
    }

    if (!conversationId) {
      throw new Error('ID da conversa é obrigatório');
    }

    if (!authorId && !contactId) {
      throw new Error('Mensagem deve ter um autor ou contato');
    }

    if (type === MessageType.TEXT && !content) {
      throw new Error('Mensagem de texto vazia');
    }

    if (type !== MessageType.TEXT && !fileUrl) {
      throw new Error('Arquivo da mensagem não informado');
    }

    if (authorId) {
      const author = await this.prisma.user.findFirst({
        where: {
          id: authorId,
          tenantId,
        },
        select: {
          id: true,
          name: true,
        },
      });

      if (!author) {
        throw new Error('Usuário autor não encontrado nesta empresa');
      }
    }

    const conversation = await this.prisma.conversation.findFirst({
      where: {
        id: conversationId,
        tenantId,
      },
      include: {
        contact: {
          select: {
            id: true,
            name: true,
            avatarUrl: true,
          },
        },
        group: true,
        channel: true,
      },
    });

    if (!conversation) {
      throw new Error('Conversa não encontrada');
    }

    const message = await this.prisma.message.create({
      data: {
        type,
        content,
        interactive: data.interactive,
        fileUrl,
        fileName,
        mimeType,
        fileSize: data.fileSize ?? null,
        audioDuration: data.audioDuration ?? null,
        videoDuration: data.videoDuration ?? null,
        tenantId,
        conversationId,
        authorId,
        contactId,
        whatsappMessageId: data.whatsappMessageId ?? null,
        telegramMessageId: data.telegramMessageId ?? null,
        isFromMe: data.isFromMe ?? false,
        replyToId: data.replyToId ?? null,
      },
      include: {
        reactions: {
          select: {
            id: true,
            emoji: true,
            contactId: true,
            authorId: true,
          },
        },
        author: {
          select: {
            id: true,
            name: true,
          },
        },
        contact: {
          select: {
            id: true,
            name: true,
          },
        },
        replyTo: {
          select: {
            id: true,
            content: true,
            type: true,
            fileName: true,
            authorId: true,
            contactId: true,
            author: {
              select: {
                id: true,
                name: true,
              },
            },
            contact: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    });

    return {
      ...message,
      channelId: conversation.channelId ?? null,
      isFromMe: message.isFromMe,
      conversation,
    };
  }

  async findConversationParticipants(
    conversationId: string,
    tenantId: string,
    authorId: string,
  ) {
    return this.prisma.conversationParticipant.findMany({
      where: {
        conversationId,
        tenantId,
        userId: {
          not: authorId,
        },
        leftAt: null,
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });
  }

  async addParticipant(data: {
    userId: string;
    conversationId: string;
    tenantId: string;
  }) {
    return this.prisma.conversationParticipant.upsert({
      where: {
        userId_conversationId: {
          userId: data.userId,
          conversationId: data.conversationId,
        },
      },
      update: {
        leftAt: null,
      },
      create: {
        userId: data.userId,
        conversationId: data.conversationId,
        tenantId: data.tenantId,
      },
    });
  }

  async markConversationAsRead(
    conversationId: string,
    userId: string,
    tenantId: string,
  ): Promise<void> {
    await this.prisma.conversationParticipant.updateMany({
      where: {
        conversationId,
        userId,
        tenantId,
      },
      data: {
        lastReadAt: new Date(),
      },
    });
  }

  async getConversationParticipants(conversationId: string, tenantId: string) {
    return this.prisma.conversationParticipant.findMany({
      where: {
        conversationId,
        tenantId,
      },
      select: {
        userId: true,
      },
    });
  }

  async sendReaction(data: {
    messageId: string;
    emoji: string;
    tenantId: string;
    authorId: string;
  }): Promise<void> {
    const message = await this.prisma.message.findFirst({
      where: {
        id: data.messageId,
        tenantId: data.tenantId,
      },
      include: {
        conversation: {
          include: {
            channel: true,
            group: true,
            contact: {
              include: {
                identities: true,
              },
            },
          },
        },
      },
    });

    if (!message?.conversation.channel) {
      throw new Error('Mensagem não pertence a um canal externo');
    }

    const recipient = this.resolveExternalRecipient(message.conversation);
    const provider = this.channelsFactory.getProvider(
      message.conversation.channel.type,
    );

    if (!provider.sendReaction) {
      throw new Error('Canal não suporta reações');
    }

    const targetMessageId =
      message.whatsappMessageId ?? message.telegramMessageId ?? '';

    await provider.sendReaction({
      channel: message.conversation.channel,
      to: recipient,
      targetWhatsappMessageId: targetMessageId,
      targetMessageId,
      emoji: data.emoji.trim(),
      isFromMe: message.isFromMe || Boolean(message.authorId),
    });

    const existing = await this.prisma.messageReaction.findUnique({
      where: {
        messageId_authorId: {
          messageId: message.id,
          authorId: data.authorId,
        },
      },
    });

    if (!data.emoji.trim()) {
      await this.prisma.messageReaction.deleteMany({
        where: { messageId: message.id, authorId: data.authorId },
      });
    } else {
      await this.prisma.messageReaction.upsert({
        where: {
          messageId_authorId: {
            messageId: message.id,
            authorId: data.authorId,
          },
        },
        update: { emoji: data.emoji.trim() },
        create: {
          messageId: message.id,
          authorId: data.authorId,
          tenantId: data.tenantId,
          emoji: data.emoji.trim(),
        },
      });
    }

    const reaction = data.emoji.trim()
      ? await this.prisma.messageReaction.findUnique({
          where: {
            messageId_authorId: {
              messageId: message.id,
              authorId: data.authorId,
            },
          },
        })
      : existing
        ? { ...existing, emoji: '' }
        : null;

    this.chatEvents.emitMessageReactionUpdated(
      message.conversationId,
      message.id,
      reaction
        ? {
            id: reaction.id,
            emoji: reaction.emoji,
            contactId: reaction.contactId,
            authorId: reaction.authorId,
          }
        : null,
    );
  }

  async sendExternalMessage(data: {
    conversationId: string;
    tenantId: string;
    authorId: string;
    message: string;
    buttons?: unknown;
    quotedMessageId?: string;
  }) {
    const conversationId = data.conversationId?.trim();
    const tenantId = data.tenantId?.trim();
    const authorId = data.authorId?.trim();
    const content = data.message?.trim();
    const buttons = validateQuickReplies(data.buttons);

    if (!conversationId) {
      throw new Error('ID da conversa é obrigatório');
    }

    if (!tenantId) {
      throw new Error('ID da empresa é obrigatório');
    }

    if (!authorId) {
      throw new Error('ID do autor é obrigatório');
    }

    if (!content) {
      throw new Error('Mensagem vazia');
    }

    const conversation = await this.prisma.conversation.findFirst({
      where: {
        id: conversationId,
        tenantId,
      },
      include: {
        contact: {
          include: {
            identities: true,
          },
        },
        group: true,
        channel: true,
      },
    });

    if (!conversation) {
      throw new Error('Conversa não encontrada');
    }

    let quotedContext: QuotedMessageContext | undefined;

    if (data.quotedMessageId) {
      const quotedMessage = await this.prisma.message.findFirst({
        where: {
          id: data.quotedMessageId,
          conversationId,
          tenantId,
        },
        include: {
          contact: {
            include: {
              identities: true,
            },
          },
          author: true,
        },
      });

      if (!quotedMessage) {
        throw new Error('Mensagem para resposta não encontrada');
      }

      quotedContext = this.buildQuotedMessageContext(
        quotedMessage,
        conversation.channel?.type,
      );
    }

    if (!conversation.channelId) {
      throw new Error('Essa conversa não possui canal externo');
    }

    const channel = conversation.channel;

    if (!channel) {
      throw new Error('Canal não encontrado');
    }

    if (channel.tenantId !== tenantId) {
      throw new Error('Canal não pertence à empresa');
    }

    const recipient = this.resolveExternalRecipient(conversation);

    if (conversation.group) {
      console.log('DESTINATÁRIO WHATSAPP - GRUPO:', {
        conversationId: conversation.id,
        groupId: conversation.group.id,
        groupName: conversation.group.name,
        externalId: recipient,
      });
    } else {
      console.log('DESTINATÁRIO WHATSAPP - INDIVIDUAL:', {
        conversationId: conversation.id,
        contactId: conversation.contact?.id,
        contactName: conversation.contact?.name,
        externalId: recipient,
      });
    }

    const provider = this.channelsFactory.getProvider(channel.type);

    const sendResult = await provider.sendMessage({
      channel,
      to: recipient,
      message: content,
      buttons,
      quoted: quotedContext,
    });

    const savedMessage = await this.saveMessageByConversation({
      conversationId: conversation.id,
      tenantId,
      authorId,
      type: MessageType.TEXT,
      content,
      interactive: buttons.length ? { buttons } : undefined,
      replyToId: data.quotedMessageId,
      isFromMe: true,
      whatsappMessageId:
        channel.type === 'WHATSAPP' ? (sendResult?.messageId ?? null) : null,
      telegramMessageId:
        channel.type === 'TELEGRAM' ? (sendResult?.messageId ?? null) : null,
    });

    const realtimeMessage = this.toRealtimeMessage(
      savedMessage,
      conversation.channelId,
    );

    this.chatEvents.emitNewMessage(conversation.id, realtimeMessage);
    this.chatEvents.emitConversationUpdated(
      tenantId,
      conversation,
      realtimeMessage,
    );

    return realtimeMessage;
  }

  async respondToButton(tenantId: string, authorId: string, conversationId: string, messageId: string, buttonId: string) {
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, tenantId, conversationId, deletedAt: null, deletes: { none: { userId: authorId } } },
      include: { conversation: { include: { channel: true, group: true, contact: { include: { identities: true } } } } },
    });
    if (!message?.conversation.channel || message.isFromMe) throw new Error('Mensagem interativa recebida não encontrada');
    const interactive = message.interactive as InteractiveMessage | null;
    const button = interactive?.buttons?.find((option) => option.id === buttonId);
    if (!button) throw new Error('Opção não encontrada nesta mensagem');
    const channel = message.conversation.channel;
    const provider = this.channelsFactory.getProvider(channel.type);
    const externalId = message.whatsappMessageId ?? message.telegramMessageId;
    if (!provider.respondToButton || !externalId) throw new Error('Canal não suporta essa resposta');
    const result = await provider.respondToButton({ channel, to: this.resolveExternalRecipient(message.conversation), messageId: externalId, button });
    if (!result?.messageId) return { success: true, notice: result?.notice };
    const saved = await this.saveMessageByConversation({
      tenantId, conversationId, authorId, content: button.label, replyToId: message.id, isFromMe: true,
      interactive: { buttons: [], selectedId: button.id },
      whatsappMessageId: channel.type === 'WHATSAPP' ? result.messageId : null,
      telegramMessageId: channel.type === 'TELEGRAM' ? result.messageId : null,
    });
    const realtime = this.toRealtimeMessage(saved, channel.id);
    this.chatEvents.emitNewMessage(conversationId, realtime);
    this.chatEvents.emitConversationUpdated(tenantId, message.conversation, realtime);
    return { success: true };
  }

  async sendExternalAttachment(data: {
    conversationId: string;
    tenantId: string;
    authorId: string;

    filePath: string;
    fileUrl: string;

    fileName: string;
    mimeType: string;
    fileSize: number;

    type: MessageType;

    caption?: string;
    quotedMessageId?: string;

    audioDuration?: number;
    videoDuration?: number;
  }) {
    const conversationId = data.conversationId?.trim();
    const tenantId = data.tenantId?.trim();
    const authorId = data.authorId?.trim();

    if (!conversationId) {
      throw new Error('ID da conversa é obrigatório');
    }

    if (!tenantId) {
      throw new Error('ID da empresa é obrigatório');
    }

    if (!authorId) {
      throw new Error('ID do autor é obrigatório');
    }

    if (!data.filePath) {
      throw new Error('Caminho do arquivo não informado');
    }

    if (!data.fileUrl) {
      throw new Error('URL do arquivo não informada');
    }

    if (!data.fileName) {
      throw new Error('Nome do arquivo não informado');
    }

    if (!data.mimeType) {
      throw new Error('MIME type não informado');
    }

    const conversation = await this.prisma.conversation.findFirst({
      where: {
        id: conversationId,
        tenantId,
      },
      include: {
        contact: {
          include: {
            identities: true,
          },
        },
        group: true,
        channel: true,
      },
    });

    if (!conversation) {
      throw new Error('Conversa não encontrada');
    }

    if (!conversation.channelId || !conversation.channel) {
      throw new Error('Essa conversa não possui canal externo');
    }

    if (conversation.channel.tenantId !== tenantId) {
      throw new Error('Canal não pertence à empresa');
    }

    const recipient = this.resolveExternalRecipient(conversation);

    let quotedContext: QuotedMessageContext | undefined;

    if (data.quotedMessageId) {
      const quotedMessage = await this.prisma.message.findFirst({
        where: {
          id: data.quotedMessageId,
          conversationId,
          tenantId,
        },
        include: {
          contact: {
            include: {
              identities: true,
            },
          },
          author: true,
        },
      });

      if (!quotedMessage) {
        throw new Error('Mensagem para resposta não encontrada');
      }

      quotedContext = this.buildQuotedMessageContext(
        quotedMessage,
        conversation.channel.type,
      );
    }

    const provider = this.channelsFactory.getProvider(
      conversation.channel.type,
    );

    if (!provider.sendAttachment) {
      throw new Error('O canal não suporta envio de anexos');
    }

    const sendResult = await provider.sendAttachment({
      channel: conversation.channel,
      to: recipient,
      type: data.type,
      filePath: data.filePath,
      fileName: data.fileName,
      mimeType: data.mimeType,
      caption: data.caption,
      quoted: quotedContext,
    });

    const savedMessage = await this.saveMessageByConversation({
      conversationId: conversation.id,
      tenantId,
      authorId,
      type: data.type,
      content: data.caption,
      fileUrl: data.fileUrl,
      fileName: data.fileName,
      mimeType: data.mimeType,
      fileSize: data.fileSize,
      audioDuration: data.audioDuration,
      videoDuration: data.videoDuration,
      replyToId: data.quotedMessageId,
      isFromMe: true,
      whatsappMessageId:
        conversation.channel.type === 'WHATSAPP'
          ? (sendResult?.messageId ?? null)
          : null,
      telegramMessageId:
        conversation.channel.type === 'TELEGRAM'
          ? (sendResult?.messageId ?? null)
          : null,
    });

    const realtimeMessage = this.toRealtimeMessage(
      savedMessage,
      conversation.channelId,
    );

    this.chatEvents.emitNewMessage(conversation.id, realtimeMessage);
    this.chatEvents.emitConversationUpdated(
      tenantId,
      conversation,
      realtimeMessage,
    );

    return realtimeMessage;
  }

  private toRealtimeMessage(
    savedMessage: {
      id: string;
      tenantId: string;
      conversationId: string;
      authorId: string | null;
      contactId?: string | null;
      replyToId?: string | null;
      isFromMe?: boolean;
      author: { id: string; name: string } | null;
      contact?: {
        id: string;
        name: string | null;
        avatarUrl?: string | null;
      } | null;
      replyTo?: unknown;
      type: string;
      status?: string;
      content: string | null;
      interactive?: Prisma.JsonValue;
      fileUrl: string | null;
      fileName: string | null;
      mimeType: string | null;
      fileSize: number | null;
      audioDuration: number | null;
      videoDuration: number | null;
      createdAt: Date;
      channelId?: string | null;
      conversation?: { channelId?: string | null } | null;
    },
    channelId?: string | null,
  ) {
    return {
      id: savedMessage.id,
      tenantId: savedMessage.tenantId,
      conversationId: savedMessage.conversationId,
      channelId:
        channelId ??
        savedMessage.channelId ??
        savedMessage.conversation?.channelId ??
        null,
      authorId: savedMessage.authorId,
      contactId: savedMessage.contactId ?? null,
      replyToId: savedMessage.replyToId ?? null,
      isFromMe: savedMessage.isFromMe ?? Boolean(savedMessage.authorId),
      author: savedMessage.author
        ? {
            id: savedMessage.author.id,
            name: savedMessage.author.name,
          }
        : null,
      contact: savedMessage.contact
        ? {
            id: savedMessage.contact.id,
            name: savedMessage.contact.name,
            avatarUrl: savedMessage.contact.avatarUrl ?? null,
          }
        : null,
      replyTo: savedMessage.replyTo ?? null,
      type: savedMessage.type,
      status: savedMessage.status ?? 'SENT',
      content: savedMessage.content,
      interactive: savedMessage.interactive,
      fileUrl: savedMessage.fileUrl,
      fileName: savedMessage.fileName,
      mimeType: savedMessage.mimeType,
      fileSize: savedMessage.fileSize,
      audioDuration: savedMessage.audioDuration,
      videoDuration: savedMessage.videoDuration,
      createdAt: savedMessage.createdAt,
    };
  }

  private buildQuotedMessageContext(
    quotedMessage: {
      whatsappMessageId: string | null;
      telegramMessageId: string | null;
      content: string | null;
      type: MessageType;
      fileName: string | null;
      authorId: string | null;
      contact: {
        identities: {
          channel: ChannelType;
          externalId: string;
        }[];
      } | null;
    },
    channelType?: ChannelType | null,
  ): QuotedMessageContext | undefined {
    if (channelType === 'WHATSAPP' && quotedMessage.whatsappMessageId) {
      const senderPhone = quotedMessage.contact?.identities.find(
        (identity) => identity.channel === 'WHATSAPP',
      )?.externalId;
      const senderJid = senderPhone
        ? `${senderPhone.replace(/\D/g, '')}@s.whatsapp.net`
        : undefined;

      return {
        whatsappMessageId: quotedMessage.whatsappMessageId,
        content: quotedMessage.content,
        type: quotedMessage.type,
        fileName: quotedMessage.fileName,
        senderJid,
        fromMe: Boolean(quotedMessage.authorId),
      };
    }

    if (channelType === 'TELEGRAM' && quotedMessage.telegramMessageId) {
      return {
        telegramMessageId: quotedMessage.telegramMessageId,
        content: quotedMessage.content,
        type: quotedMessage.type,
        fileName: quotedMessage.fileName,
        fromMe: Boolean(quotedMessage.authorId),
      };
    }

    return undefined;
  }

  private resolveExternalRecipient(conversation: {
    channel: {
      type: ChannelType;
    } | null;

    group: {
      externalId: string;
    } | null;

    contact: {
      identities: {
        channel: ChannelType;
        externalId: string;
      }[];
    } | null;
  }): string {
    if (conversation.channel?.type === 'WHATSAPP' && conversation.group) {
      const externalId = conversation.group.externalId?.trim();

      if (!externalId) {
        throw new Error('Grupo não possui identificador WhatsApp');
      }

      return externalId;
    }

    const identity = conversation.contact?.identities.find(
      (contactIdentity) =>
        contactIdentity.channel === conversation.channel?.type,
    );

    if (!identity) {
      throw new Error('Contato não possui identidade para este canal');
    }

    const externalId = identity.externalId?.trim();

    if (!externalId) {
      throw new Error('Identidade do canal não possui identificador');
    }

    return externalId;
  }

  private resolveWhatsAppRecipient(conversation: {
    group: {
      externalId: string;
    } | null;

    contact: {
      identities: {
        externalId: string;
      }[];
    } | null;
  }): string {
    if (conversation.group) {
      const externalId = conversation.group.externalId?.trim();

      if (!externalId) {
        throw new Error('Grupo não possui identificador WhatsApp');
      }

      return externalId;
    }

    const identity = conversation.contact?.identities[0];

    if (!identity?.externalId?.trim()) {
      throw new Error('Contato não possui identidade WhatsApp');
    }

    return identity.externalId.trim();
  }
}
