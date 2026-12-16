import { Injectable, Logger } from '@nestjs/common';
import { Channel, ChannelStatus, MessageType } from '@prisma/client';
import { readFile } from 'node:fs/promises';
import { unlink } from 'node:fs/promises';
import { prepareChatMedia } from 'src/common/prepare-chat-media';
import { generateWAMessageFromContent } from '@whiskeysockets/baileys';
import { QuickReply } from '../quick-replies';
import type {
  AnyMessageContent,
  MessageUserReceiptUpdate,
  WAMessage,
  WAMessageUpdate,
} from '@whiskeysockets/baileys';

import { PrismaService } from 'src/database/prisma.service';
import { ChatEventsService } from 'src/chat/chat-events.service';
import {
  ChannelProvider,
  ChannelProviderSendResult,
  QuotedMessageContext,
} from '../channel-provider.interface';
import { WhatsAppSessionManager } from './whatsapp-session.manager';
import { WhatsAppMessageService } from './whatsapp-message.service';

@Injectable()
export class WhatsAppProvider implements ChannelProvider {
  private readonly logger = new Logger(WhatsAppProvider.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionManager: WhatsAppSessionManager,
    private readonly messageService: WhatsAppMessageService,
    private readonly chatEvents: ChatEventsService,
  ) {}

  async connect(channel: Channel): Promise<void> {
    this.logger.log(`Iniciando conexão WhatsApp para canal: ${channel.id}`);

    this.sessionManager.setConnectionHandler(channel.id, async (channelId) => {
      this.logger.log(`WhatsApp conectado no canal ${channelId}`);

      await this.prisma.channel.update({
        where: { id: channelId },
        data: { status: ChannelStatus.CONNECTED },
      });

      this.chatEvents.emitWhatsAppConnection(
        channel.tenantId,
        channelId,
        'connected',
      );

      await this.chatEvents.emitWhatsAppStatus(
        channel.tenantId,
        channelId,
        'CONNECTED',
      );
    });

    this.sessionManager.setQrCodeHandler(channel.id, async (channelId, qr) => {
      this.logger.log(`QR Code gerado para o canal ${channelId}`);

      this.chatEvents.emitWhatsAppQr(channel.tenantId, channelId, qr);
    });

    this.sessionManager.setDisconnectedHandler(
      channel.id,
      async (channelId) => {
        this.logger.warn(`WhatsApp desconectado no canal ${channelId}`);

        await this.prisma.channel.update({
          where: { id: channelId },
          data: { status: ChannelStatus.DISCONNECTED },
        });

        this.chatEvents.emitWhatsAppConnection(
          channel.tenantId,
          channelId,
          'disconnected',
        );

        await this.chatEvents.emitWhatsAppStatus(
          channel.tenantId,
          channelId,
          'DISCONNECTED',
        );
      },
    );

    this.sessionManager.setMessageHandler(
      channel.id,
      async (channelId, message) => {
        await this.messageService.process(channelId, message);
      },
    );

    this.sessionManager.setMessageStatusHandler(
      channel.id,
      async (channelId, update: WAMessageUpdate) => {
        await this.messageService.processStatusUpdate(channelId, update);
      },
    );

    this.sessionManager.setMessageReceiptHandler(
      channel.id,
      async (channelId, update: MessageUserReceiptUpdate) => {
        await this.messageService.processReceiptUpdate(channelId, update);
      },
    );

    this.sessionManager.setMessageReactionHandler(
      channel.id,
      async (channelId, key, reaction) => {
        await this.messageService.processReaction(
          channelId,
          key,
          reaction.text ?? '',
          reaction.key ?? undefined,
        );
      },
    );

    this.sessionManager.setMessageEditHandler(
      channel.id,
      async (channelId, key, editedMessage) => {
        await this.messageService.processEdit(channelId, key, editedMessage);
      },
    );

    this.sessionManager.setMessageDeleteHandler(
      channel.id,
      async (channelId, key) => {
        await this.messageService.processDelete(channelId, key);
      },
    );

    await this.sessionManager.create(channel.id);
  }

  async disconnect(channel: Channel): Promise<void> {
    this.logger.log(`Desconectando canal WhatsApp: ${channel.id}`);

    await this.sessionManager.disconnect(channel.id);

    await this.prisma.channel.update({
      where: { id: channel.id },
      data: { status: ChannelStatus.DISCONNECTED },
    });

    this.chatEvents.emitWhatsAppConnection(
      channel.tenantId,
      channel.id,
      'disconnected',
    );

    await this.chatEvents.emitWhatsAppStatus(
      channel.tenantId,
      channel.id,
      'DISCONNECTED',
    );
  }

  getConnectionStatus(channel: Channel): string {
    return this.sessionManager.getConnectionStatus(channel.id);
  }

