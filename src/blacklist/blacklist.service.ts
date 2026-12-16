import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/database/prisma.service';
import { BlacklistToken } from '@prisma/client';

@Injectable()
export class BlacklistService {
  constructor(private readonly prisma: PrismaService) {}

  async addToBlacklist(data: {
    userId: string;
    tenantId: string;
  }): Promise<BlacklistToken> {
    const { userId, tenantId } = data;

    const user = await this.prisma.user.findFirst({
      where: {
        id: userId,
        tenantId,
      },
    });

    if (!user) {
      throw new NotFoundException('Usuário não encontrado neste tenant');
    }

    const existing = await this.prisma.blacklistToken.findFirst({
      where: {
        userId,
        tenantId,
      },
    });

    if (existing) {
      return existing;
    }

    return this.prisma.blacklistToken.create({
      data: {
        userId,
        tenantId,
      },
    });
  }

  async removeFromBlacklist(data: {
    userId: string;
    tenantId: string;
  }): Promise<BlacklistToken | null> {
    const { userId, tenantId } = data;

    const blacklistToken = await this.prisma.blacklistToken.findFirst({
      where: {
        userId,
        tenantId,
      },
    });

    if (!blacklistToken) {
      return null;
    }

    return this.prisma.blacklistToken.delete({
      where: {
        id: blacklistToken.id,
      },
    });
  }

  async banUser(data: {
    userId: string;
    tenantId: string;
  }): Promise<BlacklistToken> {
    const { userId, tenantId } = data;

    const user = await this.prisma.user.findFirst({
      where: { id: userId, tenantId },
    });

    if (!user) {
      throw new NotFoundException('Usuário não encontrado neste tenant');
    }

    await this.prisma.user.update({
      where: { id: userId },
      data: { tokenVersion: { increment: 1 } },
    });

    return this.addToBlacklist({ userId, tenantId });
  }

  async isBlacklisted(data: {
    userId: string;
    tenantId: string;
  }): Promise<boolean> {
    const { userId, tenantId } = data;

    const blacklistToken = await this.prisma.blacklistToken.findFirst({
      where: {
        userId,
        tenantId,
      },
    });

    return !!blacklistToken;
  }

  async getBlacklistedUsers(tenantId: string): Promise<
    (BlacklistToken & {
      user: {
        id: string;
        name: string;
        email: string;
      };
    })[]
  > {
    return this.prisma.blacklistToken.findMany({
      where: {
        tenantId,
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }
}
