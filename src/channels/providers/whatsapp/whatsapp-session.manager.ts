import { Injectable, Logger } from '@nestjs/common';
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  normalizeMessageContent,
  proto,
  useMultiFileAuthState,
  WAMessageStubType,
  type ConnectionState,
  type MessageUserReceiptUpdate,
  type WAMessage,
  type WAMessageUpdate,
  type WASocket,
} from '@whiskeysockets/baileys';

import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import qrcode from 'qrcode-terminal';
import pino from 'pino';

import { WhatsAppIncomingMessage } from './types/whatsapp-message.interface';
import { readWhatsAppEdit } from './whatsapp-message-events';
import { WhatsAppSecretEvents } from './whatsapp-secret-events';

type ConnectionStatus = 'connecting' | 'connected' | 'disconnected';

type ConnectionHandler = (channelId: string) => Promise<void>;

type QrCodeHandler = (channelId: string, qr: string) => Promise<void>;

type MessageHandler = (
  channelId: string,
  message: WhatsAppIncomingMessage,
) => Promise<void>;

type MessageStatusHandler = (
  channelId: string,
  update: WAMessageUpdate,
) => Promise<void>;

type MessageReactionHandler = (
  channelId: string,
  key: WAMessage['key'],
  reaction: { text?: string | null; key?: WAMessage['key'] | null },
) => Promise<void>;

type MessageReceiptHandler = (
  channelId: string,
  update: MessageUserReceiptUpdate,
) => Promise<void>;

type MessageEditHandler = (
  channelId: string,
  key: WAMessage['key'],
  editedMessage?: WAMessage,
) => Promise<void>;

type MessageDeleteHandler = (
  channelId: string,
  key: WAMessage['key'],
) => Promise<void>;

type ChannelHandlers = {
  onConnected?: ConnectionHandler;
  onQrGenerated?: QrCodeHandler;
  onDisconnected?: ConnectionHandler;
  onMessage?: MessageHandler;
  onMessageStatus?: MessageStatusHandler;
  onMessageReceipt?: MessageReceiptHandler;
  onMessageReaction?: MessageReactionHandler;
  onMessageEdit?: MessageEditHandler;
  onMessageDelete?: MessageDeleteHandler;
};

@Injectable()
export class WhatsAppSessionManager {
  private readonly logger = new Logger(WhatsAppSessionManager.name);

  private readonly baileysLogger = pino({
    level: 'silent',
  });

  private readonly sessions = new Map<string, WASocket>();
  private readonly messageTasks = new Map<string, Promise<void>>();
  private readonly secretStores = new Map<string, WhatsAppSecretEvents>();

  private enqueueMessageTask(
    channelId: string,
    task: () => Promise<void>,
  ): void {
    const previous = this.messageTasks.get(channelId) ?? Promise.resolve();
    const next = previous.then(task).catch((error: unknown) => {
      this.logger.error(
        `Falha ao processar evento WhatsApp do canal ${channelId}`,
        error,
      );
    });
    this.messageTasks.set(channelId, next);
    void next.then(() => {
      if (this.messageTasks.get(channelId) === next)
        this.messageTasks.delete(channelId);
    });
  }

  private readonly qrCodes = new Map<string, string>();

  private readonly connectionStatus = new Map<string, ConnectionStatus>();

  private readonly handlers = new Map<string, ChannelHandlers>();

  private readonly creatingSessions = new Set<string>();

  private readonly reconnectingSessions = new Set<string>();

  private readonly intentionalDisconnects = new Set<string>();

  private readonly sessionVersions = new Map<string, number>();

  private readonly reconnectAttempts = new Map<string, number>();

  exists(channelId: string): boolean {
    return this.sessions.has(channelId);
  }

  isConnected(channelId: string): boolean {
    return this.connectionStatus.get(channelId) === 'connected';
  }

  getConnectionStatus(channelId: string): ConnectionStatus {
    return this.connectionStatus.get(channelId) ?? 'disconnected';
  }

  getQrCode(channelId: string): string | null {
    return this.qrCodes.get(channelId) ?? null;
  }

  hasQrCode(channelId: string): boolean {
    return this.qrCodes.has(channelId);
  }

  private setQrCode(channelId: string, qr: string): void {
    this.qrCodes.set(channelId, qr);
  }

