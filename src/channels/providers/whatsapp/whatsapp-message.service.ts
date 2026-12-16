import { parseWhatsAppInteractive } from '../quick-replies';
import { Injectable, Logger } from '@nestjs/common';
import { MessageType, Prisma } from '@prisma/client';

import { ChatEventsService } from 'src/chat/chat-events.service';
import { PrismaService } from 'src/database/prisma.service';

import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeUploadFile } from 'src/common/write-upload-file';

import type {
  MessageUserReceiptUpdate,
  WAMessage,
  WAMessageUpdate,
} from '@whiskeysockets/baileys';

import { WhatsAppSessionManager } from './whatsapp-session.manager';
import { readWhatsAppEdit } from './whatsapp-message-events';
import { normalizeMessageContent } from '@whiskeysockets/baileys';
import { prepareChatMedia } from 'src/common/prepare-chat-media';

export interface WhatsAppProviderMessage {
  phone?: string;
  pushName?: string;
  text?: string;
  fromMe?: boolean;

  groupJid?: string;
  groupName?: string;

  participantJid?: string;
  participantAlt?: string;

  raw?: WAMessage;
}

interface ParsedWhatsAppMessage {
  channelId: string;

  remoteJid: string;
  remoteJidAlt: string;

  phone: string;
  pushName: string;

  fromMe: boolean;

  text: string;

  type: MessageType | 'NEWSLETTER';

  isGroup: boolean;
  isNewsletter: boolean;

  groupJid?: string;
  groupName?: string;

  participantJid?: string;
  participantAlt?: string;

  whatsappMessageId: string;
  quotedWhatsAppMessageId?: string;

  fileName?: string;
  mimeType?: string;
  fileSize?: number;
  audioDuration?: number;
  videoDuration?: number;

  raw: WAMessage;
}

@Injectable()
export class WhatsAppMessageService {
  private readonly logger = new Logger(WhatsAppMessageService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly chatEvents: ChatEventsService,
    private readonly sessionManager: WhatsAppSessionManager,
  ) {}

