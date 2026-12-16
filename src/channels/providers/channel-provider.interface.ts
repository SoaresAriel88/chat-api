import { Channel, MessageType } from '@prisma/client';
import { QuickReply } from './quick-replies';

export interface QuotedMessageContext {
  whatsappMessageId?: string;
  telegramMessageId?: string;
  content?: string | null;
  type?: MessageType;
  fileName?: string | null;
  senderJid?: string;
  fromMe?: boolean;
}

export interface ChannelProviderSendResult {
  messageId?: string;
  notice?: string;
}

export interface ChannelProvider {
  connect(channel: Channel): Promise<void>;

  disconnect(channel: Channel): Promise<void>;

  sendMessage(data: {
    channel: Channel;
    to: string;
    message: string;
    buttons?: QuickReply[];
    quoted?: QuotedMessageContext;
  }): Promise<ChannelProviderSendResult | void>;

  respondToButton?(data: {
    channel: Channel;
    to: string;
    messageId: string;
    button: QuickReply;
  }): Promise<ChannelProviderSendResult | void>;

  sendAttachment?(data: {
    channel: Channel;
    to: string;
    type: MessageType;
    filePath: string;
    fileName?: string;
    mimeType?: string;
    caption?: string;
    quoted?: QuotedMessageContext;
  }): Promise<ChannelProviderSendResult | void>;

  sendReaction?(data: {
    channel: Channel;
    to: string;
    targetWhatsappMessageId?: string;
    targetMessageId?: string;
    emoji: string;
    isFromMe?: boolean;
    participantJid?: string;
  }): Promise<void>;

  deleteMessage?(data: {
    channel: Channel;
    to: string;
    messageId: string;
    participantJid?: string;
  }): Promise<void>;

  editMessage?(data: {
    channel: Channel;
    to: string;
    messageId: string;
    newText: string;
    participantJid?: string;
  }): Promise<void>;
}
