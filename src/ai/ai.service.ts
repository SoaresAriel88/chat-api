// import { Injectable, OnModuleInit } from '@nestjs/common';
// import OpenAI from 'openai';

// import { ChatEventsService } from '../chat/chat-events.service';
// import { ChatService } from '../chat/chat.service';
// import { RedisService } from '../redis/redis.service';
// import { PrismaService } from '../database/prisma.service';

// @Injectable()
// export class AiService implements OnModuleInit {
//   private readonly BOT_TTL = 3600;

//   private nvidia: OpenAI;

//   constructor(
//     private readonly chatEventsService: ChatEventsService,
//     private readonly chatService: ChatService,
//     private readonly redisService: RedisService,
//     private readonly prisma: PrismaService,
//   ) {
//     this.nvidia = new OpenAI({
//       apiKey: process.env.NVIDIA_API_KEY,
//       baseURL: 'https://integrate.api.nvidia.com/v1',
//     });
//   }

//   onModuleInit(): void {
//     this.chatEventsService.registerNewMessage(
//       this.handleIncomingMessage.bind(this),
//     );
//   }

//   private async handleIncomingMessage(
//     roomId: string,
//     message: any,
//   ): Promise<void> {
//     if (message.authorId) {
//       return;
//     }

//     const allowedTenantId = process.env.BOT_TENANT_ID;
//     const allowedChannelIds = process.env.BOT_CHANNEL_ID?.split(',')
//       .map((id) => id.trim())
//       .filter(Boolean);

//     if (allowedTenantId && message.tenantId !== allowedTenantId) {
//       return;
//     }

//     if (
//       allowedChannelIds &&
//       allowedChannelIds.length > 0 &&
//       !allowedChannelIds.includes(message.channelId)
//     ) {
//       return;
//     }

//     const conversationId = message.conversationId;
//     const tenantId = message.tenantId;
//     const content = message.content?.trim();

//     if (!content) {
//       return;
//     }

//     const redisKey = `bot_active:conversation:${conversationId}`;

//     if (content.startsWith('/bot')) {
//       const isBotActive = await this.redisService.exists(redisKey);
//       if (!isBotActive) {
//         await this.activateBot(redisKey, conversationId, tenantId);
//         if (content === '/bot') {
//           return;
//         }
//       }
//     }

//     const isBotActive = await this.redisService.exists(redisKey);

//     if (!isBotActive) {
//       return;
//     }

//     await this.redisService.setWithExpiration(redisKey, 'true', this.BOT_TTL);

//     await this.processAiResponse(conversationId, tenantId);
//   }

//   private async getValidBotUserId(tenantId: string): Promise<string> {
//     const envUserId = process.env.BOT_USER_ID;

//     if (envUserId) {
//       const user = await this.prisma.user.findFirst({
//         where: { id: envUserId, tenantId },
//       });
//       if (user) {
//         return user.id;
//       }
//     }

//     const fallbackUser = await this.prisma.user.findFirst({
//       where: { tenantId },
//     });

//     if (!fallbackUser) {
//       throw new Error(
//         `Nenhum usuário encontrado na empresa ${tenantId} para atuar como bot.`,
//       );
//     }

//     return fallbackUser.id;
//   }

//   private async activateBot(
//     redisKey: string,
//     conversationId: string,
//     tenantId: string,
//   ): Promise<void> {
//     const botUserId = await this.getValidBotUserId(tenantId);

//     await this.redisService.setWithExpiration(redisKey, 'true', this.BOT_TTL);

//     await new Promise((resolve) => setTimeout(resolve, 3000));

//     await this.chatService.sendExternalMessage({
//       conversationId,
//       tenantId,
//       authorId: botUserId,
//       message: '/bot Olá! Sou a IA de aquecimento. Como posso ajudar?',
//     });
//   }

//   private async processAiResponse(
//     conversationId: string,
//     tenantId: string,
//   ): Promise<void> {
//     const botUserId = await this.getValidBotUserId(tenantId);

//     const botUser = await this.prisma.user.findUnique({
//       where: { id: botUserId },
//     });
//     const botName = botUser?.name || 'Assistente';

//     const systemPrompt = process.env.BOT_SYSTEM_PROMPT;

//     const history = await this.chatService.getMessagesByConversationId(
//       tenantId,
//       conversationId,
//     );

//     // Pega apenas as últimas 3 mensagens para contexto mínimo
//     const recentHistory = history.slice(-3);

