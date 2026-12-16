import type { WAMessage } from '@whiskeysockets/baileys';

export function readWhatsAppEdit(
  content: WAMessage['message'],
  key: WAMessage['key'],
): { isEdit: boolean; edited?: WAMessage } {
  let current = content;
  let isEdit = false;
  for (let depth = 0; current && depth < 12; depth++) {
    const protocol = current.protocolMessage;
    if (
      protocol &&
      (protocol.type === 14 || String(protocol.type) === 'MESSAGE_EDIT')
    ) {
      return {
        isEdit: true,
        edited:
          protocol.key?.id && protocol.editedMessage
            ? {
                key: { ...key, ...protocol.key },
                message: protocol.editedMessage,
              }
            : undefined,
      };
    }
    if (current.editedMessage) {
      isEdit = true;
      current = current.editedMessage.message;
      continue;
    }
    const wrapper =
      current.ephemeralMessage ??
      current.viewOnceMessage ??
      current.viewOnceMessageV2 ??
      current.viewOnceMessageV2Extension ??
      current.documentWithCaptionMessage ??
      current.deviceSentMessage ??
      current.associatedChildMessage ??
      current.groupStatusMessage ??
      current.groupStatusMessageV2;
    if (!wrapper) break;
    current = wrapper.message;
  }
  return {
    isEdit,
    edited: isEdit && current && key.id ? { key, message: current } : undefined,
  };
}
