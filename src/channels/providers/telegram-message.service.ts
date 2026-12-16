import { InteractiveMessage, QuickReply } from './quick-replies';
import { forwardRef, Inject, Injectable, Logger } from '@nestjs/common';
import { ChannelType, MessageType, Prisma } from '@prisma/client';

import { ChatEventsService } from 'src/chat/chat-events.service';
import { ChatService } from 'src/chat/chat.service';
import { PrismaService } from 'src/database/prisma.service';
import {
  DeletedMessageEvent,
  MessageReadEvent,
  NewMessageEvent,
} from 'teleproto/events';
import { Api } from 'teleproto/tl';
import { TelegramSessionManager } from './telegram-session.manager';
import { extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeUploadFile } from 'src/common/write-upload-file';

@Injectable()
export class TelegramMessageService {
  private readonly logger = new Logger(TelegramMessageService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => ChatService))
    private readonly chatService: ChatService,
    private readonly chatEvents: ChatEventsService,
    private readonly sessions: TelegramSessionManager,
  ) {}

  emitQrCode(channelId: string, loginUrl: string, expires: number): void {
    this.chatEvents.emitTelegramQr(channelId, loginUrl, expires);
  }

  async process(channelId: string, event: NewMessageEvent): Promise<void> {
    const telegramMessage = event.message;
    const text = telegramMessage.message?.trim();
    const messageType = this.getMessageType(telegramMessage);

    if (!telegramMessage || (!text && !messageType)) {
      return;
    }

    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
    });

    if (!channel || channel.type !== ChannelType.TELEGRAM) {
      return;
    }

    const telegramMessageId = telegramMessage.id.toString();
    const replyToTelegramMessageId = telegramMessage.replyToMsgId
      ? telegramMessage.replyToMsgId.toString()
      : undefined;
    const existing = await this.prisma.message.findFirst({
      where: {
        telegramMessageId,
        conversation: { channelId },
      },
    });

    if (existing) {
      return;
    }

    const media = messageType
      ? await this.saveTelegramMedia(channelId, telegramMessage, messageType)
      : null;

    const externalId = event.chatId?.toString();

    if (!externalId) {
      return;
    }

    const sender = telegramMessage.out
      ? null
      : await telegramMessage.getSender();
    const chat = await event.getChat();
    const contactName = telegramMessage.out
      ? this.getContactName(chat, externalId)
      : this.getContactName(sender, externalId);
    const contact = await this.findOrCreateContact(
      channel.tenantId,
      externalId,
      contactName,
      telegramMessage.out,
    );

    let conversation = await this.prisma.conversation.findFirst({
      where: {
        tenantId: channel.tenantId,
        channelId,
        contactId: contact.id,
      },
      include: { contact: true, channel: true },
    });

    if (!conversation) {
      conversation = await this.prisma.conversation.create({
        data: {
          tenantId: channel.tenantId,
          channelId,
          contactId: contact.id,
          name: contact.name ?? externalId,
        },
        include: { contact: true, channel: true },
      });
    }

    let replyToId: string | null = null;

    if (replyToTelegramMessageId) {
      const quotedMessage = await this.prisma.message.findFirst({
        where: {
          telegramMessageId: replyToTelegramMessageId,
          tenantId: channel.tenantId,
          conversationId: conversation.id,
        },
        select: { id: true },
      });

      if (quotedMessage) {
        replyToId = quotedMessage.id;
      }
    }

    const savedMessage = await this.chatService.saveMessageByConversation({
      conversationId: conversation.id,
      tenantId: channel.tenantId,
      contactId: contact.id,
      type: messageType ?? MessageType.TEXT,
      content: text || null,
      interactive: this.parseButtons(telegramMessage.replyMarkup),
      fileUrl: media?.fileUrl ?? null,
      fileName: media?.fileName ?? null,
      mimeType: media?.mimeType ?? null,
      fileSize: media?.fileSize ?? null,
      audioDuration: media?.audioDuration ?? null,
      videoDuration: media?.videoDuration ?? null,
      telegramMessageId,
      replyToId,
      isFromMe: Boolean(telegramMessage.out),
    });

    await this.prisma.conversation.update({
      where: { id: conversation.id },
      data: { updatedAt: new Date() },
    });

    const realtimeMessage = {
      id: savedMessage.id,
      tenantId: savedMessage.tenantId,
      conversationId: savedMessage.conversationId,
      channelId,
      authorId: null,
      isFromMe: Boolean(telegramMessage.out),
      author: null,
      contact: contact
        ? {
            id: contact.id,
            name: contact.name,
            avatarUrl: contact.avatarUrl ?? null,
          }
        : null,
      replyToId: savedMessage.replyToId ?? null,
      replyTo: savedMessage.replyTo
        ? {
            id: savedMessage.replyTo.id,
            content: savedMessage.replyTo.content,
            type: savedMessage.replyTo.type,
            fileName: savedMessage.replyTo.fileName,
            authorId: savedMessage.replyTo.authorId,
            author: savedMessage.replyTo.author
              ? {
                  id: savedMessage.replyTo.author.id,
                  name: savedMessage.replyTo.author.name,
                }
              : null,
            contact: savedMessage.replyTo.contact
              ? {
                  id: savedMessage.replyTo.contact.id,
                  name: savedMessage.replyTo.contact.name,
                }
              : null,
          }
        : null,
      type: savedMessage.type,
      status: savedMessage.status,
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

    this.chatEvents.emitNewMessage(conversation.id, realtimeMessage);
    this.chatEvents.emitConversationUpdated(
      channel.tenantId,
      conversation,
      realtimeMessage,
    );

    this.logger.log(`Mensagem Telegram salva: ${savedMessage.id}`);
  }

  private parseButtons(
    markup?: Api.TypeReplyMarkup,
  ): InteractiveMessage | undefined {
    if (
      !(markup instanceof Api.ReplyInlineMarkup) &&
      !(markup instanceof Api.ReplyKeyboardMarkup)
    )
      return undefined;
    const buttons: QuickReply[] = [];
    for (const [rowIndex, row] of markup.rows.entries()) {
      for (const [column, button] of row.buttons.entries()) {
        const id = `${rowIndex}:${column}`;
        if (
          button instanceof Api.KeyboardInlineButton &&
          button.type instanceof Api.InlineButtonTypeCallback &&
          !button.type.requiresPassword
        ) {
          buttons.push({
            id,
            label: button.text,
            kind: 'callback',
            data: button.type.data.toString('base64'),
          });
        } else if (
          button instanceof Api.KeyboardButton &&
          button.type instanceof Api.ButtonTypeDefault
        ) {
          buttons.push({ id, label: button.text, kind: 'reply' });
        }
      }
    }
    return buttons.length ? { buttons } : undefined;
  }

  async processReactionUpdate(
    channelId: string,
    update: Api.UpdateMessageReactions,
  ): Promise<void> {
    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
      select: { tenantId: true },
    });

    if (!channel) {
      return;
    }

    const externalId = this.resolveTelegramPeerExternalId(update.peer);
    if (!externalId) return;
    const message = await this.prisma.message.findFirst({
      where: {
        telegramMessageId: String(update.msgId),
        tenantId: channel.tenantId,
        conversation: {
          channelId,
          contact: {
            identities: {
              some: {
                channel: 'TELEGRAM',
                externalId,
                tenantId: channel.tenantId,
              },
            },
          },
        },
      },
      select: { id: true, conversationId: true, conversation: { select: { contactId: true } } },
    });
    if (!message) return;
    let snapshot = update.reactions;
    if (snapshot.min) {
      const client = this.sessions.getClient(channelId);
      if (!client) return;
      const [remote] = await client.getMessages(update.peer, {
        ids: [update.msgId],
      });
if (remote?.reactions) snapshot = remote.reactions;
    }
    const client = this.sessions.getClient(channelId);
    const self = client ? await client.getMe() : null;
    const recent = snapshot.recentReactions ?? [];
    const current = new Map<string, string[]>();
    const emojiText = (reaction: Api.TypeReaction): string => reaction instanceof Api.ReactionEmoji
      ? reaction.emoticon : reaction instanceof Api.ReactionCustomEmoji ? `custom:${reaction.documentId.toString()}` : '';
    for (const entry of recent) {
      const actor = this.resolveTelegramPeerExternalId(entry.peerId);
      if (!actor || actor === self?.id.toString()) continue;
      const emoji =
        entry.reaction instanceof Api.ReactionEmoji
          ? entry.reaction.emoticon
          : entry.reaction instanceof Api.ReactionCustomEmoji
            ? `custom:${entry.reaction.documentId.toString()}`
            : '';
      const identity = await this.prisma.contactIdentity.findUnique({
        where: {
          tenantId_channel_externalId: {
            tenantId: channel.tenantId,
            channel: 'TELEGRAM',
            externalId: actor,
          },
        },
        select: { contactId: true },
      });
      if (!identity) continue;
      current.set(
        identity.contactId,
        [...(current.get(identity.contactId) ?? []), emoji].filter(Boolean),
      );
    }
    if (update.peer instanceof Api.PeerUser && !snapshot.min && message.conversation?.contactId) {
      const incoming = snapshot.results.filter((result) =>
        result.count > (result.chosenOrder !== undefined ? 1 : 0),
      ).map((result) => emojiText(result.reaction)).filter(Boolean);
      current.set(message.conversation.contactId, incoming);
    }
    const total = snapshot.results.reduce(
      (sum, result) => sum + result.count,
      0,
    );
    const existing = await this.prisma.messageReaction.findMany({
      where: { messageId: message.id, contactId: { not: null } },
    });
    // Uma lista recente parcial não prova que os participantes ausentes removeram a reação.
    if (total === 0 || recent.length === total) {
      for (const old of existing) {
        if (old.contactId && !current.has(old.contactId))
          current.set(old.contactId, []);
      }
    }
    for (const [contactId, emojis] of current) {
      const emoji = [...new Set(emojis)].join(' ');
      const old = existing.find((reaction) => reaction.contactId === contactId);
      if (old?.emoji === emoji) continue;
      if (!emoji) {
        if (!old) continue;
        await this.prisma.messageReaction.deleteMany({ where: { id: old.id } });
        this.chatEvents.emitMessageReactionUpdated(
          message.conversationId,
          message.id,
          { ...old, emoji: '' },
        );
        continue;
      }
      const reaction = await this.prisma.messageReaction.upsert({
        where: { messageId_contactId: { messageId: message.id, contactId } },
        update: { emoji },
        create: {
          messageId: message.id,
          tenantId: channel.tenantId,
          contactId,
          emoji,
        },
      });
      this.chatEvents.emitMessageReactionUpdated(
        message.conversationId,
        message.id,
        reaction,
      );
    }
  }

  private resolveTelegramPeerExternalId(peer: Api.TypePeer): string | null {
    if (peer instanceof Api.PeerUser) {
      return String(peer.userId);
    }

    if (peer instanceof Api.PeerChat) {
      return `-${peer.chatId.toString()}`;
    }

    if (peer instanceof Api.PeerChannel) {
      return `-100${peer.channelId.toString()}`;
    }

    return null;
  }

  async processReadEvent(
    channelId: string,
    event: MessageReadEvent,
  ): Promise<void> {
    if (!event.outbox || !event.isRead) {
      return;
    }

    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
      select: { tenantId: true },
    });

    if (!channel) {
      return;
    }

    const result = await this.resolveReadTargetMessages(
      channel.tenantId,
      channelId,
      event,
    );

    if (result.length === 0) {
      return;
    }

    for (const message of result) {
      if (message.status === 'READ') {
        continue;
      }

      await this.prisma.message.update({
        where: { id: message.id },
        data: { status: 'READ' },
      });

      this.chatEvents.emitMessageStatusUpdated(
        message.conversationId,
        message.id,
        'READ',
      );
    }
  }

  private async resolveReadTargetMessages(
    tenantId: string,
    channelId: string,
    event: MessageReadEvent,
  ) {
    const targetConversationIds = await this.resolveConversationIdsForReadEvent(
      tenantId,
      channelId,
      event,
    );

    const matchingIds = new Set(
      event.messageIds.map((value) => value.toString()),
    );

    const messages = await this.prisma.message.findMany({
      where: {
        tenantId,
        conversationId: { in: targetConversationIds },
        isFromMe: true,
        telegramMessageId: { not: null },
      },
      select: {
        id: true,
        conversationId: true,
        status: true,
        telegramMessageId: true,
      },
    });

    return messages.filter((message) => {
      const telegramMessageId = message.telegramMessageId;

      if (!telegramMessageId) {
        return false;
      }

      const numericId = Number.parseInt(telegramMessageId, 10);

      if (Number.isNaN(numericId)) {
        return false;
      }

      if (matchingIds.size > 0) {
        return matchingIds.has(String(numericId));
      }

      if (event.maxId <= 0) {
        return false;
      }

      return numericId <= event.maxId;
    });
  }

  private async resolveConversationIdsForReadEvent(
    tenantId: string,
    channelId: string,
    event: MessageReadEvent,
  ): Promise<string[]> {
    const chatExternalId = event.chatId?.toString();

    if (chatExternalId) {
      const identity = await this.prisma.contactIdentity.findFirst({
        where: {
          tenantId,
          channel: 'TELEGRAM',
          externalId: chatExternalId,
        },
        select: { contactId: true },
      });

      if (identity) {
        const conversation = await this.prisma.conversation.findFirst({
          where: {
            tenantId,
            channelId,
            contactId: identity.contactId,
          },
          select: { id: true },
        });

        if (conversation) {
          return [conversation.id];
        }
      }
    }

    const conversations = await this.prisma.conversation.findMany({
      where: {
        tenantId,
        channelId,
      },
      select: { id: true },
    });

    return conversations.map((conversation) => conversation.id);
  }

  private getContactName(sender: any, fallback: string): string {
    const name = [sender?.firstName, sender?.lastName]
      .filter(Boolean)
      .join(' ');

    return name || sender?.username || sender?.title || fallback;
  }

  async processEdited(
    channelId: string,
    event: NewMessageEvent,
  ): Promise<void> {
    const telegramMessage = event.message;
    if (!telegramMessage) return;
    const telegramMessageId = telegramMessage?.id?.toString();

    if (!telegramMessageId) {
      return;
    }

    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
      select: { tenantId: true },
    });

    if (!channel) {
      return;
    }

    const message = await this.prisma.message.findFirst({
      where: {
        telegramMessageId,
        tenantId: channel.tenantId,
        conversation: {
          channelId,
          contact: {
            identities: {
              some: {
                channel: 'TELEGRAM',
                externalId: event.chatId?.toString() ?? '',
                tenantId: channel.tenantId,
              },
            },
          },
        },
      },
      select: { id: true, conversationId: true, type: true },
    });

    if (!message) {
      return;
    }

    if (typeof telegramMessage.message !== 'string') return;
    const newContent = telegramMessage.message.trim() || null;
    if (!newContent && message.type === 'TEXT') return;
    const editedAt = new Date(
      (telegramMessage.editDate ?? Math.floor(Date.now() / 1000)) * 1000,
    );

    await this.prisma.message.update({
      where: { id: message.id },
      data: {
        content: newContent,
        editedAt,
      },
    });

    this.chatEvents.emitMessageEdited(message.conversationId, message.id, {
      content: newContent,
      editedAt: editedAt.toISOString(),
    });

    this.logger.log(`Mensagem Telegram editada: ${message.id}`);
  }

  async processDeleted(
    channelId: string,
    event: DeletedMessageEvent,
  ): Promise<void> {
    if (!event.deletedIds.length) {
      return;
    }

    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
      select: { tenantId: true },
    });

    if (!channel) {
      return;
    }

    const messages = await this.prisma.message.findMany({
      where: {
        tenantId: channel.tenantId,
        conversation: {
          channelId,
          contact: {
            identities: {
              some: {
                channel: 'TELEGRAM',
                ...(event.chatId
                  ? { externalId: event.chatId.toString() }
                  : { externalId: { not: { startsWith: '-100' } } }),
              },
            },
          },
        },
        telegramMessageId: {
          in: event.deletedIds.map((id) => id.toString()),
        },
        deletedAt: null,
      },
      select: { id: true, conversationId: true },
    });

    const now = new Date();

    for (const message of messages) {
      await this.prisma.message.update({
        where: { id: message.id },
        data: { deletedAt: now },
      });

      this.chatEvents.emitMessageDeleted(message.conversationId, message.id, {
        deletedAt: now.toISOString(),
        mode: 'everyone',
      });
    }

    if (messages.length) {
      this.logger.log(
        `Mensagens Telegram apagadas (recebidas): ${messages.length}`,
      );
    }
  }

  private getMessageType(
    message: NewMessageEvent['message'],
  ): MessageType | null {
    if (message.photo) {
      return MessageType.IMAGE;
    }

    if (message.voice || message.audio) {
      return MessageType.AUDIO;
    }

    if (message.video || message.videoNote || message.gif) {
      return MessageType.VIDEO;
    }

    if (message.sticker) {
      return MessageType.STICKER;
    }

    if (message.document) {
      return MessageType.FILE;
    }

    return null;
  }

  private async saveTelegramMedia(
    channelId: string,
    message: NewMessageEvent['message'],
    type: MessageType,
  ) {
    const content = await message.downloadMedia();

    if (!content || typeof content === 'string') {
      throw new Error(`Mídia Telegram não pôde ser baixada: ${channelId}`);
    }

    const file = message.file;
    const originalName = typeof file?.name === 'string' ? file.name.trim() : '';
    const extension = extname(originalName) || this.getDefaultExtension(type);
    const fileName = `${randomUUID()}${extension}`;
    const directory = join(process.cwd(), 'uploads', 'chat', 'telegram');
    await writeUploadFile(join(directory, fileName), content);

    const fileSize = Buffer.isBuffer(content) ? content.length : undefined;

    return {
      fileUrl: `/uploads/chat/telegram/${fileName}`,
      fileName: originalName || fileName,
      mimeType: file?.mimeType || this.getDefaultMimeType(type),
      fileSize,
      audioDuration: this.extractTelegramDuration(message, MessageType.AUDIO),
      videoDuration: this.extractTelegramDuration(message, MessageType.VIDEO),
    };
  }

  private extractTelegramDuration(
    message: NewMessageEvent['message'],
    expectedType: MessageType,
  ): number | undefined {
    const document = message.document;
    if (!(document instanceof Api.Document)) return undefined;
    for (const attribute of document.attributes) {
      if (
        (expectedType === MessageType.AUDIO &&
          attribute instanceof Api.DocumentAttributeAudio) ||
        (expectedType === MessageType.VIDEO &&
          attribute instanceof Api.DocumentAttributeVideo)
      ) {
        const duration = attribute.duration;
        if (Number.isFinite(duration) && duration >= 0) return duration;
      }
    }
    return undefined;
  }

  private getDefaultExtension(type: MessageType): string {
    switch (type) {
      case MessageType.IMAGE:
        return '.jpg';
      case MessageType.VIDEO:
        return '.mp4';
      case MessageType.AUDIO:
        return '.ogg';
      case MessageType.STICKER:
        return '.webp';
      default:
        return '.bin';
    }
  }

  private getDefaultMimeType(type: MessageType): string {
    switch (type) {
      case MessageType.IMAGE:
        return 'image/jpeg';
      case MessageType.VIDEO:
        return 'video/mp4';
      case MessageType.AUDIO:
        return 'audio/ogg';
      case MessageType.STICKER:
        return 'image/webp';
      default:
        return 'application/octet-stream';
    }
  }

  private async findOrCreateContact(
    tenantId: string,
    externalId: string,
    name: string,
    preserveExistingName = false,
  ) {
    const identity = await this.prisma.contactIdentity.findUnique({
      where: {
        tenantId_channel_externalId: {
          tenantId,
          channel: ChannelType.TELEGRAM,
          externalId,
        },
      },
      include: { contact: true },
    });

    if (identity) {
      if (!preserveExistingName && identity.contact.name !== name) {
        return this.prisma.contact.update({
          where: { id: identity.contactId },
          data: { name },
        });
      }

      return identity.contact;
    }

    const contact = await this.prisma.contact.create({
      data: { tenantId, name },
    });

    try {
      await this.prisma.contactIdentity.create({
        data: {
          tenantId,
          contactId: contact.id,
          channel: ChannelType.TELEGRAM,
          externalId,
        },
      });

      return contact;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const existingIdentity = await this.prisma.contactIdentity.findUnique({
          where: {
            tenantId_channel_externalId: {
              tenantId,
              channel: ChannelType.TELEGRAM,
              externalId,
            },
          },
          include: { contact: true },
        });

        if (existingIdentity) {
          await this.prisma.contact.delete({ where: { id: contact.id } });
          return existingIdentity.contact;
        }
      }

      throw error;
    }
  }
}
