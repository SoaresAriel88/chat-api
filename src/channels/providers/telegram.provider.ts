import { forwardRef, Inject, Injectable, Logger } from '@nestjs/common';
import { Channel, ChannelStatus, MessageType } from '@prisma/client';
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { Api } from 'teleproto/tl';
import { QuickReply } from './quick-replies';
import { deleteMessages, editMessage } from 'teleproto/client/messages';

import { PrismaService } from 'src/database/prisma.service';
import {
  ChannelProvider,
  ChannelProviderSendResult,
  QuotedMessageContext,
} from './channel-provider.interface';
import { TelegramMessageService } from './telegram-message.service';
import { TelegramSessionManager } from './telegram-session.manager';

@Injectable()
export class TelegramProvider implements ChannelProvider {
  private readonly logger = new Logger(TelegramProvider.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionManager: TelegramSessionManager,
    @Inject(forwardRef(() => TelegramMessageService))
    private readonly messageService: TelegramMessageService,
  ) {}

  async connect(channel: Channel): Promise<void> {
    this.sessionManager.setQrHandler(
      channel.id,
      async (channelId, loginUrl, expires) => {
        this.messageService.emitQrCode(channelId, loginUrl, expires);
      },
    );
    this.sessionManager.setMessageHandler(
      channel.id,
      async (channelId, event) => {
        await this.messageService.process(channelId, event);
      },
    );
    this.sessionManager.setReadHandler(channel.id, async (channelId, event) => {
      await this.messageService.processReadEvent(channelId, event);
    });
    this.sessionManager.setReactionHandler(
      channel.id,
      async (channelId, update) => {
        await this.messageService.processReactionUpdate(channelId, update);
      },
    );

    this.sessionManager.setEditedHandler(
      channel.id,
      async (channelId, event) => {
        await this.messageService.processEdited(channelId, event);
      },
    );

    this.sessionManager.setDeletedHandler(
      channel.id,
      async (channelId, event) => {
        await this.messageService.processDeleted(channelId, event);
      },
    );

    await this.prisma.channel.update({
      where: { id: channel.id },
      data: { status: ChannelStatus.CONNECTING },
    });

    void this.sessionManager
      .connect(channel)
      .then(async () => {
        await this.prisma.channel.update({
          where: { id: channel.id },
          data: { status: ChannelStatus.CONNECTED },
        });
        this.logger.log(`Telegram conectado no canal ${channel.id}`);
      })
      .catch(async (error) => {
        await this.prisma.channel.update({
          where: { id: channel.id },
          data: { status: ChannelStatus.ERROR },
        });
        this.logger.error(`Erro ao conectar Telegram ${channel.id}`, error);
      });
  }

  async disconnect(channel: Channel): Promise<void> {
    await this.sessionManager.disconnect(channel.id);

    await this.prisma.channel.update({
      where: { id: channel.id },
      data: { status: ChannelStatus.DISCONNECTED },
    });
  }

  getQrCode(channel: Channel) {
    return this.sessionManager.getQrCode(channel.id);
  }

  async sendMessage(data: {
    channel: Channel;
    to: string;
    message: string;
    buttons?: QuickReply[];
    quoted?: QuotedMessageContext;
  }): Promise<ChannelProviderSendResult> {
    if (data.buttons?.length)
      throw new Error('O envio de botões no Telegram exige uma conta bot');
    const client = this.sessionManager.getClient(data.channel.id);

    if (!client) {
      throw new Error(`Canal Telegram ${data.channel.id} não está conectado`);
    }

    const sent = await client.sendMessage(data.to, {
      message: data.message,
      replyTo: this.resolveReplyTo(data.quoted),
    });

    return {
      messageId: sent?.id?.toString(),
    };
  }

  async respondToButton(data: {
    channel: Channel;
    to: string;
    messageId: string;
    button: QuickReply;
  }): Promise<ChannelProviderSendResult | void> {
    const client = this.sessionManager.getClient(data.channel.id);
    if (!client) throw new Error('Telegram desconectado');
    if (data.button.kind === 'callback') {
      const answer = await client.invoke(
        new Api.messages.GetBotCallbackAnswer({
          peer: await client.getInputEntity(data.to),
          msgId: Number(data.messageId),
          data: Buffer.from(data.button.data ?? '', 'base64'),
        }),
      );
      return { notice: answer.message ?? 'Resposta enviada ao bot' };
    }
    const sent = await client.sendMessage(data.to, {
      message: data.button.label,
      replyTo: Number(data.messageId),
    });
    return { messageId: String(sent.id) };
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
    const client = this.sessionManager.getClient(data.channel.id);

    if (!client) {
      throw new Error(`Canal Telegram ${data.channel.id} não está conectado`);
    }

    const absolutePath = resolve(data.filePath);
    const fileBuffer = await readFile(absolutePath);
    const originalName = data.fileName ?? basename(absolutePath);
    const normalizedFileName = this.normalizeFileNameByMimeType(
      originalName,
      data.mimeType,
      data.type,
    );

    (fileBuffer as { name?: string; size?: number; mimeType?: string }).name =
      normalizedFileName;
    (fileBuffer as { name?: string; size?: number; mimeType?: string }).size =
      fileBuffer.length;
    (
      fileBuffer as { name?: string; size?: number; mimeType?: string }
    ).mimeType = this.resolveMimeType(
      data.mimeType,
      data.type,
      normalizedFileName,
    );

    const sent = await client.sendFile(data.to, {
      file: fileBuffer,
      fileSize: fileBuffer.length,
      caption: data.caption,
      forceDocument: data.type === MessageType.FILE,
      voiceNote: false,
      supportsStreaming: data.type === MessageType.VIDEO,
      replyTo: this.resolveReplyTo(data.quoted),
    });

    return {
      messageId: sent?.id?.toString(),
    };
  }

