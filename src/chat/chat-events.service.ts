import { Injectable } from '@nestjs/common';

export type ChatMessageEvent = {
  id: string;

  tenantId: string;

  conversationId: string;

  channelId?: string | null;

  authorId: string | null;

  contactId?: string | null;

  replyToId?: string | null;

  isFromMe?: boolean;

  author: {
    id: string;
    name: string;
  } | null;

  contact?: {
    id: string;
    name: string | null;
    avatarUrl?: string | null;
  } | null;

  replyTo?: unknown;

  type: string;

  status?: string;

  content: string | null;

  fileUrl: string | null;

  fileName: string | null;

  mimeType: string | null;

  fileSize: number | null;

  audioDuration: number | null;

  videoDuration: number | null;

  createdAt: Date;
};

type NewMessageCallback = (roomId: string, message: ChatMessageEvent) => void;

type MessageStatusUpdatedCallback = (
  conversationId: string,
  messageId: string,
  status: string,
) => void;

export type MessageReactionEvent = {
  id: string;
  emoji: string;
  contactId: string | null;
  authorId: string | null;
};

type MessageReactionUpdatedCallback = (
  conversationId: string,
  messageId: string,
  reaction: MessageReactionEvent | null,
) => void;

export type MessageEditedEvent = {
  content: string | null;
  editedAt: string;
  interactive?: import('@prisma/client').Prisma.JsonValue;
};

type MessageEditedCallback = (
  conversationId: string,
  messageId: string,
  event: MessageEditedEvent,
) => void;

export type MessageDeletedEvent = {
  deletedAt: string;
  mode: 'everyone' | 'me';
};

type MessageDeletedCallback = (
  conversationId: string,
  messageId: string,
  event: MessageDeletedEvent,
) => void;

type ConversationUpdatedCallback = (
  tenantId: string,
  conversation: any,
  message: ChatMessageEvent,
) => void;

type WhatsAppQrCallback = (
  tenantId: string,
  channelId: string,
  qrCode: string,
) => void;

type WhatsAppConnectionCallback = (
  tenantId: string,
  channelId: string,
  status: 'connected' | 'disconnected',
) => void;

type WhatsAppStatusCallback = (
  tenantId: string,
  channelId: string,
  status: 'CONNECTED' | 'DISCONNECTED',
) => Promise<void>;

type TelegramQrCallback = (
  channelId: string,
  loginUrl: string,
  expires: number,
) => void;

type ForceDisconnectCallback = (tenantId: string, userId: string) => void;

@Injectable()
export class ChatEventsService {
  private newMessageCallback?: NewMessageCallback;

  private messageStatusUpdatedCallback?: MessageStatusUpdatedCallback;

  private messageReactionUpdatedCallback?: MessageReactionUpdatedCallback;

  private messageEditedCallback?: MessageEditedCallback;

  private messageDeletedCallback?: MessageDeletedCallback;

  private conversationUpdatedCallback?: ConversationUpdatedCallback;

  private whatsappQrCallback?: WhatsAppQrCallback;

  private whatsappConnectionCallback?: WhatsAppConnectionCallback;

  private whatsappStatusCallback?: WhatsAppStatusCallback;

  private telegramQrCallback?: TelegramQrCallback;

  private forceDisconnectCallback?: ForceDisconnectCallback;

  registerNewMessage(callback: NewMessageCallback): void {
    this.newMessageCallback = callback;
  }

  registerMessageStatusUpdated(callback: MessageStatusUpdatedCallback): void {
    this.messageStatusUpdatedCallback = callback;
  }

  emitMessageStatusUpdated(
    conversationId: string,
    messageId: string,
    status: string,
  ): void {
    this.messageStatusUpdatedCallback?.(conversationId, messageId, status);
  }

  registerMessageReactionUpdated(
    callback: MessageReactionUpdatedCallback,
  ): void {
    this.messageReactionUpdatedCallback = callback;
  }

  emitMessageReactionUpdated(
    conversationId: string,
    messageId: string,
    reaction: MessageReactionEvent | null,
  ): void {
    this.messageReactionUpdatedCallback?.(conversationId, messageId, reaction);
  }

  registerMessageEdited(callback: MessageEditedCallback): void {
    this.messageEditedCallback = callback;
  }

