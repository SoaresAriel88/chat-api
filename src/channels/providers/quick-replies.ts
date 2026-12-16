import { proto, normalizeMessageContent } from '@whiskeysockets/baileys';

export type QuickReply = {
  id: string;
  label: string;
  kind: 'reply' | 'callback' | 'native' | 'template';
  data?: string;
  index?: number;
};
export type InteractiveMessage = { buttons: QuickReply[]; selectedId?: string };

export function validateQuickReplies(value: unknown): QuickReply[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length < 1 || value.length > 3)
    throw new Error('Informe de 1 a 3 opções');
  const labels = value.map((item) =>
    typeof item === 'string' ? item.trim() : '',
  );
  if (
    labels.some((label) => !label || label.length > 20) ||
    new Set(labels).size !== labels.length
  ) {
    throw new Error(
      'As opções devem ser distintas e ter entre 1 e 20 caracteres',
    );
  }
  return labels.map((label, index) => ({
    id: `option_${index + 1}`,
    label,
    kind: 'native',
  }));
}

function readParams(value?: string | null): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(value ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
  } catch {
    return {};
  }
}

export function parseWhatsAppInteractive(
  raw: proto.IMessage | null | undefined,
): { interactive?: InteractiveMessage; text?: string } {
  const message = normalizeMessageContent(raw);
  if (!message) return {};
  const native = message.interactiveMessage;
  const legacy = message.buttonsMessage;
  const template =
    message.templateMessage?.hydratedTemplate ??
    message.templateMessage?.hydratedFourRowTemplate;
  const buttons: QuickReply[] = [];
  for (const button of native?.nativeFlowMessage?.buttons ?? []) {
    if (button.name !== 'quick_reply') continue;
    const params = readParams(button.buttonParamsJson);
    if (params.id && params.display_text)
      buttons.push({
        id: params.id,
        label: params.display_text,
        kind: 'native',
      });
  }
  for (const button of legacy?.buttons ?? []) {
    if (button.buttonId && button.buttonText?.displayText)
      buttons.push({
        id: button.buttonId,
        label: button.buttonText.displayText,
        kind: 'reply',
      });
  }
  for (const [index, button] of (template?.hydratedButtons ?? []).entries()) {
    const reply = button.quickReplyButton;
    if (reply?.id && reply.displayText)
      buttons.push({
        id: reply.id,
        label: reply.displayText,
        kind: 'template',
        index,
      });
  }
  const response = message.interactiveResponseMessage;
  const params = readParams(response?.nativeFlowResponseMessage?.paramsJson);
  const selectedId =
    params.id ??
    message.buttonsResponseMessage?.selectedButtonId ??
    message.templateButtonReplyMessage?.selectedId ??
    undefined;
  const text =
    response?.body?.text ??
    params.display_text ??
    message.buttonsResponseMessage?.selectedDisplayText ??
    message.templateButtonReplyMessage?.selectedDisplayText ??
    native?.body?.text ??
    legacy?.contentText ??
    template?.hydratedContentText ??
    undefined;
  return {
    text: text ?? selectedId,
    interactive:
      buttons.length || selectedId
        ? { buttons, ...(selectedId ? { selectedId } : {}) }
        : undefined,
  };
}