  async sendReaction(data: {
    channel: Channel;
    to: string;
    targetWhatsappMessageId?: string;
    targetMessageId?: string;
    emoji: string;
    isFromMe?: boolean;
  }): Promise<void> {
    const client = this.sessionManager.getClient(data.channel.id);

    if (!client) {
      throw new Error(`Canal Telegram ${data.channel.id} não está conectado`);
    }

    const targetMessageId =
      data.targetMessageId ?? data.targetWhatsappMessageId ?? '';
    const numericMessageId = Number(targetMessageId);

    if (!Number.isFinite(numericMessageId)) {
      throw new Error(`ID da mensagem Telegram inválido: ${targetMessageId}`);
    }

    const normalizedEntity = this.resolveEntityForReaction(data.to);
    const cleanEmoji = data.emoji.trim();
    const reaction = cleanEmoji
      ? [new Api.ReactionEmoji({ emoticon: cleanEmoji })]
      : [];

    await client.sendReaction(
      normalizedEntity,
      numericMessageId,
      reaction,
      false,
      true,
    );
  }

  async deleteMessage(data: {
    channel: Channel;
    to: string;
    messageId: string;
    participantJid?: string;
  }): Promise<void> {
    const client = this.sessionManager.getClient(data.channel.id);

    if (!client) {
      throw new Error(`Canal Telegram ${data.channel.id} não está conectado`);
    }

    const numericMessageId = Number(data.messageId);

    if (!Number.isFinite(numericMessageId)) {
      throw new Error(`ID da mensagem Telegram inválido: ${data.messageId}`);
    }

    await deleteMessages(
      client,
      this.resolveEntity(data.to),
      [numericMessageId],
      { revoke: true },
    );
  }

  async editMessage(data: {
    channel: Channel;
    to: string;
    messageId: string;
    newText: string;
    participantJid?: string;
  }): Promise<void> {
    const client = this.sessionManager.getClient(data.channel.id);

    if (!client) {
      throw new Error(`Canal Telegram ${data.channel.id} não está conectado`);
    }

    const numericMessageId = Number(data.messageId);

    if (!Number.isFinite(numericMessageId)) {
      throw new Error(`ID da mensagem Telegram inválido: ${data.messageId}`);
    }

    await editMessage(client, this.resolveEntity(data.to), {
      message: numericMessageId,
      text: data.newText,
    });
  }

  private resolveEntity(identifier: string) {
    const cleaned = identifier.trim();
    const normalized = Number.parseInt(cleaned, 10);

    if (Number.isFinite(normalized)) {
      return normalized;
    }

    return cleaned;
  }

  private resolveEntityForReaction(to: string) {
    return this.resolveEntity(to);
  }

  private normalizeFileNameByMimeType(
    fileName: string,
    mimeType?: string,
    type?: MessageType,
  ): string {
    const extension = this.getExtensionFromMimeType(mimeType, type);
    if (!extension) {
      return fileName;
    }

    const lowerName = fileName.toLowerCase();
    const hasExtension = /\.[a-z0-9]+$/i.test(lowerName);

    if (hasExtension) {
      return fileName;
    }

    return `${fileName}${extension}`;
  }

  private resolveMimeType(
    mimeType?: string,
    type?: MessageType,
    fileName?: string,
  ): string | undefined {
    const normalizedMimeType = (mimeType ?? '').trim();

    if (normalizedMimeType) {
      return normalizedMimeType;
    }

    if (type === MessageType.AUDIO) {
      return 'audio/ogg';
    }

    if (type === MessageType.VIDEO) {
      return 'video/mp4';
    }

    if (type === MessageType.IMAGE) {
      return 'image/jpeg';
    }

    if (fileName) {
      const extension = fileName.split('.').pop()?.toLowerCase();
      const map: Record<string, string> = {
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        webp: 'image/webp',
        mp4: 'video/mp4',
        webm: 'video/webm',
        ogg: 'audio/ogg',
        mp3: 'audio/mpeg',
        m4a: 'audio/mp4',
        pdf: 'application/pdf',
      };

      return map[extension ?? ''] ?? undefined;
    }

    return undefined;
  }

  private getExtensionFromMimeType(
    mimeType?: string,
    type?: MessageType,
  ): string | undefined {
    const normalizedMimeType = (mimeType ?? '').trim().toLowerCase();

    if (!normalizedMimeType) {
      if (type === MessageType.AUDIO) return '.ogg';
      if (type === MessageType.VIDEO) return '.mp4';
      if (type === MessageType.IMAGE) return '.jpg';
      return undefined;
    }

    const mimeMap: Record<string, string> = {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/webp': '.webp',
      'video/mp4': '.mp4',
      'video/webm': '.webm',
      'audio/ogg': '.ogg',
      'audio/mpeg': '.mp3',
      'audio/mp3': '.mp3',
      'audio/mp4': '.mp4',
      'audio/webm': '.webm',
      'application/pdf': '.pdf',
    };

    return mimeMap[normalizedMimeType] ?? undefined;
  }

  private resolveReplyTo(quoted?: QuotedMessageContext): number | undefined {
    if (!quoted?.telegramMessageId) {
      return undefined;
    }

    const replyTo = Number(quoted.telegramMessageId);

    return Number.isFinite(replyTo) ? replyTo : undefined;
  }
}
