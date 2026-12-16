export type SendMessagePayload = {
  room: string;
  authorId: string;
  content: string;
  buttons?: string[];
  replyToMessageId?: string;
};
