import { createDecipheriv, createHash, hkdfSync } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  jidNormalizedUser,
  normalizeMessageContent,
  proto,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';

export function decryptSecretPayload(
  secret: Uint8Array,
  payload: Uint8Array,
  iv: Uint8Array,
  info: string,
): Buffer {
  if (secret.length !== 32 || iv.length !== 12 || payload.length < 16) {
    throw new Error('Invalid encrypted WhatsApp payload');
  }
  const key = Buffer.from(
    hkdfSync('sha256', secret, Buffer.alloc(0), Buffer.from(info), 32),
  );
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(payload.subarray(payload.length - 16));
  return Buffer.concat([
    decipher.update(payload.subarray(0, -16)),
    decipher.final(),
  ]);
}

export class WhatsAppSecretEvents {
  constructor(private readonly directory: string) {}

  private path(id: string): string {
    return join(
      this.directory,
      `${createHash('sha256').update(id).digest('hex')}.bin`,
    );
  }

  async remember(message: WAMessage): Promise<void> {
    const secret =
      message.message?.messageContextInfo?.messageSecret ??
      normalizeMessageContent(message.message)?.messageContextInfo
        ?.messageSecret;
    if (!message.key.id || !secret?.length) return;
    await mkdir(this.directory, { recursive: true });
    await writeFile(
      this.path(message.key.id),
      proto.WebMessageInfo.encode(message).finish(),
      { mode: 0o600 },
    );
  }

  private async aliases(
    socket: WASocket,
    values: Array<string | null | undefined>,
  ): Promise<string[]> {
    const result = new Set(
      values.filter((v): v is string => Boolean(v)).map(jidNormalizedUser),
    );
    for (const jid of [...result]) {
      const mapping = socket.signalRepository.lidMapping;
      const alias = jid.endsWith('@lid')
        ? await mapping.getPNForLID(jid)
        : jid.endsWith('@s.whatsapp.net')
          ? await mapping.getLIDForPN(jid)
          : null;
      if (alias) result.add(jidNormalizedUser(alias));
    }
    return [...result];
  }

  async find(
    key: WAMessage['key'],
    socket: WASocket,
  ): Promise<WAMessage | undefined> {
    if (!key.id || !key.remoteJid) return;
    let bytes: Buffer;
    try {
      bytes = await readFile(this.path(key.id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const original = proto.WebMessageInfo.decode(bytes);
    const chats = await this.aliases(socket, [key.remoteJid, key.remoteJidAlt]);
    if (
      !original.key?.remoteJid ||
      !chats.includes(jidNormalizedUser(original.key.remoteJid))
    )
      return;
    return { ...original, key: original.key };
  }

  async decode(
    message: WAMessage,
    socket: WASocket,
  ): Promise<WAMessage | undefined> {
    const content = normalizeMessageContent(message.message);
    const edit = content?.secretEncryptedMessage;
    const reaction = content?.encReactionMessage;
    if (
      !reaction &&
      edit?.secretEncType !==
        proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT
    )
      return;
    const envelope = reaction ?? edit!;
    const target = envelope.targetMessageKey;
    if (!target?.id || !envelope.encPayload || !envelope.encIv)
      throw new Error('Incomplete encrypted event');
    const key = {
      ...target,
      remoteJid: message.key.remoteJid,
      remoteJidAlt: message.key.remoteJidAlt,
    };
    const original = await this.find(key, socket);
    const secret =
      original?.message?.messageContextInfo?.messageSecret ??
      normalizeMessageContent(original?.message)?.messageContextInfo
        ?.messageSecret;
    if (!secret?.length)
      throw new Error(
        'Original message secret unavailable; resend a new message to test',
      );
    const sender = (k: WAMessage['key']) =>
      k.fromMe
        ? [socket.user?.id, socket.user?.lid]
        : k.remoteJid?.endsWith('@g.us')
          ? [k.participant, k.participantAlt]
          : [k.remoteJid, k.remoteJidAlt];
    const modifiers = await this.aliases(socket, sender(message.key));
    const authors = await this.aliases(socket, [
      ...sender(original!.key),
      ...(target.fromMe
        ? modifiers
        : target.participant
          ? [target.participant]
          : [target.remoteJid]),
    ]);
    for (const author of authors) {
      for (const modifier of modifiers) {
        let plaintext: Buffer;
        try {
          plaintext = decryptSecretPayload(
            secret,
            envelope.encPayload,
            envelope.encIv,
            `${target.id}${author}${modifier}${reaction ? 'Enc Reaction' : 'Message Edit'}`,
          );
        } catch {
          continue;
        }
        if (reaction) {
          const decoded = proto.Message.ReactionMessage.decode(plaintext);
          if (decoded.key?.id && decoded.key.id !== target.id)
            throw new Error('Reaction target mismatch');
          return {
            ...message,
            message: { reactionMessage: { ...decoded, key } },
          };
        }
        const decoded = proto.Message.decode(plaintext).protocolMessage;
        if (
          decoded?.type !== proto.Message.ProtocolMessage.Type.MESSAGE_EDIT ||
          !decoded.editedMessage ||
          (decoded.key?.id && decoded.key.id !== target.id)
        ) {
          throw new Error('Invalid decrypted edit');
        }
        return {
          ...message,
          message: { protocolMessage: { ...decoded, key } },
        };
      }
    }
    throw new Error('Could not authenticate encrypted WhatsApp event');
  }
}
