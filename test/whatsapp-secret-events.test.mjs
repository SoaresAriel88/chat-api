import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { proto } from '@whiskeysockets/baileys';
import { WhatsAppSecretEvents } from '../dist/src/channels/providers/whatsapp/whatsapp-secret-events.js';
import { WhatsAppSessionManager } from '../dist/src/channels/providers/whatsapp/whatsapp-session.manager.js';

const peer = '5511999999999@s.whatsapp.net';
const me = '5511888888888@s.whatsapp.net';
const lid = '123456789@lid';
const secret = Buffer.alloc(32, 7);
const socket = {
  user: { id: me },
  signalRepository: {
    lidMapping: {
      getPNForLID: async (jid) => (jid === lid ? peer : null),
      getLIDForPN: async (jid) => (jid === peer ? lid : null),
    },
  },
};

function encrypted(reaction, text, author = peer, modifier = peer) {
  const target = { id: 'original', remoteJid: me, fromMe: author === modifier };
  const plaintext = reaction
    ? proto.Message.ReactionMessage.encode({ key: target, text }).finish()
    : proto.Message.encode({
        protocolMessage: {
          type: 14,
          key: target,
          editedMessage: { conversation: text },
        },
      }).finish();
  const extracted = createHmac('sha256', Buffer.alloc(32))
    .update(secret)
    .digest();
  const info = `original${author}${modifier}${reaction ? 'Enc Reaction' : 'Message Edit'}`;
  const key = createHmac('sha256', extracted)
    .update(info)
    .update(Buffer.from([1]))
    .digest();
  const iv = Buffer.alloc(12, 3);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const payload = Buffer.concat([
    cipher.update(plaintext),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return {
    key: { id: 'event', remoteJid: lid, remoteJidAlt: peer, fromMe: false },
    message: {
      [reaction ? 'encReactionMessage' : 'secretEncryptedMessage']: {
        targetMessageKey: target,
        encPayload: payload,
        encIv: iv,
        ...(!reaction && { secretEncType: 2 }),
      },
    },
  };
}

async function fixture(t, fromMe = false) {
  const directory = await mkdtemp(join(tmpdir(), 'wa-secret-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new WhatsAppSecretEvents(directory);
  await store.remember({
    key: { id: 'original', remoteJid: peer, fromMe },
    message: {
      conversation: 'before',
      messageContextInfo: { messageSecret: secret },
    },
  });
  return new WhatsAppSecretEvents(directory);
}

test('received encrypted edit survives restart and PN/LID addressing', async (t) => {
  const store = await fixture(t);
  const decoded = await store.decode(encrypted(false, 'after'), socket);
  assert.equal(
    decoded.message.protocolMessage.editedMessage.conversation,
    'after',
  );
  assert.equal(decoded.message.protocolMessage.key.id, 'original');
  assert.equal(decoded.message.protocolMessage.key.remoteJid, lid);
});

test('received reaction and removal on an outgoing message', async (t) => {
  const store = await fixture(t, true);
  for (const text of ['👍', '']) {
    const decoded = await store.decode(encrypted(true, text, me), socket);
    assert.equal(decoded.message.reactionMessage.text, text);
    assert.equal(decoded.key.fromMe, false);
    assert.equal(decoded.message.reactionMessage.key.id, 'original');
  }
});

test('tampered ciphertext never becomes an edit', async (t) => {
  const store = await fixture(t);
  const event = encrypted(false, 'after');
  event.message.secretEncryptedMessage.encPayload[0] ^= 1;
  await assert.rejects(store.decode(event, socket), /authenticate/);
});

test('another conversation cannot retrieve the original secret', async (t) => {
  const store = await fixture(t);
  assert.equal(
    await store.find(
      { id: 'original', remoteJid: '999@s.whatsapp.net' },
      socket,
    ),
    undefined,
  );
});

test('missing originals produce a diagnostic instead of a blank message', async (t) => {
  const store = await fixture(t);
  const event = encrypted(true, '👍');
  event.message.encReactionMessage.targetMessageKey.id = 'missing';
  await assert.rejects(store.decode(event, socket), /secret unavailable/);
});

test('socket ingress delivers a decrypted edit to the original message handler', async (t) => {
  const store = await fixture(t);
  const manager = new WhatsAppSessionManager();
  manager.sessions.set('channel', socket);
  manager.secretStores.set('channel', store);
  let edited;
  manager.handlers.set('channel', {
    onMessage: async () => assert.fail('an edit must not insert a new message'),
    onMessageEdit: async (channel, key, message) => {
      edited = { channel, key, message };
    },
  });
  await manager.handleIncomingMessage(
    'channel',
    socket,
    encrypted(false, 'updated'),
    'notify',
  );
  assert.equal(edited.key.id, 'original');
  assert.equal(edited.message.message.conversation, 'updated');
});

test('socket ingress delivers decrypted reactions without inserting messages', async (t) => {
  const store = await fixture(t, true);
  const manager = new WhatsAppSessionManager();
  manager.sessions.set('channel', socket);
  manager.secretStores.set('channel', store);
  const received = [];
  manager.handlers.set('channel', {
    onMessage: async () =>
      assert.fail('a reaction must not insert a new message'),
    onMessageReaction: async (channel, key, reaction) =>
      received.push({ key, reaction }),
  });
  await manager.handleIncomingMessage(
    'channel',
    socket,
    encrypted(true, '👍', me),
    'notify',
  );
  assert.equal(received.length, 1);
  assert.equal(received[0].key.id, 'original');
  assert.equal(received[0].reaction.text, '👍');
  assert.equal(received[0].reaction.key.fromMe, false);
});