  getQrCode(channel: Channel): string | null {
    return this.sessionManager.getQrCode(channel.id);
  }

  async sendMessage(data: {
    channel: Channel;
    to: string;
    message: string;
    buttons?: QuickReply[];
    quoted?: QuotedMessageContext;
  }): Promise<ChannelProviderSendResult> {
    const socket = this.sessionManager.getSession(data.channel.id);

    if (!socket) {
      throw new Error(`Canal WhatsApp ${data.channel.id} não está conectado`);
    }

    const targetJid = this.resolveJid(data.to);
    const quotedWAMessage = this.buildQuotedWAMessage(targetJid, data.quoted);

    if (data.buttons?.length) {
      const generated = generateWAMessageFromContent(targetJid, {
        viewOnceMessage: { message: {
          messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
          interactiveMessage: {
            body: { text: data.message },
            nativeFlowMessage: { buttons: data.buttons.map((button) => ({
              name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: button.label, id: button.id }),
            })) },
          },
        } },
      }, { userJid: socket.user!.id, quoted: quotedWAMessage });
      await socket.relayMessage(targetJid, generated.message!, { messageId: generated.key.id!, additionalNodes: [
        { tag: 'biz', attrs: {}, content: [{ tag: 'interactive', attrs: { type: 'native_flow', v: '1' }, content: [
          { tag: 'native_flow', attrs: { name: 'quick_reply', v: '1' } },
        ] }] },
      ] });
      return { messageId: generated.key.id! };
    }

    this.logger.log(
      `Enviando mensagem WhatsApp para ${targetJid} (Canal ${data.channel.id})`,
    );

    const sent = await socket.sendMessage(
      targetJid,
      { text: data.message },
      quotedWAMessage ? { quoted: quotedWAMessage } : undefined,
    );

    return {
      messageId: sent?.key?.id ?? undefined,
    };
  }

  async respondToButton(data: { channel: Channel; to: string; messageId: string; button: QuickReply }): Promise<ChannelProviderSendResult> {
    const socket = this.sessionManager.getSession(data.channel.id);
    if (!socket?.user) throw new Error('WhatsApp desconectado');
    const jid = this.resolveJid(data.to);
    const contextInfo = { stanzaId: data.messageId, remoteJid: jid, participant: jid };
    const generated = generateWAMessageFromContent(jid, data.button.kind === 'native' ? {
      interactiveResponseMessage: {
        body: { text: data.button.label, format: 0 },
        nativeFlowResponseMessage: { name: 'quick_reply', paramsJson: JSON.stringify({ id: data.button.id, display_text: data.button.label }), version: 3 },
        contextInfo,
      },
    } : data.button.kind === 'template' ? {
      templateButtonReplyMessage: { selectedId: data.button.id, selectedDisplayText: data.button.label, selectedIndex: data.button.index ?? 0, contextInfo },
    } : {
      buttonsResponseMessage: { selectedButtonId: data.button.id, selectedDisplayText: data.button.label, type: 1, contextInfo },
    }, { userJid: socket.user.id });
    await socket.relayMessage(jid, generated.message!, { messageId: generated.key.id! });
    return { messageId: generated.key.id! };
  }

  async sendAttachment(data: {
    channel: Channel;
    to: string;
    type: MessageType;
    filePath: string;
    fileName?: string;
    mimeType?: string;
    caption?: string;
    quoted?: QuotedMessageContext;
  }): Promise<ChannelProviderSendResult> {
    const socket = this.sessionManager.getSession(data.channel.id);

    if (!socket) {
      throw new Error(`Canal WhatsApp ${data.channel.id} não está conectado`);
    }

    const targetJid = this.resolveJid(data.to);
    const quotedWAMessage = this.buildQuotedWAMessage(targetJid, data.quoted);
    const fileBuffer = await readFile(data.filePath);

    let messageContent: AnyMessageContent;

    switch (data.type) {
      case MessageType.IMAGE:
        messageContent = {
          image: fileBuffer,
          caption: data.caption ?? undefined,
          mimetype: data.mimeType ?? 'image/jpeg',
        };
        break;

      case MessageType.VIDEO:
        messageContent = {
          video: fileBuffer,
          caption: data.caption ?? undefined,
          mimetype: data.mimeType ?? 'video/mp4',
        };
        break;

      case MessageType.AUDIO:
        {
          const voice = await prepareChatMedia(data.filePath, 'voice');
          try {
            messageContent = { audio: await readFile(voice.filePath), mimetype: voice.mimeType, ptt: true };
          } finally { await unlink(voice.filePath); }
        }
        break;

      case MessageType.STICKER:
        messageContent = {
          sticker: fileBuffer,
        };
        break;

      case MessageType.FILE:
      default:
        messageContent = {
          document: fileBuffer,
          fileName: data.fileName ?? 'arquivo',
          mimetype: data.mimeType ?? 'application/octet-stream',
          caption: data.caption ?? undefined,
        };
        break;
    }

    this.logger.log(
      `Enviando anexo (${data.type}) para ${targetJid} no canal ${data.channel.id}`,
    );

    const sent = await socket.sendMessage(
      targetJid,
      messageContent,
      quotedWAMessage ? { quoted: quotedWAMessage } : undefined,
    );

    return {
      messageId: sent?.key?.id ?? undefined,
    };
  }

  async sendReaction(data: {
    channel: Channel;
    to: string;
    targetWhatsappMessageId: string;
    emoji: string;
    isFromMe?: boolean;
    participantJid?: string;
  }): Promise<void> {
    const socket = this.sessionManager.getSession(data.channel.id);

    if (!socket) {
      throw new Error(`Canal WhatsApp ${data.channel.id} não está conectado`);
    }

    const targetJid = this.resolveJid(data.to);
    const isGroup = targetJid.endsWith('@g.us');
    const participantJid =
      isGroup && data.participantJid
        ? this.resolveJid(data.participantJid)
        : undefined;

    this.logger.log(
      `Enviando reação (${data.emoji || 'REMOVER'}) para mensagem ${data.targetWhatsappMessageId} em ${targetJid}`,
    );

    await socket.sendMessage(targetJid, {
      react: {
        text: data.emoji,
        key: {
          remoteJid: targetJid,
          id: data.targetWhatsappMessageId,
          fromMe: Boolean(data.isFromMe),
          participant: participantJid,
        },
      },
    });
  }

  async deleteMessage(data: {
    channel: Channel;
    to: string;
    messageId: string;
    participantJid?: string;
  }): Promise<void> {
    const socket = this.sessionManager.getSession(data.channel.id);

    if (!socket) {
      throw new Error(`Canal WhatsApp ${data.channel.id} não está conectado`);
    }

    const targetJid = this.resolveJid(data.to);
    const isGroup = targetJid.endsWith('@g.us');
    const participant =
      isGroup && data.participantJid
        ? this.resolveJid(data.participantJid)
        : undefined;

    await socket.sendMessage(targetJid, {
      delete: {
        remoteJid: targetJid,
        id: data.messageId,
        fromMe: true,
        participant,
      },
    });
  }

  async editMessage(data: {
    channel: Channel;
    to: string;
    messageId: string;
    newText: string;
    participantJid?: string;
  }): Promise<void> {
    const socket = this.sessionManager.getSession(data.channel.id);

    if (!socket) {
      throw new Error(`Canal WhatsApp ${data.channel.id} não está conectado`);
    }

    const targetJid = this.resolveJid(data.to);
    const isGroup = targetJid.endsWith('@g.us');
    const participant =
      isGroup && data.participantJid
        ? this.resolveJid(data.participantJid)
        : undefined;

    await socket.sendMessage(targetJid, {
      text: data.newText,
      edit: {
        remoteJid: targetJid,
        id: data.messageId,
        fromMe: true,
        participant,
      },
    });
  }

  private resolveJid(to: string): string {
    const cleanTo = to.trim();

    if (cleanTo.endsWith('@g.us') || cleanTo.endsWith('@s.whatsapp.net')) {
      return cleanTo;
    }

    const digitsOnly = cleanTo.replace(/\D/g, '');
    return `${digitsOnly}@s.whatsapp.net`;
  }

  private buildQuotedWAMessage(
    targetJid: string,
    quoted?: QuotedMessageContext,
  ): WAMessage | undefined {
    if (!quoted?.whatsappMessageId) {
      return undefined;
    }

    const isGroup = targetJid.endsWith('@g.us');
    const participantJid =
      isGroup && quoted.senderJid
        ? this.resolveJid(quoted.senderJid)
        : undefined;

    let quoteContent: string;
    if (quoted.content?.trim()) {
      quoteContent = quoted.content.trim();
    } else if (quoted.type === MessageType.IMAGE) {
      quoteContent = '🖼️ Imagem';
    } else if (quoted.type === MessageType.AUDIO) {
      quoteContent = '🎤 Áudio';
    } else if (quoted.type === MessageType.VIDEO) {
      quoteContent = '🎥 Vídeo';
    } else if (quoted.type === MessageType.STICKER) {
      quoteContent = '🎨 Figurinha';
    } else if (quoted.fileName) {
      quoteContent = `📎 ${quoted.fileName}`;
    } else {
      quoteContent = 'Mensagem';
    }

    const syntheticQuoted = {
      key: {
        remoteJid: targetJid,
        id: quoted.whatsappMessageId,
        fromMe: Boolean(quoted.fromMe),
        participant: participantJid,
      },
      message: {
        conversation: quoteContent,
      },
    };

    return syntheticQuoted;
  }
}
