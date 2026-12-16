import { forwardRef, Module } from '@nestjs/common';
import { ChannelsService } from './channels.service';
import { ChannelsController } from './channels.controller';
import { InstagramProvider } from './providers/instagram.provider';
import { TelegramProvider } from './providers/telegram.provider';
import { WhatsAppProvider } from './providers/whatsapp/whatsapp.provider';
import { ChannelsFactory } from './channels.factory';
import { DatabaseModule } from 'src/database/database.module';
import { WhatsAppSessionManager } from './providers/whatsapp/whatsapp-session.manager';
import { WhatsAppMessageService } from './providers/whatsapp/whatsapp-message.service';
import { ChatModule } from 'src/chat/chat.module';
import { ChannelsBootstrapService } from './channels.bootstrap.service';
import { TelegramMessageService } from './providers/telegram-message.service';
import { TelegramSessionManager } from './providers/telegram-session.manager';

@Module({
  imports: [DatabaseModule, forwardRef(() => ChatModule)],
  controllers: [ChannelsController],
  providers: [
    ChannelsService,
    WhatsAppProvider,
    InstagramProvider,
    TelegramProvider,
    ChannelsFactory,
    WhatsAppSessionManager,
    WhatsAppMessageService,
    ChannelsBootstrapService,
    TelegramMessageService,
    TelegramSessionManager,
  ],
  exports: [ChannelsService, ChannelsFactory, WhatsAppSessionManager],
})
export class ChannelsModule {}