  private clearQrCode(channelId: string): void {
    this.qrCodes.delete(channelId);
  }

  private getOrCreateHandlers(channelId: string): ChannelHandlers {
    let handlers = this.handlers.get(channelId);

    if (!handlers) {
      handlers = {};
      this.handlers.set(channelId, handlers);
    }

    return handlers;
  }

  setConnectionHandler(channelId: string, callback: ConnectionHandler): void {
    const handlers = this.getOrCreateHandlers(channelId);

    handlers.onConnected = callback;
  }

  setQrCodeHandler(channelId: string, callback: QrCodeHandler): void {
    const handlers = this.getOrCreateHandlers(channelId);

    handlers.onQrGenerated = callback;
  }

  setDisconnectedHandler(channelId: string, callback: ConnectionHandler): void {
    const handlers = this.getOrCreateHandlers(channelId);

    handlers.onDisconnected = callback;
  }

  setMessageHandler(channelId: string, callback: MessageHandler): void {
    const handlers = this.getOrCreateHandlers(channelId);

    handlers.onMessage = callback;
  }

  setMessageStatusHandler(
    channelId: string,
    callback: MessageStatusHandler,
  ): void {
    const handlers = this.getOrCreateHandlers(channelId);

    handlers.onMessageStatus = callback;
  }

  setMessageReceiptHandler(
    channelId: string,
    callback: MessageReceiptHandler,
  ): void {
    const handlers = this.getOrCreateHandlers(channelId);

    handlers.onMessageReceipt = callback;
  }

  setMessageReactionHandler(
    channelId: string,
    callback: MessageReactionHandler,
  ): void {
    const handlers = this.getOrCreateHandlers(channelId);

    handlers.onMessageReaction = callback;
  }

  setMessageEditHandler(channelId: string, callback: MessageEditHandler): void {
    const handlers = this.getOrCreateHandlers(channelId);

    handlers.onMessageEdit = callback;
  }

  setMessageDeleteHandler(
    channelId: string,
    callback: MessageDeleteHandler,
  ): void {
    const handlers = this.getOrCreateHandlers(channelId);

    handlers.onMessageDelete = callback;
  }

  async create(channelId: string): Promise<void> {
    if (this.sessions.has(channelId)) {
      this.logger.debug(`Sessão já existe: ${channelId}`);

      return;
    }

    if (this.creatingSessions.has(channelId)) {
      this.logger.debug(`Sessão já está sendo criada: ${channelId}`);

      return;
    }

    this.creatingSessions.add(channelId);

    try {
      this.connectionStatus.set(channelId, 'connecting');

      this.clearQrCode(channelId);

      this.logger.log(`Criando sessão WhatsApp: ${channelId}`);

      const sessionPath = join('sessions', channelId);

      const { state, saveCreds } = await useMultiFileAuthState(sessionPath);

      const version = (this.sessionVersions.get(channelId) ?? 0) + 1;

      this.sessionVersions.set(channelId, version);

      const secretStore = new WhatsAppSecretEvents(
        join(sessionPath, 'message-secrets'),
      );
      this.secretStores.set(channelId, secretStore);
      const socket = makeWASocket({
        auth: state,
        logger: this.baileysLogger,
        getMessage: async (key) =>
          (await secretStore.find(key, socket))?.message ?? undefined,
      });

      const sendMessage = socket.sendMessage.bind(socket);
      socket.sendMessage = async (...args) => {
        const sent: WAMessage | undefined = await sendMessage(...args);
        if (sent)
          await secretStore.remember(sent).catch((error: unknown) => {
            this.logger.error(
              'Falha ao guardar mensagem WhatsApp enviada para decodificação de eventos',
              error,
            );
          });
        return sent;
      };

      socket.ev.on('messaging-history.set', ({ messages }) => {
        for (const message of messages) {
          this.enqueueMessageTask(channelId, () =>
            secretStore.remember(message),
          );
        }
      });

      this.sessions.set(channelId, socket);

      socket.ev.on('creds.update', () => {
        void saveCreds();
      });

      socket.ev.on('connection.update', (update) => {
        void this.handleConnectionUpdate(channelId, socket, version, update);
      });

      socket.ev.on('messages.upsert', ({ messages, type }) => {
        for (const message of messages) {
          this.enqueueMessageTask(channelId, () =>
            this.handleIncomingMessage(channelId, socket, message, type),
          );
        }
      });

      socket.ev.on('messages.update', (updates) => {
        const handlers = this.handlers.get(channelId);

        for (const update of updates) {
          for (const reaction of update.update.reactions ?? []) {
            if (handlers?.onMessageReaction) {
              this.enqueueMessageTask(channelId, () => handlers.onMessageReaction!(channelId, update.key, reaction));
            }
          }
          if (this.isMessageEditUpdate(update)) {
            const edited = this.extractEditedMessage(
              update.update.message,
              update.key,
            );
            if (handlers?.onMessageEdit && edited) {
              this.enqueueMessageTask(channelId, () =>
                handlers.onMessageEdit!(channelId, edited.key, edited),
              );
            }
            continue;
          }

          if (this.isMessageDeleteUpdate(update)) {
            if (handlers?.onMessageDelete) {
              void handlers.onMessageDelete(channelId, update.key);
            }
            continue;
          }

          if (handlers?.onMessageStatus && update.update.status !== undefined) {
            void handlers.onMessageStatus(channelId, update);
          }
        }
      });

      socket.ev.on('message-receipt.update', (updates) => {
        const handlers = this.handlers.get(channelId);

        for (const update of updates) {
          if (handlers?.onMessageReceipt) {
            void handlers.onMessageReceipt(channelId, update);
          }
        }
      });

      socket.ev.on('messages.reaction', (updates) => {
        const handlers = this.handlers.get(channelId);

        for (const update of updates) {
          if (handlers?.onMessageReaction) {
            this.enqueueMessageTask(channelId, () =>
              handlers.onMessageReaction!(
                channelId,
                update.key,
                update.reaction,
              ),
            );
          }
        }
      });
    } catch (error) {
      this.logger.error(`Erro ao criar sessão ${channelId}`, error);

      this.sessions.delete(channelId);

      this.connectionStatus.set(channelId, 'disconnected');

      throw error;
    } finally {
      this.creatingSessions.delete(channelId);
    }
  }