//     const contactName =
//       recentHistory.find((msg) => msg.contact?.name)?.contact?.name ??
//       'Usuário';

//     const systemWithName = [
//       systemPrompt,
//       `Seu nome é ${botName}. O nome da pessoa com quem você está conversando é: ${contactName}.`,
//       '\n⚠️ INSTRUÇÕES CRÍTICAS:',
//       '- RESPONDA COM NO MÁXIMO 1-2 LINHAS',
//       '- Respostas MUITO curtas e diretas',
//       '- NÃO escreva pensamentos, explicações ou reasoning',
//       '- Use linguagem natural, como pessoa comum no WhatsApp',
//       '- Responda APENAS a pergunta/mensagem, nada mais',
//       '- Pense menos, responda mais rápido',
//     ]
//       .filter(Boolean)
//       .join('\n');

//     const formattedMessages = recentHistory
//       .filter((msg) => msg.content && msg.content.trim() !== '')
//       .map((msg) => {
//         let contentStr = msg.content as string;
//         if (contentStr.startsWith('/bot ')) {
//           contentStr = contentStr.replace('/bot ', '');
//         } else if (contentStr === '/bot') {
//           contentStr = 'Olá';
//         }

//         return {
//           role: msg.authorId ? 'assistant' : 'user',
//           content: contentStr,
//         };
//       });

//     const nvidia = this.nvidia;

//     const messages = formattedMessages.map((msg) => ({
//       role: msg.role as 'user' | 'assistant' | 'system',
//       content: msg.content,
//     }));

//     let text = '';
//     let retries = 3;

//     while (retries > 0) {
//       try {
//         const response = await nvidia.chat.completions.create({
//           model: 'nvidia/nemotron-3-ultra-550b-a55b',
//           messages: [{ role: 'system', content: systemWithName }, ...messages],
//           temperature: 0.5,
//           top_p: 0.8,
//           max_tokens: 128,
//         });

//         text = response.choices[0]?.message?.content || '';
//         break;
//       } catch (error) {
//         console.error('ERRO DETALHADO DA NVIDIA:', error);
//         retries--;
//         if (retries === 0) {
//           text =
//             'Desculpe, estou processando muitas mensagens agora. Tente em instantes.';
//         } else {
//           await new Promise((resolve) => setTimeout(resolve, 2000));
//         }
//       }
//     }

//     await new Promise((resolve) => setTimeout(resolve, 5000));

//     // Limpeza SUPER AGRESSIVA: remove thinking, reasoning e contexto desnecessário
//     let cleanText = text
//       .replace(/<think>[\s\S]*?<\/think>/gi, '') // Remove thinking tags
//       .trim();

//     // Lista expandida de padrões que indicam thinking/reasoning
//     const thinkingKeywords = [
//       'history',
//       'history,',
//       'okay',
//       'well',
//       'so',
//       'looking at',
//       'based on',
//       'analyzing',
//       'let me',
//       'the user',
//       'i need',
//       'here',
//       'first',
//       'since',
//       'previous',
//       'previous messages',
//       'conversation between',
//       'previous messages show',
//       'this is a continuation',
//     ];

//     // Remove linhas que começam com keywords de thinking
//     let lines = cleanText
//       .split('\n')
//       .map((line) => line.trim())
//       .filter(Boolean);

//     lines = lines.filter((line) => {
//       const lowerLine = line.toLowerCase();
//       return !thinkingKeywords.some((keyword) => lowerLine.startsWith(keyword));
//     });

//     // Se ainda tiver linhas, pega a primeira que não é vazia e tem conteúdo real
//     if (lines.length > 0) {
//       cleanText = lines[0];
//     } else {
//       // Se remover tudo, tenta pegar algo do original
//       const originalLines = text
//         .split('\n')
//         .map((line) => line.trim())
//         .filter(Boolean);
//       for (const line of originalLines) {
//         const lowerLine = line.toLowerCase();
//         if (
//           !thinkingKeywords.some((keyword) => lowerLine.startsWith(keyword)) &&
//           line.length > 3
//         ) {
//           cleanText = line;
//           break;
//         }
//       }
//     }

//     cleanText = cleanText.trim();

//     // Limita tamanho
//     if (cleanText.length > 200) {
//       cleanText = cleanText.substring(0, 150).trim() + '...';
//     }

//     const finalReply = cleanText || 'Estou processando...';

//     await this.chatService.sendExternalMessage({
//       conversationId,
//       tenantId,
//       authorId: botUserId,
//       message: `/bot ${finalReply}`,
//     });
//   }
// }
