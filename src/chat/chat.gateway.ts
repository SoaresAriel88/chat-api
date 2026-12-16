import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';

import { JwtService } from '@nestjs/jwt';
import { Server, Socket } from 'socket.io';

import type { SendMessagePayload } from './types/send-message-payload.type';

import { ChatService } from './chat.service';
import { PrismaService } from 'src/database/prisma.service';
import { NotificationService } from 'src/notification/notification.service';
import { ChatEventsService } from './chat-events.service';
import { RedisService } from 'src/redis/redis.service';
import { RoleService } from 'src/role/role.service';

type SocketAckResponse = {
  success: boolean;
  message: string;

  room?: {
    id: string;
    name: string;
    tenantId: string;
  };

  data?: unknown;
};

type SocketTypingPayload = {
  room: string;
};

type JwtPayload = {
  sub: string;
  email: string;
  tenantId: string;
};

type AuthenticatedSocketUser = {
  id: string;
  name: string;
  email: string;
  tenantId: string;
};

type OnlineUser = {
  id: string;
  name: string;
  tenantId: string;
  status: 'online';
};

type OnlineUserWithSockets = OnlineUser & {
  socketIds: Set<string>;
};

type MessageAuthor = {
  id: string;
  name: string;
} | null;

@WebSocketGateway({
  transports: ['websocket'],

  cors: {
    origin: '*',
  },
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  private readonly onlineUsersByRoom = new Map<
    string,
    Map<string, OnlineUserWithSockets>
  >();

  private readonly roomsBySocket = new Map<string, Set<string>>();

  constructor(
    private readonly chatService: ChatService,
    private readonly chatEvents: ChatEventsService,
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    private readonly notificationService: NotificationService,
    private readonly redisService: RedisService,
    private readonly roleService: RoleService,
  ) {
    this.registerChatEvents();
  }

  private registerChatEvents(): void {
    this.registerMessageEvents();
    this.registerConversationEvents();
    this.registerWhatsAppEvents();

    this.chatEvents.registerForceDisconnect((tenantId, userId) => {
      this.disconnectUserSockets(tenantId, userId);
    });
  }

  private registerMessageEvents(): void {
    this.chatEvents.registerNewMessage((roomId, message) => {
      this.emitNewMessage(roomId, message);
    });

    this.chatEvents.registerMessageStatusUpdated(
      (conversationId, messageId, status) => {
        this.server.to(conversationId).emit('chat:message_status_updated', {
          conversationId,
          messageId,
          status,
        });
      },
    );

    this.chatEvents.registerMessageReactionUpdated(
      (conversationId, messageId, reaction) => {
        this.server.to(conversationId).emit('chat:message_reaction_updated', {
          conversationId,
          messageId,
          reaction,
        });
      },
    );

    this.chatEvents.registerMessageEdited(
      (conversationId, messageId, event) => {
        this.server.to(conversationId).emit('chat:message_edited', {
          conversationId,
          messageId,
          content: event.content,
          editedAt: event.editedAt,
          interactive: event.interactive,
        });
      },
    );

    this.chatEvents.registerMessageDeleted(
      (conversationId, messageId, event) => {
        this.server.to(conversationId).emit('chat:message_deleted', {
          conversationId,
          messageId,
          deletedAt: event.deletedAt,
          mode: event.mode,
        });
      },
    );
  }

  private registerConversationEvents(): void {
    this.chatEvents.registerConversationUpdated(
      (tenantId, conversation, message) => {
        this.emitConversationUpdated(tenantId, conversation, message);
      },
    );
  }

  private registerWhatsAppEvents(): void {
    this.chatEvents.registerWhatsAppQr((tenantId, channelId, qrCode) => {
      this.emitWhatsAppQr(tenantId, channelId, qrCode);
    });

    this.chatEvents.registerWhatsAppConnection(
      (tenantId, channelId, status) => {
        this.emitWhatsAppConnection(tenantId, channelId, status);
      },
    );

    this.chatEvents.registerWhatsAppStatus(
      async (tenantId, channelId, status) => {
        await this.updateWhatsAppChannelStatus(tenantId, channelId, status);
      },
    );
  }

  async handleConnection(client: Socket): Promise<void> {
    const token = this.extractTokenFromSocket(client);

    if (!token) {
      console.warn(`Socket ${client.id} desconectado: token não informado`);

      client.disconnect(true);

      return;
    }

    try {
      const payload = await this.jwtService.verifyAsync<JwtPayload>(token, {
        secret: process.env.JWT_SECRET!,
      });

      const user = await this.prisma.user.findFirst({
        where: {
          id: payload.sub,
          tenantId: payload.tenantId,
        },

        select: {
          id: true,
          name: true,
          tenantId: true,
        },
      });

      if (!user) {
        console.warn(
          `Socket ${client.id} desconectado: usuário não encontrado`,
        );

        client.disconnect(true);

        return;
      }

      const authenticatedUser: AuthenticatedSocketUser = {
        id: user.id,
        name: user.name,
        email: payload.email,
        tenantId: user.tenantId,
      };

      client.data.user = authenticatedUser;

      await client.join(`tenant:${user.tenantId}`);
      await client.join(`tenant:${user.tenantId}:user:${user.id}`);

      await this.redisService.setOnlineUser(user.tenantId, user.id, 2592000);

      this.emitPresenceChanged(user.tenantId, user.id, 'online');

      console.log(
        `Cliente conectado: ${client.id} - ${user.name} - tenant: ${user.tenantId}`,
      );
    } catch (error) {
      console.error(`Token inválido no socket ${client.id}:`, error);

      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket): void {
    this.removeSocketFromAllRooms(client);

    const user = this.getAuthenticatedUser(client);

    if (user) {
      const hasAnotherSocket = Array.from(
        this.server.sockets.sockets.values(),
      ).some(
        (socket) =>
          socket.id !== client.id &&
          (socket.data.user as AuthenticatedSocketUser | undefined)?.id ===
            user.id,
      );

      if (!hasAnotherSocket) {
        void this.redisService.removeOnlineUser(user.tenantId, user.id);

        this.emitPresenceChanged(user.tenantId, user.id, 'offline');
      }
    }

    console.log(`Cliente desconectado: ${client.id}`);
  }

  @SubscribeMessage('chat:create_room')
  async handleCreateRoom(
    @MessageBody()
    data: {
      name?: string;
      channelId?: string;
    },

    @ConnectedSocket()
    client: Socket,
  ): Promise<SocketAckResponse> {
    const user = this.getAuthenticatedUser(client);

    if (!user) {
      return this.error('Usuário não autenticado');
    }

    const name = data.name?.trim();

    if (!name) {
      return this.error('Nome da sala é obrigatório');
    }

    try {
      const room = await this.chatService.roomCreate({
        name,
        tenantId: user.tenantId,
        channelId: data.channelId,
      });

      await client.join(room.id);

      this.addOnlineUserToRoom(room.id, client);

      this.emitOnlineUsers(room.id);

      this.emitRoomCreatedToTenant(user.tenantId, {
        id: room.id,
        name: room.name,
        tenantId: room.tenantId,
      });

      return {
        success: true,

        message: `Sala ${room.name} criada com sucesso`,

        room: {
          id: room.id,
          name: room.name,
          tenantId: room.tenantId,
        },
      };
    } catch (error) {
      console.error('Erro ao criar sala:', error);

      return this.error('Erro ao criar sala');
    }
  }

  @SubscribeMessage('chat:join_room')
  async handleJoinRoom(
    @MessageBody()
    data: {
      room?: string;
      name?: string;
    },

    @ConnectedSocket()
    client: Socket,
  ): Promise<SocketAckResponse> {
    const user = this.getAuthenticatedUser(client);

    if (!user) {
      return this.error('Usuário não autenticado');
    }

    const identifier = data.room?.trim() || data.name?.trim();

    if (!identifier) {
      return this.error('Sala não informada');
    }

    try {
      const room = await this.chatService.findRoomByIdOrName(
        identifier,
        user.tenantId,
      );

      if (!room) {
        return this.error('Sala não encontrada');
      }

      await client.join(room.id);

      this.addOnlineUserToRoom(room.id, client);

      await this.chatService.addParticipant({
        conversationId: room.id,
        userId: user.id,
        tenantId: user.tenantId,
      });

      await this.chatService.markConversationAsRead(
        room.id,
        user.id,
        user.tenantId,
      );

      this.emitOnlineUsers(room.id);

      return {
        success: true,

        message: `Entrou na sala ${room.name}`,

        room: {
          id: room.id,
          name: room.name,
          tenantId: room.tenantId,
        },
      };
    } catch (error) {
      console.error('Erro ao entrar na sala:', error);

      return this.error('Erro ao entrar na sala');
    }
  }

  @SubscribeMessage('chat:leave_room')
  async handleLeaveRoom(
    @MessageBody()
    data: {
      room?: string;
      name?: string;
    },

    @ConnectedSocket()
    client: Socket,
  ): Promise<SocketAckResponse> {
    const user = this.getAuthenticatedUser(client);

    if (!user) {
      return this.error('Usuário não autenticado');
    }

    const identifier = data.room?.trim() || data.name?.trim();

    if (!identifier) {
      return this.error('Sala não informada');
    }

    try {
      const room = await this.chatService.findRoomByIdOrName(
        identifier,
        user.tenantId,
      );

      if (!room) {
        return this.error('Sala não encontrada');
      }

      await client.leave(room.id);

      this.removeOnlineUserFromRoom(room.id, client);

      this.emitOnlineUsers(room.id);

      return {
        success: true,

        message: `Saiu da sala ${room.name}`,

        room: {
          id: room.id,
          name: room.name,
          tenantId: room.tenantId,
        },
      };
    } catch (error) {
      console.error('Erro ao sair da sala:', error);

      return this.error('Erro ao sair da sala');
    }
  }

  @SubscribeMessage('chat:send_message')
  async handleSendMessage(
    @MessageBody()
    data: SendMessagePayload,

    @ConnectedSocket()
    client: Socket,
  ): Promise<SocketAckResponse> {
    const user = this.getAuthenticatedUser(client);

    if (!user) {
      return this.error('Usuário não autenticado');
    }

    const room = data.room?.trim();

    const content = data.content?.trim();

    if (!room) {
      return this.error('Sala não informada');
    }

    if (!content) {
      return this.error('Mensagem vazia');
    }

    try {
      const conversation = await this.chatService.findConversationById(
        user.tenantId,
        room,
      );

      if (!conversation) {
        return this.error('Conversa não encontrada');
      }

      if (conversation.channelId) {
        await this.ensureSocketInRoom(client, conversation.id);

        const savedMessage = await this.chatService.sendExternalMessage({
          conversationId: conversation.id,

          tenantId: user.tenantId,

          authorId: user.id,

          message: content,

          quotedMessageId: data.replyToMessageId,
          buttons: data.buttons,
        });

        return {
          success: true,
          message: 'Mensagem externa enviada',
          data: this.buildMessagePayload(conversation.id, savedMessage),
        };
      }

      await this.ensureSocketInRoom(client, conversation.id);

      const savedMessage = await this.chatService.saveMessageByConversation({
        conversationId: conversation.id,

        tenantId: user.tenantId,

        authorId: user.id,

        content,

        replyToId: data.replyToMessageId,
      });

      this.emitNewMessage(conversation.id, savedMessage);

      await this.notifyOfflineParticipants(
        conversation.id,
        user.tenantId,
        user.id,
        savedMessage,
      );

      return {
        success: true,
        message: 'Mensagem enviada',
        data: this.buildMessagePayload(conversation.id, savedMessage),
      };
    } catch (error) {
      console.error('Erro ao enviar mensagem:', error);

      return this.error('Erro ao enviar mensagem');
    }
  }

  @SubscribeMessage('chat:send_reaction')
  async handleSendReaction(
    @MessageBody()
    data: {
      messageId?: string;
      emoji?: string;
    },
    @ConnectedSocket()
    client: Socket,
  ): Promise<SocketAckResponse> {
    const user = this.getAuthenticatedUser(client);

    if (!user) {
      return this.error('Usuário não autenticado');
    }

    if (!data.messageId?.trim()) {
      return this.error('Mensagem não informada');
    }

    try {
      await this.chatService.sendReaction({
        messageId: data.messageId,
        emoji: data.emoji ?? '',
        tenantId: user.tenantId,
        authorId: user.id,
      });

      return {
        success: true,
        message: 'Reação enviada',
      };
    } catch (error) {
      console.error('Erro ao enviar reação:', error);

      return this.error('Não foi possível enviar a reação');
    }
  }

  @SubscribeMessage('chat:delete_message')
  async handleDeleteMessage(
    @MessageBody()
    data: {
      messageId?: string;
      mode?: 'everyone' | 'me';
    },
    @ConnectedSocket()
    client: Socket,
  ): Promise<SocketAckResponse> {
    const user = this.getAuthenticatedUser(client);

    if (!user) {
      return this.error('Usuário não autenticado');
    }

    if (!data.messageId?.trim()) {
      return this.error('Mensagem não informada');
    }

    const mode = data.mode ?? 'everyone';

    try {
      const isAdmin = await this.roleService.hasPermission(
        user.id,
        user.tenantId,
        'MANAGE_USER_BLACKLIST',
      );

      const deleted = await this.chatService.removeMessage(
        data.messageId,
        user.tenantId,
        user.id,
        isAdmin,
        mode,
      );

      const audience = mode === 'me'
        ? this.server.to(`tenant:${user.tenantId}:user:${user.id}`)
        : this.server.to(deleted.conversationId).to(`tenant:${user.tenantId}`);
      audience.emit('chat:message_deleted', {
        conversationId: deleted.conversationId,
        messageId: deleted.id,
        deletedAt: deleted.deletedAt,
        mode,
      });

      return {
        success: true,
        message: 'Mensagem apagada',
        data: { id: deleted.id, mode },
      };
    } catch (error) {
      console.error('Erro ao apagar mensagem:', error);

      return this.error(
        error instanceof Error ? error.message : 'Erro ao apagar mensagem',
      );
    }
  }

  @SubscribeMessage('chat:edit_message')
  async handleEditMessage(
    @MessageBody()
    data: {
      messageId?: string;
      content?: string;
    },
    @ConnectedSocket()
    client: Socket,
  ): Promise<SocketAckResponse> {
    const user = this.getAuthenticatedUser(client);

    if (!user) {
      return this.error('Usuário não autenticado');
    }

    if (!data.messageId?.trim()) {
      return this.error('Mensagem não informada');
    }

    if (!data.content?.trim()) {
      return this.error('Conteúdo vazio');
    }

    try {
      const updated = await this.chatService.editExternalMessage({
        messageId: data.messageId,
        tenantId: user.tenantId,
        actorUserId: user.id,
        newText: data.content,
      });

      return {
        success: true,
        message: 'Mensagem editada',
        data: { id: updated.id, content: updated.content },
      };
    } catch (error) {
      console.error('Erro ao editar mensagem:', error);

      return this.error(
        error instanceof Error ? error.message : 'Erro ao editar mensagem',
      );
    }
  }

  @SubscribeMessage('chat:send_external_message')
  async handleSendExternalMessage(
    @MessageBody()
    data: {
      room: string;
      content: string;
    },

    @ConnectedSocket()
    client: Socket,
  ): Promise<SocketAckResponse> {
    const user = this.getAuthenticatedUser(client);

    if (!user) {
      return this.error('Usuário não autenticado');
    }

    const room = data.room?.trim();

    const content = data.content?.trim();

    if (!room) {
      return this.error('Conversa não informada');
    }

    if (!content) {
      return this.error('Mensagem vazia');
    }

    try {
      const conversation = await this.chatService.findConversationById(
        user.tenantId,
        room,
      );

      if (!conversation) {
        return this.error('Conversa não encontrada');
      }

      if (!conversation.channelId) {
        return this.error('Essa conversa não é externa');
      }

      const savedMessage = await this.chatService.sendExternalMessage({
        conversationId: conversation.id,

        tenantId: user.tenantId,

        authorId: user.id,

        message: content,
      });

      return {
        success: true,

        message: 'Mensagem externa enviada',

        data: {
          id: savedMessage.id,

          conversationId: savedMessage.conversationId,

          content: savedMessage.content,

          authorId: savedMessage.authorId,

          author: savedMessage.author
            ? {
                id: savedMessage.author.id,

                name: savedMessage.author.name,
              }
            : null,

          type: savedMessage.type,

          fileUrl: savedMessage.fileUrl,

          fileName: savedMessage.fileName,

          mimeType: savedMessage.mimeType,

          fileSize: savedMessage.fileSize,

          audioDuration: savedMessage.audioDuration,

          createdAt: savedMessage.createdAt,
        },
      };
    } catch (error) {
      console.error('Erro ao enviar mensagem externa:', error);

      return this.error('Erro ao enviar mensagem externa');
    }
  }

  @SubscribeMessage('chat:typing_start')
  async handleTypingStart(
    @MessageBody()
    data: SocketTypingPayload,

    @ConnectedSocket()
    client: Socket,
  ): Promise<SocketAckResponse> {
    return this.handleTyping(data, client, 'chat:user_typing');
  }

  @SubscribeMessage('chat:typing_stop')
  async handleTypingStop(
    @MessageBody()
    data: SocketTypingPayload,

    @ConnectedSocket()
    client: Socket,
  ): Promise<SocketAckResponse> {
    return this.handleTyping(data, client, 'chat:user_stop_typing');
  }

  private async handleTyping(
    data: SocketTypingPayload,
    client: Socket,
    event: string,
  ): Promise<SocketAckResponse> {
    const user = this.getAuthenticatedUser(client);

    if (!user) {
      return this.error('Usuário não autenticado');
    }

    const room = data.room?.trim();

    if (!room) {
      return this.error('Sala não informada');
    }

    try {
      const roomFound = await this.chatService.findRoomByIdOrName(
        room,
        user.tenantId,
      );

      if (!roomFound) {
        return this.error('Sala não encontrada');
      }

      client.to(roomFound.id).emit(event, {
        room: roomFound.id,
        tenantId: user.tenantId,
        author: user.name,
      });

      return {
        success: true,
        message: 'Typing enviado',
      };
    } catch (error) {
      console.error('Erro no typing:', error);

      return this.error('Erro ao processar typing');
    }
  }

  private emitWhatsAppQr(
    tenantId: string,
    channelId: string,
    qrCode: string,
  ): void {
    console.log('ENVIANDO QR WHATSAPP:', {
      tenantId,
      channelId,
    });

    this.server.to(`tenant:${tenantId}`).emit('whatsapp:qr', {
      channelId,
      qrCode,
    });
  }

  private emitWhatsAppConnection(
    tenantId: string,
    channelId: string,
    status: 'connected' | 'disconnected',
  ): void {
    console.log('ENVIANDO STATUS WHATSAPP:', {
      tenantId,
      channelId,
      status,
    });

    this.server.to(`tenant:${tenantId}`).emit('whatsapp:connection', {
      channelId,
      status,
    });
  }

  private async updateWhatsAppChannelStatus(
    tenantId: string,
    channelId: string,
    status: 'CONNECTED' | 'DISCONNECTED',
  ): Promise<void> {
    console.log('ATUALIZANDO STATUS WHATSAPP NO BANCO:', {
      tenantId,
      channelId,
      status,
    });

    const channel = await this.prisma.channel.findFirst({
      where: {
        id: channelId,
        tenantId,
      },
    });

    if (!channel) {
      console.warn(`Canal WhatsApp não encontrado: ${channelId}`);

      return;
    }

    await this.prisma.channel.update({
      where: {
        id: channel.id,
      },

      data: {
        status,
      },
    });

    console.log('STATUS WHATSAPP ATUALIZADO:', {
      channelId,
      status,
    });
  }

  private emitNewMessage(roomId: string, message: any): void {
    const payload = this.buildMessagePayload(roomId, message);

    console.log('GATEWAY - NOVA MENSAGEM:', {
      roomId,
      messageId: message.id,
      type: message.type,
    });

    this.server.to(roomId).emit('chat:new_message', payload);

    if (message.tenantId) {
      this.server
        .to(`tenant:${message.tenantId}`)
        .emit('chat:new_message', payload);
    }
  }

  private buildMessagePayload(roomId: string, message: any) {
    const author: MessageAuthor = message.author
      ? {
          id: message.author.id,

          name: message.author.name,
        }
      : null;
    console.log('BUILD MESSAGE PAYLOAD:', {
      id: message.id,
      author: message.author,
      contact: message.contact,
      conversationId: message.conversationId,
      channelId: message.channelId,
    });

    const replyToAuthorName = message.replyTo
      ? (message.replyTo.author?.name ??
        message.replyTo.contact?.name ??
        message.replyTo.authorName ??
        'Resposta')
      : undefined;

    return {
      id: message.id,

      tenantId: message.tenantId,

      room: roomId,

      conversationId: message.conversationId,

      channelId: message.channelId ?? message.conversation?.channelId ?? null,

      authorId: message.authorId,

      isFromMe: message.isFromMe ?? Boolean(message.authorId),

      author,

      contact: message.contact
        ? {
            id: message.contact.id,
            name: message.contact.name,
            avatarUrl: message.contact.avatarUrl ?? null,
          }
        : null,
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

      status: message.status ?? 'SENT',

      content: message.content,
      interactive: message.interactive,

      fileUrl: message.fileUrl,

      fileName: message.fileName,

      mimeType: message.mimeType,

      fileSize: message.fileSize,

      audioDuration: message.audioDuration,

      videoDuration: message.videoDuration ?? null,

      createdAt: message.createdAt,
    };
  }

  emitRoomCreatedToTenant(
    tenantId: string,
    room: {
      id: string;
      name: string;
      tenantId: string;
    },
  ): void {
    this.server.to(`tenant:${tenantId}`).emit('chat:room_created', room);
  }

  private emitConversationUpdated(
    tenantId: string,
    conversation: any,
    message: any,
  ): void {
    const payload = {
      conversationId: conversation.id,

      tenantId: conversation.tenantId,

      channelId: conversation.channelId ?? null,

      conversation: {
        id: conversation.id,

        tenantId: conversation.tenantId,

        channelId: conversation.channelId ?? null,

        name: conversation.name,

        contact: conversation.contact
          ? {
              id: conversation.contact.id,
              name: conversation.contact.name,
              avatarUrl: conversation.contact.avatarUrl ?? null,
            }
          : null,

        group: conversation.group
          ? {
              id: conversation.group.id,
              name: conversation.group.name,
              avatarUrl: conversation.group.avatarUrl ?? null,
            }
          : null,
      },

      lastMessage: {
        id: message.id,

        type: message.type,

        content: message.content,
      interactive: message.interactive,

        fileUrl: message.fileUrl,

        fileName: message.fileName,

        mimeType: message.mimeType,

        fileSize: message.fileSize,

        audioDuration: message.audioDuration,

        videoDuration: message.videoDuration ?? null,

        createdAt: message.createdAt,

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
              avatarUrl: message.contact.avatarUrl ?? null,
            }
          : null,
      },
    };

    console.log('GATEWAY - CONVERSATION UPDATED:', {
      conversationId: conversation.id,
      channelId: conversation.channelId ?? null,
      messageId: message.id,
    });

    this.server
      .to(`tenant:${tenantId}`)
      .emit('chat:conversation_updated', payload);
  }

  private addOnlineUserToRoom(roomId: string, client: Socket): void {
    const user = this.getAuthenticatedUser(client);

    if (!user) {
      return;
    }

    let usersInRoom = this.onlineUsersByRoom.get(roomId);

    if (!usersInRoom) {
      usersInRoom = new Map<string, OnlineUserWithSockets>();

      this.onlineUsersByRoom.set(roomId, usersInRoom);
    }

    let onlineUser = usersInRoom.get(user.id);

    if (!onlineUser) {
      onlineUser = {
        id: user.id,
        name: user.name,
        tenantId: user.tenantId,
        status: 'online',
        socketIds: new Set<string>(),
      };

      usersInRoom.set(user.id, onlineUser);
    }

    onlineUser.socketIds.add(client.id);

    let rooms = this.roomsBySocket.get(client.id);

    if (!rooms) {
      rooms = new Set<string>();

      this.roomsBySocket.set(client.id, rooms);
    }

    rooms.add(roomId);
  }

  private removeOnlineUserFromRoom(roomId: string, client: Socket): void {
    const user = this.getAuthenticatedUser(client);

    if (!user) {
      return;
    }

    const users = this.onlineUsersByRoom.get(roomId);

    if (!users) {
      return;
    }

    const onlineUser = users.get(user.id);

    if (!onlineUser) {
      return;
    }

    onlineUser.socketIds.delete(client.id);

    if (onlineUser.socketIds.size === 0) {
      users.delete(user.id);
    }

    if (users.size === 0) {
      this.onlineUsersByRoom.delete(roomId);
    }

    const rooms = this.roomsBySocket.get(client.id);

    if (rooms) {
      rooms.delete(roomId);

      if (rooms.size === 0) {
        this.roomsBySocket.delete(client.id);
      }
    }
  }

  private emitOnlineUsers(roomId: string): void {
    const users = this.onlineUsersByRoom.get(roomId);

    const onlineUsers: OnlineUser[] = users
      ? Array.from(users.values()).map((user) => ({
          id: user.id,
          name: user.name,
          tenantId: user.tenantId,
          status: user.status,
        }))
      : [];

    this.server.to(roomId).emit('chat:online_users', {
      room: roomId,
      users: onlineUsers,
    });
  }

  private removeSocketFromAllRooms(client: Socket): void {
    const rooms = this.roomsBySocket.get(client.id);

    if (!rooms) {
      return;
    }

    const roomIds = Array.from(rooms);

    for (const roomId of roomIds) {
      this.removeOnlineUserFromRoom(roomId, client);

      this.emitOnlineUsers(roomId);
    }

    this.roomsBySocket.delete(client.id);
  }

  disconnectUserSockets(tenantId: string, userId: string): void {
    for (const socket of this.server.sockets.sockets.values()) {
      const socketUser = socket.data.user as
        | AuthenticatedSocketUser
        | undefined;

      if (socketUser?.id === userId && socketUser.tenantId === tenantId) {
        socket.emit('users:banned', {
          tenantId,
          userId,
        });

        socket.disconnect(true);
      }
    }

    void this.redisService.removeOnlineUser(tenantId, userId);

    this.emitPresenceChanged(tenantId, userId, 'offline');
  }

  private emitPresenceChanged(
    tenantId: string,
    userId: string,
    status: 'online' | 'offline',
  ): void {
    this.server.to(`tenant:${tenantId}`).emit('users:presence_changed', {
      tenantId,
      userId,
      status,
    });
  }

  private async notifyOfflineParticipants(
    conversationId: string,
    tenantId: string,
    currentUserId: string,
    message: any,
  ): Promise<void> {
    const participants = await this.chatService.findConversationParticipants(
      conversationId,
      tenantId,
      currentUserId,
    );

    const onlineUsers = this.onlineUsersByRoom.get(conversationId);

    for (const participant of participants) {
      const isOnline = onlineUsers?.has(participant.user.id);

      if (isOnline) {
        continue;
      }

      await this.notificationService.sendPushToUser(
        participant.user.id,

        `Nova mensagem de ${message.author?.name ?? 'Usuário'}`,

        message.content ?? 'Você recebeu uma nova mensagem',
      );
    }
  }

  private async ensureSocketInRoom(
    client: Socket,
    roomId: string,
  ): Promise<void> {
    if (client.rooms.has(roomId)) {
      return;
    }

    await client.join(roomId);

    this.addOnlineUserToRoom(roomId, client);

    this.emitOnlineUsers(roomId);
  }

  private extractTokenFromSocket(client: Socket): string | null {
    const authToken = client.handshake.auth?.token;

    if (typeof authToken === 'string' && authToken.trim()) {
      return authToken.trim();
    }

    const authorization = client.handshake.headers.authorization;

    if (typeof authorization === 'string') {
      const [type, token] = authorization.split(' ');

      if (type === 'Bearer' && token) {
        return token.trim();
      }
    }

    return null;
  }

  private getAuthenticatedUser(client: Socket): AuthenticatedSocketUser | null {
    return (client.data.user as AuthenticatedSocketUser | undefined) ?? null;
  }

  private error(message: string): SocketAckResponse {
    return {
      success: false,
      message,
    };
  }
}