  private async handleConnectionUpdate(
    channelId: string,
    socket: WASocket,
    version: number,
    update: Partial<ConnectionState>,
  ): Promise<void> {
    if (this.sessionVersions.get(channelId) !== version) {
      return;
    }

    if (this.sessions.get(channelId) !== socket) {
      return;
    }

    const { connection, qr, lastDisconnect } = update;

    const statusCode = this.getStatusCode(lastDisconnect);

    this.logger.debug(
      [
        '================ WHATSAPP CONNECTION UPDATE ================',
        `Channel: ${channelId}`,
        `Connection: ${connection ?? 'undefined'}`,
        `QR: ${qr ? 'SIM' : 'NÃO'}`,
        `Status Code: ${statusCode ?? 'undefined'}`,
        `Last Disconnect: ${lastDisconnect?.error ?? 'undefined'}`,
        '==============================================================',
      ].join('\n'),
    );

    if (qr) {
      await this.handleQrCode(channelId, qr);
    }

    if (connection === 'open') {
      await this.handleConnected(channelId, socket);

      return;
    }

    if (connection === 'close') {
      await this.handleClosed(channelId, socket, statusCode);
    }
  }

  private async handleQrCode(channelId: string, qr: string): Promise<void> {
    this.connectionStatus.set(channelId, 'connecting');

    this.setQrCode(channelId, qr);

    this.logger.log(`Novo QR Code gerado: ${channelId}`);

    qrcode.generate(qr, {
      small: true,
    });

    const handlers = this.handlers.get(channelId);

    if (handlers?.onQrGenerated) {
      await handlers.onQrGenerated(channelId, qr);
    }
  }

  private async handleConnected(
    channelId: string,
    socket: WASocket,
  ): Promise<void> {
    if (this.sessions.get(channelId) !== socket) {
      return;
    }

    this.connectionStatus.set(channelId, 'connected');

    this.clearQrCode(channelId);

    this.reconnectingSessions.delete(channelId);

    this.reconnectAttempts.delete(channelId);

    this.logger.log(`WhatsApp conectado: ${channelId}`);

    const handlers = this.handlers.get(channelId);

    if (handlers?.onConnected) {
      await handlers.onConnected(channelId);
    }
  }