  async process(
    channelId: string,
    message: WhatsAppProviderMessage,
  ): Promise<void> {
    this.logger.debug(`Processando mensagem WhatsApp no canal ${channelId}`);
    if (message.raw) {
      const edit = readWhatsAppEdit(message.raw.message, message.raw.key);
      if (edit.isEdit) {
        if (edit.edited) await this.processEdit(channelId, edit.edited.key, edit.edited);
        return;
      }
      const reaction = normalizeMessageContent(message.raw.message)?.reactionMessage;
      if (reaction) {
        if (reaction.key) await this.processReaction(channelId, reaction.key, reaction.text ?? '', message.raw.key);
        return;
      }
    }

    const channel = await this.prisma.channel.findUnique({
      where: {
        id: channelId,
      },
    });

    if (!channel) {
      this.logger.warn(`Canal ${channelId} não encontrado`);
      return;
    }

    const parsed = this.parseMessage(channelId, message);
    if (parsed.type === MessageType.TEXT && !parsed.text.trim() && !parseWhatsAppInteractive(parsed.raw.message).interactive?.buttons.length) {
      this.logger.debug(`Evento sem conteúdo de mensagem ignorado: ${parsed.whatsappMessageId}`);
      return;
    }

    if (this.isReactionMessage(parsed.raw)) {
      this.logger.debug(
        `Evento de reação ignorado no fluxo de mensagem: ${parsed.whatsappMessageId}`,
      );

      return;
    }

    if (parsed.fromMe) {
      const existingSentMessage = await this.prisma.message.findFirst({
        where: {
          whatsappMessageId: parsed.whatsappMessageId,
          tenantId: channel.tenantId,
          conversation: {
            channelId: channel.id,
          },
        },
      });

      if (existingSentMessage) {
        this.logger.debug(
          `Mensagem enviada pela API já persistida: ${parsed.whatsappMessageId}`,
        );
      }

      this.logger.debug(
        `Mensagem própria ignorada para evitar criar contato: ${parsed.whatsappMessageId}`,
      );

      return;
    }

    if (parsed.isNewsletter) {
      this.logger.debug(`Mensagem de newsletter ignorada: ${parsed.remoteJid}`);
      return;
    }

    if (!parsed.phone && !parsed.isGroup) {
      this.logger.warn(
        `Não foi possível identificar telefone. remoteJid=${parsed.remoteJid}`,
      );
      return;
    }

    const fileUrl = await this.processMedia(channelId, parsed);

    this.logParsedMessage(parsed);

    const { conversation, contactId } = await this.resolveConversation(
      channel.tenantId,
      channel.id,
      parsed,
    );

    let replyToId: string | null = null;

    if (parsed.quotedWhatsAppMessageId) {
      const quotedMessage = await this.prisma.message.findFirst({
        where: {
          whatsappMessageId: parsed.quotedWhatsAppMessageId,
          tenantId: channel.tenantId,
          conversationId: conversation.id,
        },
        select: {
          id: true,
        },
      });

      if (quotedMessage) {
        replyToId = quotedMessage.id;
      }
    }

    const savedMessage = await this.prisma.message.create({
      data: {
        tenantId: channel.tenantId,
        conversationId: conversation.id,
        contactId,
        authorId: null,
        whatsappMessageId: parsed.whatsappMessageId,
        replyToId,
        type: parsed.type === 'NEWSLETTER' ? MessageType.TEXT : parsed.type,
        content: parsed.text || null,
        interactive: parseWhatsAppInteractive(parsed.raw.message).interactive,
        fileUrl: fileUrl ?? null,
        fileName: parsed.fileName ?? null,
        mimeType: parsed.mimeType ?? null,
        fileSize: parsed.fileSize ?? null,
        audioDuration: parsed.audioDuration ?? null,
        videoDuration: parsed.videoDuration ?? null,
      },
      include: {
        contact: true,
        author: true,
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

    this.logger.log(`Mensagem WhatsApp salva: ${savedMessage.id}`);

    const conversationWithContact = await this.prisma.conversation.findFirst({
      where: {
        id: conversation.id,
        tenantId: channel.tenantId,
      },
      select: {
        id: true,
        tenantId: true,
        channelId: true,
        name: true,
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
            avatarUrl: true,
          },
        },
      },
    });

    if (!conversationWithContact) {
      throw new Error('Conversa não encontrada após salvar mensagem');
    }

    const realtimeMessage = {
      id: savedMessage.id,
      tenantId: savedMessage.tenantId,
      conversationId: savedMessage.conversationId,
      channelId: conversationWithContact.channelId,
      authorId: savedMessage.authorId,
      isFromMe: savedMessage.isFromMe ?? false,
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
            avatarUrl: savedMessage.contact.avatarUrl,
          }
        : null,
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
      conversationWithContact,
      realtimeMessage,
    );

    this.logger.log(
      `Mensagem ${savedMessage.id} processada na conversa ${conversation.id}`,
    );
  }

  async processStatusUpdate(
    channelId: string,
    update: WAMessageUpdate,
  ): Promise<void> {
    const whatsappMessageId = update.key.id;
    const status = this.mapWhatsAppStatus(update.update.status);

    if (!whatsappMessageId || !status) {
      return;
    }

    const message = await this.prisma.message.findFirst({
      where: {
        whatsappMessageId,
        conversation: {
          channelId,
        },
      },
      select: {
        id: true,
        conversationId: true,
        status: true,
      },
    });

    if (!message || message.status === status) {
      return;
    }

    await this.prisma.message.update({
      where: {
        id: message.id,
      },
      data: {
        status,
      },
    });

    this.chatEvents.emitMessageStatusUpdated(
      message.conversationId,
      message.id,
      status,
    );
  }

  async processReceiptUpdate(
    channelId: string,
    update: MessageUserReceiptUpdate,
  ): Promise<void> {
    const whatsappMessageId = update.key.id;
    const receipt = update.receipt;
    const hasReadReceipt = Boolean(
      receipt.readTimestamp || receipt.playedTimestamp,
    );

    if (!whatsappMessageId || !hasReadReceipt) {
      return;
    }

    const message = await this.prisma.message.findFirst({
      where: {
        whatsappMessageId,
        conversation: {
          channelId,
        },
      },
      select: {
        id: true,
        conversationId: true,
        status: true,
      },
    });

    if (!message || message.status === 'READ') {
      return;
    }

    await this.prisma.message.update({
      where: {
        id: message.id,
      },
      data: {
        status: 'READ',
      },
    });

    this.chatEvents.emitMessageStatusUpdated(
      message.conversationId,
      message.id,
      'READ',
    );
  }

