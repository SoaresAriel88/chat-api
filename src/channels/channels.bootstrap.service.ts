import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ChannelStatus, ChannelType } from '@prisma/client';

import { PrismaService } from 'src/database/prisma.service';
import { ChannelsFactory } from './channels.factory';

@Injectable()
export class ChannelsBootstrapService implements OnModuleInit {
  private readonly logger = new Logger(ChannelsBootstrapService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly channelsFactory: ChannelsFactory,
  ) {}

  async onModuleInit(): Promise<void> {
    this.logger.log('Verificando canais externos para restauração...');

    const channels = await this.prisma.channel.findMany({
      where: {
        OR: [
          {
            type: ChannelType.WHATSAPP,
            status: ChannelStatus.CONNECTED,
          },
          {
            type: ChannelType.TELEGRAM,
            status: {
              in: [ChannelStatus.CONNECTED, ChannelStatus.CONNECTING],
            },
          },
        ],
      },
    });

    if (channels.length === 0) {
      this.logger.log('Nenhum canal externo conectado para restaurar.');

      return;
    }

    this.logger.log(
      `${channels.length} canal(is) externo(s) conectado(s) encontrado(s).`,
    );

    for (const channel of channels) {
      try {
        this.logger.log(
          `Restaurando canal ${channel.type}: ${channel.id} (${channel.name})`,
        );

        const provider = this.channelsFactory.getProvider(channel.type);

        await provider.connect(channel);

        this.logger.log(
          `Restauração iniciada para o canal ${channel.type}: ${channel.id}`,
        );
      } catch (error) {
        this.logger.error(
          `Erro ao restaurar canal ${channel.type} ${channel.id}`,
          error,
        );
      }
    }
  }
}
