jest.mock('src/database/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('src/channels/channels.factory', () => ({
  ChannelsFactory: class {},
}));
jest.mock('src/channels/providers/whatsapp/whatsapp-session.manager', () => ({
  WhatsAppSessionManager: class {},
}));
jest.mock('src/channels/providers/telegram-session.manager', () => ({
  TelegramSessionManager: class {},
}));
jest.mock('src/notification/notification.service', () => ({
  NotificationService: class {},
}));
jest.mock('src/redis/redis.service', () => ({ RedisService: class {} }));
jest.mock('src/role/role.service', () => ({ RoleService: class {} }));
jest.mock('@whiskeysockets/baileys', () => ({
  normalizeMessageContent: (value: any) =>
    value?.viewOnceMessage?.message ?? value,
}));

import { ChatService } from '../src/chat/chat.service';
import { WhatsAppMessageService } from '../src/channels/providers/whatsapp/whatsapp-message.service';
import { TelegramMessageService } from '../src/channels/providers/telegram-message.service';
import {
  parseWhatsAppInteractive,
  validateQuickReplies,
} from '../src/channels/providers/quick-replies';
import { Api } from 'teleproto/tl';
import { ChatGateway } from '../src/chat/chat.gateway';
import { readWhatsAppEdit } from '../src/channels/providers/whatsapp/whatsapp-message-events';

const channel = { tenantId: 'tenant' };
function dependencies() {
  return {
    prisma: {
      channel: { findUnique: jest.fn().mockResolvedValue(channel) },
      conversation: { findFirst: jest.fn().mockResolvedValue({ id: 'room' }) },
      message: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'target',
          conversationId: 'room',
          type: 'TEXT',
        }),
        findMany: jest.fn(),
        update: jest.fn(),
      },
      messageDelete: { upsert: jest.fn() },
      contactIdentity: {
        findUnique: jest.fn().mockResolvedValue({ contactId: 'contact' }),
      },
      messageReaction: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
        deleteMany: jest.fn(),
        upsert: jest.fn().mockResolvedValue({
          id: 'r',
          emoji: '👍',
          contactId: 'contact',
          authorId: null,
        }),
      },
    },
    events: {
      emitMessageReactionUpdated: jest.fn(),
      emitMessageEdited: jest.fn(),
    },
    factory: { getProvider: jest.fn() },
  };
}

