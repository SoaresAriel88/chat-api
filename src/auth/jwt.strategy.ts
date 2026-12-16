import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { BlacklistService } from 'src/blacklist/blacklist.service';
import { PrismaService } from 'src/database/prisma.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly blacklistService: BlacklistService,
    private readonly prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKey: process.env.JWT_SECRET!,
    });
  }

  async validate(payload: {
    sub: string;
    email: string;
    tenantId: string;
    tokenVersion?: number;
  }) {
    const { sub: userId, email, tenantId, tokenVersion } = payload;

    const isBlacklisted = await this.blacklistService.isBlacklisted({
      userId,
      tenantId,
    });

    if (isBlacklisted) {
      throw new UnauthorizedException(
        'Acesso negado: usuário está na blacklist',
      );
    }

    const user = await this.prisma.user.findFirst({
      where: { id: userId, tenantId },
      select: { tokenVersion: true },
    });

    if (!user) {
      throw new UnauthorizedException('Usuário não encontrado');
    }

    if ((tokenVersion ?? 0) !== user.tokenVersion) {
      throw new UnauthorizedException('Sessão revogada');
    }

    return {
      id: userId,
      email,
      tenantId,
    };
  }
}