  emitMessageEdited(
    conversationId: string,
    messageId: string,
    event: MessageEditedEvent,
  ): void {
    this.messageEditedCallback?.(conversationId, messageId, event);
  }

  registerMessageDeleted(callback: MessageDeletedCallback): void {
    this.messageDeletedCallback = callback;
  }

  emitMessageDeleted(
    conversationId: string,
    messageId: string,
    event: MessageDeletedEvent,
  ): void {
    this.messageDeletedCallback?.(conversationId, messageId, event);
  }

  emitNewMessage(roomId: string, message: ChatMessageEvent): void {
    console.log('EVENT SERVICE - NEW MESSAGE:', {
      roomId,
      id: message.id,
      conversationId: message.conversationId,
      channelId: message.channelId,
      content: message.content,
      type: message.type,
      fileUrl: message.fileUrl,
      fileName: message.fileName,
      mimeType: message.mimeType,
      fileSize: message.fileSize,
      audioDuration: message.audioDuration,
      videoDuration: message.videoDuration,
    });

    if (!this.newMessageCallback) {
      console.warn('Nenhum callback de nova mensagem registrado');

      return;
    }

    this.newMessageCallback(roomId, message);
  }

  registerConversationUpdated(callback: ConversationUpdatedCallback): void {
    this.conversationUpdatedCallback = callback;
  }

  emitConversationUpdated(
    tenantId: string,
    conversation: any,
    message: ChatMessageEvent,
  ): void {
    console.log('EVENT SERVICE - CONVERSATION UPDATED:', {
      tenantId,
      conversationId: conversation.id,
      messageId: message.id,
      channelId: message.channelId,
      type: message.type,
      content: message.content,
    });

    if (!this.conversationUpdatedCallback) {
      console.warn('Nenhum callback de conversa atualizada registrado');

      return;
    }

    this.conversationUpdatedCallback(tenantId, conversation, message);
  }

  registerWhatsAppQr(callback: WhatsAppQrCallback): void {
    this.whatsappQrCallback = callback;
  }

  emitWhatsAppQr(tenantId: string, channelId: string, qrCode: string): void {
    console.log('EVENT SERVICE - WHATSAPP QR:', {
      tenantId,
      channelId,
    });

    if (!this.whatsappQrCallback) {
      console.warn('Nenhum callback de QR Code do WhatsApp registrado');

      return;
    }

    this.whatsappQrCallback(tenantId, channelId, qrCode);
  }

  registerWhatsAppConnection(callback: WhatsAppConnectionCallback): void {
    this.whatsappConnectionCallback = callback;
  }

  emitWhatsAppConnection(
    tenantId: string,
    channelId: string,
    status: 'connected' | 'disconnected',
  ): void {
    console.log('EVENT SERVICE - WHATSAPP CONNECTION:', {
      tenantId,
      channelId,
      status,
    });

    if (!this.whatsappConnectionCallback) {
      console.warn('Nenhum callback de conexão WhatsApp registrado');

      return;
    }

    this.whatsappConnectionCallback(tenantId, channelId, status);
  }

  registerWhatsAppStatus(callback: WhatsAppStatusCallback): void {
    this.whatsappStatusCallback = callback;
  }

  async emitWhatsAppStatus(
    tenantId: string,
    channelId: string,
    status: 'CONNECTED' | 'DISCONNECTED',
  ): Promise<void> {
    console.log('EVENT SERVICE - WHATSAPP STATUS:', {
      tenantId,
      channelId,
      status,
    });

    if (!this.whatsappStatusCallback) {
      console.warn('Nenhum callback de status WhatsApp registrado');

      return;
    }

    await this.whatsappStatusCallback(tenantId, channelId, status);
  }

  registerTelegramQr(callback: TelegramQrCallback): void {
    this.telegramQrCallback = callback;
  }

  emitTelegramQr(channelId: string, loginUrl: string, expires: number): void {
    this.telegramQrCallback?.(channelId, loginUrl, expires);
  }

  registerForceDisconnect(callback: ForceDisconnectCallback): void {
    this.forceDisconnectCallback = callback;
  }

  emitForceDisconnect(tenantId: string, userId: string): void {
    this.forceDisconnectCallback?.(tenantId, userId);
  }
}