describe('regressões de mensagens', () => {
  it('recebe reação pelo payload bruto sem depender do evento messages.reaction', async () => {
    const d = dependencies();
    const service = new WhatsAppMessageService(
      d.prisma as any,
      d.events as any,
      {} as any,
    );
    const reaction = jest.spyOn(service, 'processReaction').mockResolvedValue();
    const sender = {
      id: 'reaction',
      remoteJid: '5511@s.whatsapp.net',
      fromMe: false,
    };
    await service.process('channel', {
      raw: {
        key: sender,
        message: { reactionMessage: { key: { id: 'original' }, text: '❤️' } },
      },
    });
    expect(reaction).toHaveBeenCalledWith(
      'channel',
      { id: 'original' },
      '❤️',
      sender,
    );
  });

  it('identifica a reação por LID usando o contato da conversa individual', async () => {
    const d = dependencies();
    d.prisma.contactIdentity.findUnique.mockResolvedValue(null);
    d.prisma.message.findFirst.mockResolvedValue({
      id: 'target',
      conversationId: 'room',
      conversation: { contactId: 'contact', groupId: null },
    });
    const service = new WhatsAppMessageService(
      d.prisma as any,
      d.events as any,
      { getSession: () => undefined } as any,
    );
    await service.processReaction('channel', { id: 'original' }, '👍', {
      remoteJid: '123@lid',
      fromMe: false,
    });
    expect(d.prisma.messageReaction.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          messageId_contactId: { messageId: 'target', contactId: 'contact' },
        },
      }),
    );
  });

  it('reconhece edição dentro de deviceSentMessage e associatedChildMessage', () => {
    const key = { id: 'original' };
    const payload = {
      deviceSentMessage: {
        message: {
          associatedChildMessage: {
            message: {
              editedMessage: { message: { conversation: 'corrigida' } },
            },
          },
        },
      },
    };
    expect(readWhatsAppEdit(payload, key).edited?.message?.conversation).toBe(
      'corrigida',
    );
  });
  it('roteia editedMessage em upsert para edição, sem criar uma mensagem nova', async () => {
    const { WhatsAppSessionManager } = jest.requireActual(
      '../src/channels/providers/whatsapp/whatsapp-session.manager',
    );
    const manager = Object.create(WhatsAppSessionManager.prototype);
    const socket = {};
    const onMessage = jest.fn();
    const onMessageEdit = jest.fn();
    manager.sessions = new Map([['channel', socket]]);
    manager.secretStores = new Map();
    manager.handlers = new Map([['channel', { onMessage, onMessageEdit }]]);
    manager.logger = { debug: jest.fn() };
    const key = { id: 'original', remoteJid: '5511@s.whatsapp.net' };
    await manager.handleIncomingMessage(
      'channel',
      socket,
      {
        key,
        message: {
          ephemeralMessage: {
            message: {
              editedMessage: { message: { conversation: 'corrigida' } },
            },
          },
        },
      },
      'notify',
    );
    expect(onMessage).not.toHaveBeenCalled();
    expect(onMessageEdit).toHaveBeenCalledWith('channel', key, {
      key,
      message: { conversation: 'corrigida' },
    });
  });

  it('usa o ID original do protocolo de edição, mesmo dentro de envelopes', () => {
    const edit = readWhatsAppEdit(
      {
        editedMessage: {
          message: {
            protocolMessage: {
              type: 14,
              key: { id: 'original' },
              editedMessage: { conversation: 'corrigida' },
            },
          },
        },
      },
      { id: 'event', remoteJid: '5511@s.whatsapp.net' },
    );
    expect(edit.edited?.key.id).toBe('original');
    expect(edit.edited?.message?.conversation).toBe('corrigida');
    expect(
      readWhatsAppEdit({ protocolMessage: { type: 14 } }, { id: 'event' }),
    ).toEqual({ isEdit: true, edited: undefined });
  });

  it('protege a persistência se uma edição chegar diretamente ao serviço de mensagens', async () => {
    const d = dependencies();
    const service = new WhatsAppMessageService(
      d.prisma as any,
      d.events as any,
      {} as any,
    );
    const processEdit = jest.spyOn(service, 'processEdit').mockResolvedValue();
    await service.process('channel', {
      raw: {
        key: { id: 'original' },
        message: { editedMessage: { message: { conversation: 'texto' } } },
      },
    });
    expect(processEdit).toHaveBeenCalledTimes(1);
    expect(d.prisma.channel.findUnique).not.toHaveBeenCalled();
  });

  it('ignora eventos WhatsApp sem texto ou mídia antes de criar conversa e mensagem', async () => {
    const d = dependencies();
    const service = new WhatsAppMessageService(
      d.prisma as any,
      d.events as any,
      {} as any,
    );
    await service.process('channel', {
      raw: {
        key: { id: 'event', remoteJid: '5511@s.whatsapp.net' },
        message: { protocolMessage: { type: 3 } },
      },
    });
    expect(d.prisma.conversation.findFirst).not.toHaveBeenCalled();
    expect(d.prisma.message.update).not.toHaveBeenCalled();
  });
  it('envia exclusão individual somente à sala autenticada do próprio usuário', async () => {
    const gateway = Object.create(ChatGateway.prototype) as any;
    const broadcast = { emit: jest.fn() };
    gateway.server = { to: jest.fn().mockReturnValue(broadcast) };
    gateway.roleService = { hasPermission: jest.fn().mockResolvedValue(false) };
    gateway.chatService = {
      removeMessage: jest.fn().mockResolvedValue({
        id: 'message',
        conversationId: 'room',
        deletedAt: null,
      }),
    };
    await gateway.handleDeleteMessage(
      { messageId: 'message', mode: 'me' },
      { data: { user: { id: 'user', tenantId: 'tenant' } } },
    );
    expect(gateway.server.to.mock.calls).toEqual([['tenant:tenant:user:user']]);
    expect(broadcast.emit).toHaveBeenCalledTimes(1);
  });

  it('reconhece a edição normalizada emitida pelo Baileys instalado', () => {
    const { WhatsAppSessionManager } = jest.requireActual(
      '../src/channels/providers/whatsapp/whatsapp-session.manager',
    );
    const manager = Object.create(WhatsAppSessionManager.prototype);
    const key = { id: 'original', remoteJid: '5511@s.whatsapp.net' };
    const message = { editedMessage: { message: { conversation: 'editada' } } };
    expect(manager.isMessageEditUpdate({ key, update: { message } })).toBe(
      true,
    );
    expect(manager.extractEditedMessage(message, key)).toEqual({
      key,
      message: { conversation: 'editada' },
    });
  });

  it('restaura a exclusão individual ao consultar novamente o histórico', async () => {
    const d = dependencies();
    d.prisma.message.findMany.mockResolvedValue([
      { id: 'hidden', deletes: [{ id: 'd' }] },
      { id: 'visible', deletes: [] },
    ]);
    const service = new ChatService(
      d.prisma as any,
      d.factory as any,
      d.events as any,
    );
    const result = await service.getMessagesByConversationId(
      'tenant',
      'room',
      'user',
    );
    expect(result.map((m) => m.deletedForMe)).toEqual([true, false]);
    expect(
      d.prisma.message.findMany.mock.calls[0][0].include.deletes.where,
    ).toEqual({ userId: 'user', tenantId: 'tenant' });
  });

  it('permite apagar para mim uma mensagem recebida sem apagá-la no canal', async () => {
    const d = dependencies();
    const service = new ChatService(
      d.prisma as any,
      d.factory as any,
      d.events as any,
    );
    await service.removeMessage('target', 'tenant', 'user', false, 'me');
    expect(d.prisma.messageDelete.upsert).toHaveBeenCalled();
    expect(d.prisma.message.update).not.toHaveBeenCalled();
    expect(d.factory.getProvider).not.toHaveBeenCalled();
    await expect(
      service.removeMessage('target', 'tenant', 'user', false, 'everyone'),
    ).rejects.toThrow('próprias');
  });

  it('usa o autor da reação, e não o autor da mensagem alvo', async () => {
    const d = dependencies();
    const service = new WhatsAppMessageService(
      d.prisma as any,
      d.events as any,
      {} as any,
    );
    await service.processReaction(
      'channel',
      { id: 'external', remoteJid: 'wrong@s.whatsapp.net', fromMe: true },
      '👍',
      { remoteJid: '55119999@s.whatsapp.net', fromMe: false },
    );
    expect(
      d.prisma.contactIdentity.findUnique.mock.calls[0][0].where
        .tenantId_channel_externalId.externalId,
    ).toBe('55119999');
    expect(d.prisma.messageReaction.upsert).toHaveBeenCalledTimes(1);
  });

  it('não duplica como contato o eco de uma reação enviada pelo atendente', async () => {
    const d = dependencies();
    const service = new WhatsAppMessageService(
      d.prisma as any,
      d.events as any,
      {} as any,
    );
    await service.processReaction('channel', { id: 'external' }, '👍', {
      remoteJid: '55119999@s.whatsapp.net',
      fromMe: true,
    });
    expect(d.prisma.messageReaction.upsert).not.toHaveBeenCalled();
  });

  it('remove a reação identificando o contato para o evento do frontend', async () => {
    const d = dependencies();
    d.prisma.messageReaction.findUnique.mockResolvedValue({
      id: 'r',
      contactId: 'contact',
      authorId: null,
    });
    const service = new WhatsAppMessageService(
      d.prisma as any,
      d.events as any,
      {} as any,
    );
    await service.processReaction('channel', { id: 'external' }, '', {
      remoteJid: '55119999@s.whatsapp.net',
    });
    expect(d.events.emitMessageReactionUpdated).toHaveBeenCalledWith(
      'room',
      'target',
      { id: 'r', contactId: 'contact', authorId: null, emoji: '' },
    );
  });

  it('não apaga o texto quando a edição WhatsApp não contém conteúdo reconhecido', async () => {
    const d = dependencies();
    const service = new WhatsAppMessageService(
      d.prisma as any,
      d.events as any,
      {} as any,
    );
    await service.processEdit(
      'channel',
      { id: 'external' },
      { key: { id: 'external' }, message: {} },
    );
    expect(d.prisma.message.update).not.toHaveBeenCalled();
    await service.processEdit(
      'channel',
      { id: 'external' },
      {
        key: { id: 'external' },
        message: { extendedTextMessage: { text: 'corrigido' } },
      },
    );
    expect(d.prisma.message.update.mock.calls[0][0].data.content).toBe(
      'corrigido',
    );
  });

  it('remove reações Telegram quando o estado recebido está vazio', async () => {
    const d = dependencies();
    d.prisma.messageReaction.findMany.mockResolvedValue([
      { id: 'r', contactId: 'contact', authorId: null, emoji: '👍' },
    ]);
    const service = new TelegramMessageService(
      d.prisma as any,
      {} as any,
      d.events as any,
      { getClient: () => undefined } as any,
    );
    await service.processReactionUpdate(
      'channel',
      new Api.UpdateMessageReactions({
        peer: new Api.PeerUser({ userId: BigInt(55) as any }),
        msgId: 7,
        reactions: new Api.MessageReactions({ results: [] }),
      }),
    );
    expect(d.prisma.messageReaction.deleteMany).toHaveBeenCalledWith({
      where: { id: 'r' },
    });
    expect(
      d.prisma.message.findFirst.mock.calls[0][0].where.conversation.contact
        .identities.some.externalId,
    ).toBe('55');
  });

  it('não remove participantes ausentes de uma lista Telegram parcial', async () => {
    const d = dependencies();
    d.prisma.messageReaction.findMany.mockResolvedValue([
      { id: 'r', contactId: 'contact', emoji: '👍' },
    ]);
    const service = new TelegramMessageService(
      d.prisma as any,
      {} as any,
      d.events as any,
      { getClient: () => undefined } as any,
    );
    await service.processReactionUpdate(
      'channel',
      new Api.UpdateMessageReactions({
        peer: new Api.PeerUser({ userId: BigInt(55) as any }),
        msgId: 7,
        reactions: new Api.MessageReactions({
          results: [
            new Api.ReactionCount({
              reaction: new Api.ReactionEmoji({ emoticon: '👍' }),
              count: 2,
            }),
          ],
        }),
      }),
    );
    expect(d.prisma.messageReaction.deleteMany).not.toHaveBeenCalled();
  });

  it('valida opções no servidor', () => {
    expect(validateQuickReplies([' Cartão ', 'Pix'])).toHaveLength(2);
    expect(() => validateQuickReplies(['Pix', ' Pix '])).toThrow();
    expect(() => validateQuickReplies(['1', '2', '3', '4'])).toThrow();
    expect(() => validateQuickReplies([{}])).toThrow();
  });

  it('interpreta botões nativos e respostas sem gerar mensagem em branco', () => {
    const parsed = parseWhatsAppInteractive({
      interactiveMessage: {
        body: { text: 'Como pagar?' },
        nativeFlowMessage: {
          buttons: [
            {
              name: 'quick_reply',
              buttonParamsJson: JSON.stringify({
                id: 'pix',
                display_text: 'Pix',
              }),
            },
          ],
        },
      },
    });
    expect(parsed.interactive?.buttons[0].label).toBe('Pix');
    const response = parseWhatsAppInteractive({
      interactiveResponseMessage: {
        nativeFlowResponseMessage: {
          paramsJson: JSON.stringify({ id: 'pix', display_text: 'Pix' }),
        },
      },
    });
    expect(response).toEqual({
      text: 'Pix',
      interactive: { buttons: [], selectedId: 'pix' },
    });
    expect(() =>
      parseWhatsAppInteractive({
        interactiveResponseMessage: {
          nativeFlowResponseMessage: { paramsJson: '{broken' },
        },
      }),
    ).not.toThrow();
  });

  it('rejeita clique que não pertence à mensagem armazenada antes de enviar ao canal', async () => {
    const d = dependencies();
    d.prisma.message.findFirst.mockResolvedValue({
      isFromMe: false,
      conversation: { channel: {} },
      interactive: { buttons: [{ id: 'valid' }] },
    });
    const service = new ChatService(
      d.prisma as any,
      d.factory as any,
      d.events as any,
    );
    await expect(
      service.respondToButton('tenant', 'user', 'room', 'message', 'forged'),
    ).rejects.toThrow('Opção não encontrada');
    expect(d.factory.getProvider).not.toHaveBeenCalled();
  });
});