  private async handleClosed(
    channelId: string,
    socket: WASocket,
    statusCode?: number,
  ): Promise<void> {
    if (this.sessions.get(channelId) !== socket) {
      return;
    }

    this.sessions.delete(channelId);

    this.clearQrCode(channelId);

    this.connectionStatus.set(channelId, 'disconnected');

    this.logger.warn(
      `WhatsApp desconectado: ${channelId} | code=${statusCode ?? 'unknown'}`,
    );

    if (this.intentionalDisconnects.has(channelId)) {
      this.intentionalDisconnects.delete(channelId);

      this.reconnectAttempts.delete(channelId);

      await this.notifyDisconnected(channelId);

      return;
    }

    if (statusCode === DisconnectReason.loggedOut) {
      await this.handleLoggedOut(channelId);

      return;
    }

    if (statusCode === DisconnectReason.restartRequired) {
      await this.handleRestartRequired(channelId);

      return;
    }

    await this.notifyDisconnected(channelId);

    await this.handleAutomaticReconnect(channelId);
  }

  private async handleLoggedOut(channelId: string): Promise<void> {
    this.logger.warn(`Sessão WhatsApp inválida/removida: ${channelId}`);

    this.reconnectingSessions.delete(channelId);

    this.reconnectAttempts.delete(channelId);

    await this.clearSession(channelId);

    this.connectionStatus.set(channelId, 'disconnected');

    await this.notifyDisconnected(channelId);
  }

  private async handleRestartRequired(channelId: string): Promise<void> {
    this.logger.warn(`WhatsApp solicitou restart: ${channelId}`);

    if (this.reconnectingSessions.has(channelId)) {
      return;
    }

    this.reconnectingSessions.add(channelId);

    try {
      await this.delay(1000);

      if (this.sessions.has(channelId)) {
        return;
      }

      this.connectionStatus.set(channelId, 'connecting');

      await this.create(channelId);
    } catch (error) {
      this.logger.error(`Erro ao reiniciar WhatsApp ${channelId}`, error);

      this.connectionStatus.set(channelId, 'disconnected');

      await this.notifyDisconnected(channelId);
    } finally {
      this.reconnectingSessions.delete(channelId);
    }
  }

  private async handleAutomaticReconnect(channelId: string): Promise<void> {
    if (this.reconnectingSessions.has(channelId)) {
      return;
    }

    if (this.intentionalDisconnects.has(channelId)) {
      return;
    }

    if (this.sessions.has(channelId)) {
      return;
    }

    this.reconnectingSessions.add(channelId);

    try {
      const currentAttempt = this.reconnectAttempts.get(channelId) ?? 0;

      const nextAttempt = currentAttempt + 1;

      this.reconnectAttempts.set(channelId, nextAttempt);

      const delay = this.getReconnectDelay(nextAttempt);

      this.logger.warn(
        `Tentando reconectar WhatsApp ${channelId} ` +
          `(tentativa ${nextAttempt}) ` +
          `em ${delay}ms`,
      );

      await this.delay(delay);

      if (this.intentionalDisconnects.has(channelId)) {
        return;
      }

      if (this.sessions.has(channelId)) {
        return;
      }

      this.connectionStatus.set(channelId, 'connecting');

      await this.create(channelId);

      this.logger.log(
        `Nova tentativa de conexão WhatsApp iniciada: ${channelId}`,
      );
    } catch (error) {
      this.logger.error(`Falha ao reconectar WhatsApp ${channelId}`, error);

      this.connectionStatus.set(channelId, 'disconnected');
    } finally {
      this.reconnectingSessions.delete(channelId);
    }
  }

  private getReconnectDelay(attempt: number): number {
    if (attempt === 1) {
      return 2000;
    }

    if (attempt === 2) {
      return 5000;
    }

    if (attempt === 3) {
      return 10000;
    }

    return 15000;
  }

  private async notifyDisconnected(channelId: string): Promise<void> {
    const handlers = this.handlers.get(channelId);

    if (handlers?.onDisconnected) {
      await handlers.onDisconnected(channelId);
    }
  }

  getSession(channelId: string): WASocket | undefined {
    return this.sessions.get(channelId);
  }