  async processReaction(
    channelId: string,
    key: WAMessage['key'],
    emoji: string,
    senderKey?: WAMessage['key'],
  ): Promise<void> {
// O eco de envio já é persistido pelo ChatService com o autor interno.
    if (!senderKey || senderKey.fromMe) return;
    const messageId = key?.id;
    let participantJid =
      senderKey.participantAlt ||
      senderKey.participant ||
      senderKey.remoteJidAlt ||
      senderKey.remoteJid;
    if (participantJid?.endsWith('@lid')) {
      participantJid = await this.sessionManager.getSession(channelId)?.signalRepository.lidMapping.getPNForLID(participantJid) ?? participantJid;
    }

    if (!messageId || !participantJid) {
      return;
    }

    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
      select: { tenantId: true },
    });

    if (!channel) {
      return;
    }

    const targetMessage = await this.prisma.message.findFirst({
      where: {
        whatsappMessageId: key?.id,
        tenantId: channel.tenantId,
        conversation: { channelId },
      },
      select: { id: true, conversationId: true, conversation: { select: { contactId: true, groupId: true } } },
    });

    if (!targetMessage) {
      return;
    }

    const externalId = this.normalizePhone(participantJid);
    let identity = await this.prisma.contactIdentity.findUnique({
      where: {
        tenantId_channel_externalId: {
          tenantId: channel.tenantId,
          channel: 'WHATSAPP',
          externalId,
        },
      },
      select: { contactId: true },
    });

    if (!identity && !participantJid.endsWith('@lid') && !participantJid.endsWith('@g.us')) {
      const contact = await this.findOrCreateContact(channel.tenantId, externalId);
      identity = { contactId: contact.id };
    }
    if (!identity && !targetMessage.conversation.groupId && targetMessage.conversation.contactId && !senderKey.participant) {
      identity = { contactId: targetMessage.conversation.contactId };
    }
    if (!identity) return;

    if (!emoji.trim()) {
      const existingReaction = await this.prisma.messageReaction.findUnique({
        where: {
          messageId_contactId: {
            messageId: targetMessage.id,
            contactId: identity.contactId,
          },
        },
      });

      await this.prisma.messageReaction.deleteMany({
        where: {
          messageId: targetMessage.id,
          contactId: identity.contactId,
        },
      });

      this.chatEvents.emitMessageReactionUpdated(
        targetMessage.conversationId,
        targetMessage.id,
        existingReaction
          ? {
              id: existingReaction.id,
              emoji: '',
              contactId: existingReaction.contactId,
              authorId: existingReaction.authorId,
            }
          : null,
      );

      return;
    }

    const reaction = await this.prisma.messageReaction.upsert({
      where: {
        messageId_contactId: {
          messageId: targetMessage.id,
          contactId: identity.contactId,
        },
      },
      update: { emoji: emoji.trim() },
      create: {
        messageId: targetMessage.id,
        contactId: identity.contactId,
        tenantId: channel.tenantId,
        emoji: emoji.trim(),
      },
    });

    this.chatEvents.emitMessageReactionUpdated(
      targetMessage.conversationId,
      targetMessage.id,
      {
        id: reaction.id,
        emoji: reaction.emoji,
        contactId: reaction.contactId,
        authorId: reaction.authorId,
      },
    );
  }

  private mapWhatsAppStatus(
    status: number | null | undefined,
  ): 'PENDING' | 'SENT' | 'DELIVERED' | 'READ' | 'ERROR' | undefined {
    switch (status) {
      case 0:
        return 'ERROR';
      case 1:
        return 'PENDING';
      case 2:
        return 'SENT';
      case 3:
        return 'DELIVERED';
      case 4:
      case 5:
        return 'READ';
      default:
        return undefined;
    }
  }

  private async processMedia(
    channelId: string,
    parsed: ParsedWhatsAppMessage,
  ): Promise<string | undefined> {
    const isMediaMessage =
      parsed.type === MessageType.IMAGE ||
      parsed.type === MessageType.FILE ||
      parsed.type === MessageType.AUDIO ||
      parsed.type === MessageType.VIDEO ||
      parsed.type === MessageType.STICKER;

    if (!isMediaMessage) {
      return undefined;
    }

    if (!parsed.mimeType) {
      this.logger.warn(`Mídia recebida sem MIME type: ${parsed.remoteJid}`);
      return undefined;
    }

    try {
      const media = await this.saveWhatsAppMedia(
        channelId,
        parsed.raw,
        parsed.mimeType,
      );

      parsed.fileName = media.fileName;
      parsed.mimeType = media.mimeType;
      parsed.fileSize = media.fileSize;

      this.logger.log(`Mídia WhatsApp baixada: ${media.fileUrl}`);

      return media.fileUrl;
    } catch (error) {
      this.logger.error('Erro ao baixar mídia WhatsApp', error);
      return undefined;
    }
  }

  private logParsedMessage(parsed: ParsedWhatsAppMessage): void {
    this.logger.debug(
      `Mensagem WhatsApp normalizada: ${JSON.stringify(
        {
          phone: parsed.phone,
          text: parsed.text,
          pushName: parsed.pushName,
          fromMe: parsed.fromMe,
          remoteJid: parsed.remoteJid,
          remoteJidAlt: parsed.remoteJidAlt,
          isGroup: parsed.isGroup,
          groupJid: parsed.groupJid,
          groupName: parsed.groupName,
          participantJid: parsed.participantJid,
          participantAlt: parsed.participantAlt,
          type: parsed.type,
          fileName: parsed.fileName,
          mimeType: parsed.mimeType,
          fileSize: parsed.fileSize,
          audioDuration: parsed.audioDuration,
          quotedWhatsAppMessageId: parsed.quotedWhatsAppMessageId,
        },
        null,
        2,
      )}`,
    );
  }

  private async resolveConversation(
    tenantId: string,
    channelId: string,
    parsed: ParsedWhatsAppMessage,
  ): Promise<{
    conversation: {
      id: string;
    };
    contactId: string | null;
  }> {
    if (parsed.isGroup && parsed.groupJid) {
      const group = await this.findOrCreateWhatsAppGroup(
        tenantId,
        channelId,
        parsed.groupJid,
        parsed.groupName,
      );

      if (!group.avatarUrl) {
        const avatarUrl = await this.sessionManager.getProfilePictureUrl(
          channelId,
          parsed.groupJid,
        );

        if (avatarUrl) {
          group.avatarUrl = avatarUrl;

          await this.prisma.whatsAppGroup.update({
            where: {
              id: group.id,
            },
            data: {
              avatarUrl,
            },
          });
        }
      }

      const conversation = await this.findOrCreateGroupConversation(
        tenantId,
        channelId,
        group,
      );

      let contactId: string | null = null;

      if (parsed.phone) {
        const contact = await this.findOrCreateContact(
          tenantId,
          parsed.phone,
          parsed.pushName || undefined,
        );

        contactId = contact.id;
      }

      return {
        conversation,
        contactId,
      };
    }

    const contact = await this.findOrCreateContact(
      tenantId,
      parsed.phone,
      parsed.pushName || undefined,
    );

    if (!contact.avatarUrl) {
      const avatarUrl = await this.sessionManager.getProfilePictureUrl(
        channelId,
        parsed.remoteJidAlt || parsed.remoteJid,
      );

      if (avatarUrl) {
        await this.prisma.contact.update({
          where: {
            id: contact.id,
          },
          data: {
            avatarUrl,
          },
        });

        contact.avatarUrl = avatarUrl;
      }
    }

    const conversation = await this.findOrCreateConversation(
      tenantId,
      channelId,
      contact.id,
    );

    return {
      conversation,
      contactId: contact.id,
    };
  }

  private unwrapMessage(message: any): any {
    if (!message) {
      return message;
    }

    if (message.ephemeralMessage?.message) {
      return this.unwrapMessage(message.ephemeralMessage.message);
    }

    if (message.viewOnceMessage?.message) {
      return this.unwrapMessage(message.viewOnceMessage.message);
    }

    if (message.viewOnceMessageV2?.message) {
      return this.unwrapMessage(message.viewOnceMessageV2.message);
    }

    if (message.viewOnceMessageV2Extension?.message) {
      return this.unwrapMessage(message.viewOnceMessageV2Extension.message);
    }

    if (message.documentWithCaptionMessage?.message) {
      return this.unwrapMessage(message.documentWithCaptionMessage.message);
    }

    return message;
  }

  private isReactionMessage(message: WAMessage): boolean {
    const unwrappedMessage = this.unwrapMessage(message.message);

    return Boolean(unwrappedMessage?.reactionMessage);
  }

  private parseMessage(
    channelId: string,
    message: WhatsAppProviderMessage,
  ): ParsedWhatsAppMessage {
    const original = message.raw;

    if (!original) {
      throw new Error('Mensagem WhatsApp recebida sem payload raw');
    }

    const remoteJid = original.key?.remoteJid ?? '';
    const remoteJidAlt = original.key?.remoteJidAlt ?? '';
    const participant = original.key?.participant ?? '';
    const participantAlt = original.key?.participantAlt ?? '';
    const whatsappMessageId = original.key?.id ?? '';
    const fromMe = Boolean(original.key?.fromMe ?? message.fromMe);
    const pushName = String(message.pushName ?? original.pushName ?? '');

    const isGroup = remoteJid.endsWith('@g.us');
    const isNewsletter = remoteJid.endsWith('@newsletter');

    const msg = this.unwrapMessage(original.message);

    const contextInfo =
      msg?.extendedTextMessage?.contextInfo ??
      msg?.imageMessage?.contextInfo ??
      msg?.videoMessage?.contextInfo ??
      msg?.documentMessage?.contextInfo ??
      msg?.audioMessage?.contextInfo ??
      msg?.stickerMessage?.contextInfo ??
      msg?.interactiveResponseMessage?.contextInfo ??
      msg?.buttonsResponseMessage?.contextInfo ??
      msg?.templateButtonReplyMessage?.contextInfo;

    const quotedWhatsAppMessageId = contextInfo?.stanzaId ?? undefined;

    if (isNewsletter) {
      return {
        channelId,
        remoteJid,
        remoteJidAlt,
        phone: '',
        pushName,
        whatsappMessageId: original.key?.id ?? '',
        fromMe,
        text: '',
        type: 'NEWSLETTER',
        isGroup: false,
        isNewsletter: true,
        raw: original,
      };
    }

    const jid = isGroup
      ? participantAlt || participant
      : remoteJidAlt || remoteJid;

    const phone = this.normalizePhone(jid);

    const imageMessage = msg?.imageMessage;
    const documentMessage = msg?.documentMessage;
    const audioMessage = msg?.audioMessage;
    const videoMessage = msg?.videoMessage;
    const stickerMessage = msg?.stickerMessage;
    const conversationText = msg?.conversation;
    const extendedText = msg?.extendedTextMessage?.text;

    const text = String(
      parseWhatsAppInteractive(original.message).text ??
        (message.text || undefined) ??
        conversationText ??
        extendedText ??
        imageMessage?.caption ??
        documentMessage?.caption ??
        videoMessage?.caption ??
        '',
    );

    let type: MessageType = MessageType.TEXT;

    if (imageMessage) {
      type = MessageType.IMAGE;
    } else if (documentMessage) {
      type = MessageType.FILE;
    } else if (audioMessage) {
      type = MessageType.AUDIO;
    } else if (videoMessage) {
      type = MessageType.VIDEO;
    } else if (stickerMessage) {
      type = MessageType.STICKER;
    }

    let fileName: string | undefined;
    let mimeType: string | undefined;
    let fileSize: number | undefined;
    let audioDuration: number | undefined;
    let videoDuration: number | undefined;

    if (imageMessage) {
      mimeType = imageMessage.mimetype ?? undefined;
      fileSize = this.parseFileSize(imageMessage.fileLength);
    }

    if (documentMessage) {
      fileName = documentMessage.fileName ?? undefined;
      mimeType = documentMessage.mimetype ?? undefined;
      fileSize = this.parseFileSize(documentMessage.fileLength);
    }

    if (audioMessage) {
      mimeType = audioMessage.mimetype ?? undefined;
      fileSize = this.parseFileSize(audioMessage.fileLength);
      audioDuration =
        audioMessage.seconds !== null && audioMessage.seconds !== undefined
          ? Number(audioMessage.seconds)
          : undefined;
    }

    if (videoMessage) {
      mimeType = videoMessage.mimetype ?? undefined;
      fileSize = this.parseFileSize(videoMessage.fileLength);
      videoDuration =
        videoMessage.seconds !== null && videoMessage.seconds !== undefined
          ? Number(videoMessage.seconds)
          : undefined;
    }

    if (stickerMessage) {
      mimeType = stickerMessage.mimetype ?? undefined;
      fileSize = this.parseFileSize(stickerMessage.fileLength);
    }

    return {
      channelId,
      remoteJid,
      remoteJidAlt,
      phone,
      pushName,
      fromMe,
      text,
      type,
      isGroup,
      isNewsletter,
      groupJid: isGroup ? remoteJid : undefined,
      groupName: message.groupName,
      participantJid: isGroup ? participant : undefined,
      participantAlt: isGroup ? participantAlt : undefined,
      whatsappMessageId,
      quotedWhatsAppMessageId,
      fileName,
      mimeType,
      fileSize,
      audioDuration,
      videoDuration,
      raw: original,
    };
  }

  private parseFileSize(value: unknown): number | undefined {
    if (value === null || value === undefined) {
      return undefined;
    }

    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  private normalizePhone(value: string): string {
    return String(value)
      .trim()
      .replace(/^mailto:/, '')
      .replace(/^https?:\/\//, '')
      .replace('@s.whatsapp.net', '')
      .replace('@lid', '')
      .replace(/\D/g, '');
  }

  async findOrCreateContact(tenantId: string, phone: string, name?: string) {
    const normalizedPhone = this.normalizePhone(phone);

    if (!normalizedPhone) {
      throw new Error('Telefone inválido para criação do contato');
    }

    const identity = await this.prisma.contactIdentity.findUnique({
      where: {
        tenantId_channel_externalId: {
          tenantId,
          channel: 'WHATSAPP',
          externalId: normalizedPhone,
        },
      },
      include: {
        contact: true,
      },
    });

    if (identity) {
      if (identity.contact.tenantId !== tenantId) {
        throw new Error('Contato WhatsApp pertence a outro tenant');
      }

      if (name && identity.contact.name !== name) {
        return this.prisma.contact.update({
          where: {
            id: identity.contact.id,
          },
          data: {
            name,
          },
        });
      }

      return identity.contact;
    }

    const contact = await this.prisma.contact.create({
      data: {
        tenantId,
        name: name || normalizedPhone,
      },
    });

    try {
      await this.prisma.contactIdentity.create({
        data: {
          contactId: contact.id,
          tenantId,
          channel: 'WHATSAPP',
          externalId: normalizedPhone,
        },
      });

      this.logger.log(`Contato WhatsApp criado: ${contact.id}`);

      return contact;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.warn(
          `Identidade WhatsApp criada simultaneamente. Buscando identidade existente: ${normalizedPhone}`,
        );

        const existingIdentity = await this.prisma.contactIdentity.findUnique({
          where: {
            tenantId_channel_externalId: {
              tenantId,
              channel: 'WHATSAPP',
              externalId: normalizedPhone,
            },
          },
          include: {
            contact: true,
          },
        });

        if (existingIdentity) {
          try {
            await this.prisma.contact.delete({
              where: {
                id: contact.id,
              },
            });
          } catch {
            throw new Error('Contato WhatsApp pertence a outro tenant', error);
          }

          if (existingIdentity.contact.tenantId !== tenantId) {
            throw new Error('Contato WhatsApp pertence a outro tenant');
          }

          return existingIdentity.contact;
        }
      }

      throw error;
    }
  }

  async findOrCreateConversation(
    tenantId: string,
    channelId: string,
    contactId: string,
  ) {
    const name = `WhatsApp-${contactId}`;

    const existing = await this.prisma.conversation.findFirst({
      where: {
        tenantId,
        channelId,
        contactId,
      },
    });

    if (existing) {
      return existing;
    }

    try {
      const created = await this.prisma.conversation.create({
        data: {
          tenantId,
          channelId,
          contactId,
          name,
        },
      });

      this.logger.log(`Conversation WhatsApp criada: ${created.id}`);

      return created;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.warn(
          `Conversa WhatsApp criada simultaneamente. Buscando novamente: tenantId=${tenantId} channelId=${channelId} contactId=${contactId}`,
        );

        const existingAfterConflict = await this.prisma.conversation.findFirst({
          where: {
            tenantId,
            channelId,
            contactId,
          },
        });

        if (existingAfterConflict) {
          return existingAfterConflict;
        }
      }

      throw error;
    }
  }

  private async findOrCreateWhatsAppGroup(
    tenantId: string,
    channelId: string,
    groupJid: string,
    groupName?: string,
  ) {
    const existing = await this.prisma.whatsAppGroup.findUnique({
      where: {
        tenantId_channelId_externalId: {
          tenantId,
          channelId,
          externalId: groupJid,
        },
      },
    });

    if (existing) {
      if (groupName && existing.name !== groupName) {
        return this.prisma.whatsAppGroup.update({
          where: {
            id: existing.id,
          },
          data: {
            name: groupName,
          },
        });
      }

      return existing;
    }

    try {
      const created = await this.prisma.whatsAppGroup.create({
        data: {
          tenantId,
          channelId,
          externalId: groupJid,
          name: groupName || groupJid,
        },
      });

      this.logger.log(`WhatsAppGroup criado: ${created.id}`);

      return created;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.warn(
          `WhatsAppGroup já criado simultaneamente. Buscando novamente: ${groupJid}`,
        );

        const existingAfterConflict =
          await this.prisma.whatsAppGroup.findUnique({
            where: {
              tenantId_channelId_externalId: {
                tenantId,
                channelId,
                externalId: groupJid,
              },
            },
          });

        if (existingAfterConflict) {
          if (groupName && existingAfterConflict.name !== groupName) {
            return this.prisma.whatsAppGroup.update({
              where: {
                id: existingAfterConflict.id,
              },
              data: {
                name: groupName,
              },
            });
          }

          return existingAfterConflict;
        }
      }

      throw error;
    }
  }

  private async findOrCreateGroupConversation(
    tenantId: string,
    channelId: string,
    group: {
      id: string;
      name: string | null;
    },
  ) {
    const conversationName = group.name?.trim() || `WhatsApp-Group-${group.id}`;

    const existing = await this.prisma.conversation.findFirst({
      where: {
        tenantId,
        channelId,
        groupId: group.id,
      },
    });

    if (existing) {
      if (existing.name !== conversationName) {
        return this.prisma.conversation.update({
          where: {
            id: existing.id,
          },
          data: {
            name: conversationName,
          },
        });
      }

      return existing;
    }

    try {
      const created = await this.prisma.conversation.create({
        data: {
          tenantId,
          channelId,
          groupId: group.id,
          name: conversationName,
        },
      });

      this.logger.log(
        `Conversation de grupo criada: ${created.id} (${conversationName})`,
      );

      return created;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.warn(
          `Conversation de grupo criada simultaneamente. Buscando novamente: ${group.id}`,
        );

        const existingAfterConflict = await this.prisma.conversation.findFirst({
          where: {
            tenantId,
            channelId,
            groupId: group.id,
          },
        });

        if (existingAfterConflict) {
          if (existingAfterConflict.name !== conversationName) {
            return this.prisma.conversation.update({
              where: {
                id: existingAfterConflict.id,
              },
              data: {
                name: conversationName,
              },
            });
          }

          return existingAfterConflict;
        }
      }

      throw error;
    }
  }

  private async saveWhatsAppMedia(
    channelId: string,
    message: WAMessage,
    mimeType: string,
  ): Promise<{
    fileUrl: string;
    filePath: string;
    fileName: string;
    mimeType: string;
    fileSize: number;
  }> {
    const buffer = await this.sessionManager.downloadMedia(channelId, message);

    const uploadDirectory = join(process.cwd(), 'uploads', 'chat');
    const extension = this.getExtensionFromMimeType(mimeType);
    const fileName = `${randomUUID()}${extension}`;
    const filePath = join(uploadDirectory, fileName);

    await writeUploadFile(filePath, buffer);

    if (mimeType.startsWith('audio/') || mimeType.startsWith('video/')) {
      const prepared = await prepareChatMedia(filePath, mimeType.startsWith('audio/') ? 'audio' : 'video');
      return { ...prepared, fileUrl: `/uploads/chat/${prepared.fileName}` };
    }

    const fileUrl = `/uploads/chat/${fileName}`;

    this.logger.log(
      `Mídia WhatsApp salva: ${fileName} (${buffer.length} bytes)`,
    );

    return {
      fileUrl,
      filePath,
      fileName,
      mimeType,
      fileSize: buffer.length,
    };
  }

  private getExtensionFromMimeType(mimeType: string): string {
    const mime = mimeType.split(';')[0].trim().toLowerCase();

    const extensions: Record<string, string> = {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/webp': '.webp',
      'video/mp4': '.mp4',
      'video/3gpp': '.3gp',
      'video/webm': '.webm',
      'application/pdf': '.pdf',
      'application/msword': '.doc',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
        '.docx',
      'application/vnd.ms-excel': '.xls',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
        '.xlsx',
      'audio/ogg': '.ogg',
      'audio/mpeg': '.mp3',
      'audio/mp4': '.m4a',
      'audio/webm': '.webm',
    };

    return extensions[mime] ?? '';
  }

  async processEdit(
    channelId: string,
    key: WAMessage['key'],
    editedMessage?: WAMessage,
  ): Promise<void> {
    const whatsappMessageId = key?.id;
    if (!whatsappMessageId) {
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
        whatsappMessageId,
        tenantId: channel.tenantId,
        conversation: { channelId },
      },
      select: { id: true, conversationId: true },
    });

    if (!message) {
      return;
    }

    const newContent = this.extractTextFromWAMessage(normalizeMessageContent(editedMessage?.message));
    if (newContent === null) {
      this.logger.warn(`Edição WhatsApp sem texto reconhecido: ${whatsappMessageId}; campos=${Object.keys(editedMessage?.message ?? {}).join(',')}`);
      return;
    }

    await this.prisma.message.update({
      where: { id: message.id },
      data: {
        content: newContent,
        editedAt: new Date(),
      },
    });

    this.chatEvents.emitMessageEdited(message.conversationId, message.id, {
      content: newContent,
      editedAt: new Date().toISOString(),
    });

    this.logger.log(`Mensagem WhatsApp editada: ${message.id}`);
  }

  async processDelete(channelId: string, key: WAMessage['key']): Promise<void> {
    const whatsappMessageId = key?.id;
    if (!whatsappMessageId) {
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
        whatsappMessageId,
        tenantId: channel.tenantId,
        conversation: { channelId },
      },
      select: { id: true, conversationId: true },
    });

    if (!message) {
      return;
    }

    await this.prisma.message.update({
      where: { id: message.id },
      data: { deletedAt: new Date() },
    });

    this.chatEvents.emitMessageDeleted(message.conversationId, message.id, {
      deletedAt: new Date().toISOString(),
      mode: 'everyone',
    });

    this.logger.log(`Mensagem WhatsApp apagada (recebida): ${message.id}`);
  }

  private extractTextFromWAMessage(msg: WAMessage['message']): string | null {
    if (!msg) {
      return null;
    }

    const content =
      msg.conversation ??
      msg.extendedTextMessage?.text ??
      msg.imageMessage?.caption ??
      msg.documentMessage?.caption ??
      msg.videoMessage?.caption ??
      '';

    return content || null;
  }
}
