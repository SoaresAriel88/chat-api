import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Delete,
  UseGuards,
  Req,
  BadRequestException,
} from '@nestjs/common';
import { BlacklistToken } from '@prisma/client';
import { BlacklistService } from './blacklist.service';
import { JwtAuthGuard } from 'src/auth/jwt-auth.guard';
import { JwtUser } from 'src/auth/types/jwt-user.type';
import { RoleService } from 'src/role/role.service';
import { ChatEventsService } from 'src/chat/chat-events.service';

@UseGuards(JwtAuthGuard)
@Controller('blacklist')
export class BlacklistController {
  constructor(
    private readonly blacklistService: BlacklistService,
    private readonly roleService: RoleService,
    private readonly chatEvents: ChatEventsService,
  ) {}

  private async checkPermission(request: { user: JwtUser }): Promise<void> {
    const { user } = request;
    const hasPermission = await this.roleService.hasPermission(
      user.id,
      user.tenantId,
      'MANAGE_USER_BLACKLIST',
    );

    if (!hasPermission) {
      throw new BadRequestException(
        'Permissão insuficiente para gerenciar blacklist',
      );
    }
  }

  @Post()
  async addToBlacklist(
    @Req() request: { user: JwtUser },
    @Body() body: { userId: string },
  ): Promise<BlacklistToken> {
    if (!request.user.tenantId) {
      throw new BadRequestException('Tenant não encontrado no token');
    }

    await this.checkPermission(request);

    const { userId } = body;

    if (!userId) {
      throw new BadRequestException('ID do usuário é obrigatório');
    }

    return this.blacklistService.addToBlacklist({
      userId,
      tenantId: request.user.tenantId,
    });
  }

  @Post('ban')
  async banUser(
    @Req() request: { user: JwtUser },
    @Body() body: { userId: string },
  ): Promise<BlacklistToken> {
    if (!request.user.tenantId) {
      throw new BadRequestException('Tenant não encontrado no token');
    }

    await this.checkPermission(request);

    const { userId } = body;

    if (!userId) {
      throw new BadRequestException('ID do usuário é obrigatório');
    }

    const result = await this.blacklistService.banUser({
      userId,
      tenantId: request.user.tenantId,
    });

    this.chatEvents.emitForceDisconnect(request.user.tenantId, userId);

    return result;
  }

  @Delete(':userId')
  async removeFromBlacklist(
    @Req() request: { user: JwtUser },
    @Param('userId') userId: string,
  ): Promise<BlacklistToken | null> {
    if (!request.user.tenantId) {
      throw new BadRequestException('Tenant não encontrado no token');
    }

    await this.checkPermission(request);

    return this.blacklistService.removeFromBlacklist({
      userId,
      tenantId: request.user.tenantId,
    });
  }

  @Get()
  async getBlacklistedUsers(@Req() request: { user: JwtUser }): Promise<
    (BlacklistToken & {
      user: {
        id: string;
        name: string;
        email: string;
      };
    })[]
  > {
    if (!request.user.tenantId) {
      throw new BadRequestException('Tenant não encontrado no token');
    }

    await this.checkPermission(request);

    return this.blacklistService.getBlacklistedUsers(request.user.tenantId);
  }

  @Get(':userId/check')
  async isBlacklisted(
    @Req() request: { user: JwtUser },
    @Param('userId') userId: string,
  ): Promise<{ isBlacklisted: boolean }> {
    if (!request.user.tenantId) {
      throw new BadRequestException('Tenant não encontrado no token');
    }

    await this.checkPermission(request);

    const isBlacklisted = await this.blacklistService.isBlacklisted({
      userId,
      tenantId: request.user.tenantId,
    });

    return { isBlacklisted };
  }
}
