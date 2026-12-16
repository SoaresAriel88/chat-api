import { Injectable, Logger } from '@nestjs/common';
import { Channel } from '@prisma/client';
import { TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import {
  DeletedMessage,
  DeletedMessageEvent,
  EditedMessage,
  MessageRead,
  MessageReadEvent,
  NewMessage,
  NewMessageEvent,
  Raw,
} from 'teleproto/events';
import { Api } from 'teleproto/tl';
import { PrismaService } from 'src/database/prisma.service';

export type TelegramQrHandler = (
  channelId: string,
  loginUrl: string,
  expires: number,
) => Promise<void>;

export type TelegramMessageHandler = (
  channelId: string,
  event: NewMessageEvent,
) => Promise<void>;

export type TelegramReadHandler = (
  channelId: string,
  event: MessageReadEvent,
) => Promise<void>;

export type TelegramReactionHandler = (
  channelId: string,
  update: Api.UpdateMessageReactions,
) => Promise<void>;

export type TelegramEditedHandler = (
  channelId: string,
  event: NewMessageEvent,
) => Promise<void>;

export type TelegramDeletedHandler = (
  channelId: string,
  event: DeletedMessageEvent,
) => Promise<void>;

type TelegramSettings = {
  apiId?: number;
  apiHash?: string;
  session?: string;
};

@Injectable()
export class TelegramSessionManager {
  private readonly logger = new Logger(TelegramSessionManager.name);
  private readonly clients = new Map<string, TelegramClient>();
  private readonly qrCodes = new Map<string, string>();
  private readonly qrExpires = new Map<string, number>();
  private readonly qrHandlers = new Map<string, TelegramQrHandler>();
  private readonly messageHandlers = new Map<string, TelegramMessageHandler>();
  private readonly readHandlers = new Map<string, TelegramReadHandler>();
  private readonly reactionHandlers = new Map<
    string,
    TelegramReactionHandler
  >();
  private readonly editedHandlers = new Map<string, TelegramEditedHandler>();
  private readonly deletedHandlers = new Map<string, TelegramDeletedHandler>();
  private readonly connecting = new Set<string>();

  setQrHandler(channelId: string, handler: TelegramQrHandler): void {
    this.qrHandlers.set(channelId, handler);
  }

  setMessageHandler(channelId: string, handler: TelegramMessageHandler): void {
    this.messageHandlers.set(channelId, handler);
  }

  setReadHandler(channelId: string, handler: TelegramReadHandler): void {
    this.readHandlers.set(channelId, handler);
  }

  setReactionHandler(
    channelId: string,
    handler: TelegramReactionHandler,
  ): void {
    this.reactionHandlers.set(channelId, handler);
  }

  setEditedHandler(channelId: string, handler: TelegramEditedHandler): void {
    this.editedHandlers.set(channelId, handler);
  }

  setDeletedHandler(channelId: string, handler: TelegramDeletedHandler): void {
    this.deletedHandlers.set(channelId, handler);
  }

  getQrCode(channelId: string): { loginUrl: string; expires: number } | null {
    const loginUrl = this.qrCodes.get(channelId);
    const expires = this.qrExpires.get(channelId);

    return loginUrl && expires ? { loginUrl, expires } : null;
  }

  getClient(channelId: string): TelegramClient | undefined {
    return this.clients.get(channelId);
  }

  async connect(channel: Channel): Promise<void> {
    if (this.clients.has(channel.id) || this.connecting.has(channel.id)) {
      return;
    }

    this.connecting.add(channel.id);

    try {
      const settings = this.getSettings(channel);
      const apiId = this.getApiId(settings);
      const apiHash = this.getApiHash(settings);
      const hasSavedSession = Boolean(settings.session?.trim());
      const session = new StringSession(settings.session ?? '');
      const client = new TelegramClient(session, apiId, apiHash, {
        connectionRetries: 5,
      });

      await client.connect();

      const isAuthorized =
        hasSavedSession && (await client.checkAuthorization());

      if (!isAuthorized) {
        await client.signInUserWithQrCode(
          { apiId, apiHash },
          {
            qrCode: async ({ token, expires }) => {
              const loginUrl = `tg://login?token=${token.toString('base64url')}`;

              this.qrCodes.set(channel.id, loginUrl);
              this.qrExpires.set(channel.id, expires);
              await this.qrHandlers.get(channel.id)?.(
                channel.id,
                loginUrl,
                expires,
              );
            },
            password: async () => {
              throw new Error('Autenticação 2FA necessária para esta conta');
            },
            onError: async (error) => {
              this.logger.error(
                `Erro no login Telegram do canal ${channel.id}`,
                error,
              );
              return true;
            },
          },
        );
      }

      this.clients.set(channel.id, client);
      this.qrCodes.delete(channel.id);
      this.qrExpires.delete(channel.id);

      await this.saveSession(channel, client.session.save());
      client.addEventHandler((event: NewMessageEvent): void => {
        void this.messageHandlers.get(channel.id)?.(channel.id, event);
      }, new NewMessage({}));

      client.addEventHandler((event: MessageReadEvent): void => {
        void this.readHandlers.get(channel.id)?.(channel.id, event);
      }, new MessageRead({}));

      client.addEventHandler(
        (update: Api.UpdateMessageReactions): void => {
          void this.reactionHandlers.get(channel.id)?.(channel.id, update);
        },
        new Raw({ types: [Api.UpdateMessageReactions] }),
      );

      client.addEventHandler((event: NewMessageEvent): void => {
        void this.editedHandlers.get(channel.id)?.(channel.id, event);
      }, new EditedMessage({}));

      client.addEventHandler((event: DeletedMessageEvent): void => {
        void this.deletedHandlers.get(channel.id)?.(channel.id, event);
      }, new DeletedMessage({}));

      this.logger.log(`Sessão Telegram conectada no canal ${channel.id}`);
    } finally {
      this.connecting.delete(channel.id);
    }
  }

  async disconnect(channelId: string): Promise<void> {
    const client = this.clients.get(channelId);

    if (client) {
      await client.disconnect();
      this.clients.delete(channelId);
    }

    this.qrCodes.delete(channelId);
    this.qrExpires.delete(channelId);
  }

  private getSettings(channel: Channel): TelegramSettings {
    if (!channel.settings || typeof channel.settings !== 'object') {
      return {};
    }

    return channel.settings as TelegramSettings;
  }

  private getApiId(settings: TelegramSettings): number {
    const value = settings.apiId ?? Number(process.env.TELEGRAM_API_ID);

    if (!Number.isInteger(value) || value <= 0) {
      throw new Error('TELEGRAM_API_ID não configurado');
    }

    return value;
  }

  private getApiHash(settings: TelegramSettings): string {
    const value = settings.apiHash ?? process.env.TELEGRAM_API_HASH?.trim();

    if (!value) {
      throw new Error('TELEGRAM_API_HASH não configurado');
    }

    return value;
  }

  private async saveSession(channel: Channel, session: string): Promise<void> {
    const settings = this.getSettings(channel);

    await this.prisma.channel.update({
      where: { id: channel.id },
      data: {
        settings: {
          ...settings,
          session,
        },
      },
    });
  }

  constructor(private readonly prisma: PrismaService) {}
}