  async getProfilePictureUrl(
    channelId: string,
    jid: string,
  ): Promise<string | undefined> {
    const socket = this.sessions.get(channelId);

    if (!socket || !jid) {
      return undefined;
    }

    try {
      return await socket.profilePictureUrl(jid, 'image');
    } catch (error) {
      this.logger.debug(
        `Foto de perfil indisponível para ${jid} no canal ${channelId}, ERROR: ${error}`,
      );

      return undefined;
    }
  }

  async disconnect(channelId: string): Promise<void> {
    const socket = this.sessions.get(channelId);

    this.intentionalDisconnects.add(channelId);

    this.connectionStatus.set(channelId, 'disconnected');

    this.clearQrCode(channelId);

    this.reconnectingSessions.delete(channelId);

    this.reconnectAttempts.delete(channelId);

    try {
      if (socket) {
        try {
          await socket.ws?.close();
        } catch (error) {
          this.logger.warn(`Erro ao fechar socket ${channelId}`, error);
        }
      }

      this.sessions.delete(channelId);

      await this.clearSession(channelId);

      this.logger.log(`Sessão WhatsApp removida manualmente: ${channelId}`);
    } finally {
      this.intentionalDisconnects.delete(channelId);

      this.clearQrCode(channelId);

      this.connectionStatus.set(channelId, 'disconnected');
    }
  }

  async testRestartRequired(channelId: string): Promise<void> {
    const socket = this.sessions.get(channelId);

    if (!socket) {
      throw new Error(`WhatsApp não está conectado: ${channelId}`);
    }

    this.logger.warn(`TESTE 515 - Simulando restartRequired: ${channelId}`);

    await this.handleClosed(
      channelId,
      socket,
      DisconnectReason.restartRequired,
    );
  }

  private async handleIncomingMessage(
    channelId: string,
    socket: WASocket,
    message: WAMessage,
    type: string,
  ): Promise<void> {
    if (this.sessions.get(channelId) !== socket) {
      return;
    }

    const remoteJid = message.key?.remoteJid ?? '';

    this.logger.debug(
      [
        '================ WHATSAPP MESSAGE ================',
        `Channel: ${channelId}`,
        `Type: ${type}`,
        `RemoteJid: ${remoteJid}`,
        `RemoteJidAlt: ${message.key?.remoteJidAlt}`,
        `Participant: ${message.key?.participant}`,
        `ParticipantAlt: ${message.key?.participantAlt}`,
        `FromMe: ${message.key?.fromMe}`,
        `PushName: ${message.pushName}`,
        '===================================================',
      ].join('\n'),
    );

    if (remoteJid === 'status@broadcast') {
      return;
    }

    const secretStore = this.secretStores.get(channelId);
    if (secretStore) {
      await secretStore.remember(message).catch((error: unknown) => {
        this.logger.error(
          'Falha ao guardar mensagem WhatsApp recebida para decodificação de eventos',
          error,
        );
      });
      const content = normalizeMessageContent(message.message);
      if (
        content?.encReactionMessage ||
        content?.secretEncryptedMessage?.secretEncType ===
          proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT
      ) {
        try {
          message = (await secretStore.decode(message, socket)) ?? message;
        } catch (error) {
          this.logger.warn(
            `Evento WhatsApp criptografado não processado (${channelId}/${message.key.id}): ${error instanceof Error ? error.message : 'erro desconhecido'}`,
          );
          return;
        }
      }
    }

    const protocolHandlers = this.handlers.get(channelId);
    const reaction = normalizeMessageContent(message.message)?.reactionMessage;
    if (reaction?.key && protocolHandlers?.onMessageReaction) {
      await protocolHandlers.onMessageReaction(channelId, reaction.key, {
        text: reaction.text,
        key: message.key,
      });
      return;
    }
    const protocolMessage = normalizeMessageContent(
      message.message,
    )?.protocolMessage;

    const edit = readWhatsAppEdit(message.message, message.key);
    if (edit.isEdit) {
      if (protocolHandlers?.onMessageEdit && edit.edited) {
        await protocolHandlers.onMessageEdit(
          channelId,
          edit.edited.key,
          edit.edited,
        );
      }
      return;
    }

    if (this.isDeleteProtocol(protocolMessage) || this.isRevokeStub(message)) {
      if (protocolHandlers?.onMessageDelete) {
        await protocolHandlers.onMessageDelete(channelId, message.key);
      }
      return;
    }

    const isGroup = remoteJid.endsWith('@g.us');

    const participantJid = message.key?.participant ?? '';

    const participantAlt = message.key?.participantAlt ?? '';

    const phoneJid = isGroup
      ? participantAlt || participantJid
      : message.key?.remoteJidAlt || remoteJid;

    const phone = phoneJid.replace('@s.whatsapp.net', '').replace('@lid', '');

    let groupName: string | undefined;

    if (isGroup) {
      try {
        const metadata = await socket.groupMetadata(remoteJid);

        groupName = metadata.subject;
      } catch (error) {
        this.logger.error(`Erro ao buscar grupo ${remoteJid}`, error);
      }
    }
    const whatsappMessageId = message.key?.id;

    if (!whatsappMessageId) {
      this.logger.warn(`Mensagem WhatsApp sem ID ignorada: ${channelId}`);

      return;
    }

    const incomingMessage: WhatsAppIncomingMessage = {
      phone,

      pushName: message.pushName || undefined,

      text:
        message.message?.conversation ??
        message.message?.extendedTextMessage?.text ??
        '',

      fromMe: Boolean(message.key?.fromMe),

      whatsappMessageId,

      groupJid: isGroup ? remoteJid : undefined,

      groupName,

      participantJid: isGroup ? participantJid : undefined,

      participantAlt: isGroup ? participantAlt : undefined,

      raw: message,
    };

    this.logger.debug(
      `Mensagem WhatsApp normalizada: ${JSON.stringify(
        {
          channelId,
          phone: incomingMessage.phone,
          groupJid: incomingMessage.groupJid,
          groupName: incomingMessage.groupName,
          pushName: incomingMessage.pushName,
          fromMe: incomingMessage.fromMe,
        },
        null,
        2,
      )}`,
    );

    const handlers = this.handlers.get(channelId);

    if (handlers?.onMessage) {
      await handlers.onMessage(channelId, incomingMessage);
    }
    for (const reaction of message.reactions ?? []) {
      await handlers?.onMessageReaction?.(channelId, message.key, reaction);
    }
  }

  private isDeleteProtocol(protocolMessage: unknown): boolean {
    const pm = protocolMessage as {
      type?: number | string;
    } | null;

    return Boolean(pm && (pm.type === 0 || 'REVOKE' === pm.type));
  }

  private isRevokeStub(message: WAMessage): boolean {
    return message.messageStubType === WAMessageStubType.REVOKE;
  }

  private isMessageEditUpdate(update: WAMessageUpdate): boolean {
    return readWhatsAppEdit(update.update?.message, update.key).isEdit;
  }

  private isMessageDeleteUpdate(update: WAMessageUpdate): boolean {
    const protocolMessage = update.update?.message?.protocolMessage;

    if (this.isDeleteProtocol(protocolMessage)) {
      return true;
    }

    return update.update?.messageStubType === WAMessageStubType.REVOKE;
  }

  private extractEditedMessage(
    update: WAMessage['message'],
    fallbackKey: WAMessage['key'],
  ): WAMessage | undefined {
    return readWhatsAppEdit(update, fallbackKey).edited;
  }

  async downloadMedia(channelId: string, message: WAMessage): Promise<Buffer> {
    const socket = this.sessions.get(channelId);

    if (!socket) {
      throw new Error('WhatsApp não está conectado');
    }

    return downloadMediaMessage(
      message,
      'buffer',
      {},
      {
        reuploadRequest: async (msg: WAMessage) => {
          return socket.updateMediaMessage(msg);
        },

        logger: this.baileysLogger,
      },
    );
  }

  private getStatusCode(
    lastDisconnect: ConnectionState['lastDisconnect'] | undefined,
  ): number | undefined {
    return (
      lastDisconnect?.error as {
        output?: {
          statusCode?: number;
        };
      }
    )?.output?.statusCode;
  }

  private async clearSession(channelId: string): Promise<void> {
    const sessionPath = join('sessions', channelId);

    try {
      await rm(sessionPath, {
        recursive: true,
        force: true,
      });

      this.logger.log(`Credenciais removidas: ${channelId}`);
    } catch (error) {
      this.logger.error(`Erro ao remover sessão ${channelId}`, error);
    }
  }

  private async delay(milliseconds: number): Promise<void> {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, milliseconds);
    });
  }
}
