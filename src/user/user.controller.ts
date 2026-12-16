import {
  Body,
  Controller,
  Get,
  Post,
  UseGuards,
  Request,
  Param,
  Req,
  BadRequestException,
} from '@nestjs/common';
import { User as UserModel } from '@prisma/client';
import { UserService } from './user.service';
import { JwtAuthGuard } from 'src/auth/jwt-auth.guard';
import { SaveDeviceTokenDto } from './dto/save-device-token.dto';
import { AuthenticatedUser } from 'src/common/types/authenticated-user';
import { RoleService } from '../role/role.service';
import { BlacklistService } from '../blacklist/blacklist.service';
import { RedisService } from 'src/redis/redis.service';
interface AuthenticatedRequest extends Request {
  user: AuthenticatedUser;
}

@Controller('users')
export class UserController {
  constructor(
    private userService: UserService,
    private roleService: RoleService,
    private blacklistService: BlacklistService,
    private redisService: RedisService,
  ) {}

  private async checkUserManagementPermission(request: {
    user: { id: string; tenantId: string };
  }): Promise<void> {
    const { user } = request;
    const hasPermission = await this.roleService.hasPermission(
      user.id,
      user.tenantId,
      'MANAGE_USER_BLACKLIST',
    );

    if (!hasPermission) {
      throw new BadRequestException(
        'Permissão insuficiente para gerenciar usuários',
      );
    }
  }

  @Post('verify-otp')
  async verificationOtpCode(
    @Body() userData: { email: string; otpCode: string; tenantSlug: string },
  ): Promise<UserModel> {
    return this.userService.verifyOtp(
      userData.email,
      userData.otpCode,
      userData.tenantSlug,
    );
  }
  @Post('resend-otp')
  async resendOtp(
    @Body() body: { email: string; tenantSlug: string },
  ): Promise<void> {
    return this.userService.resendOtp(body.email, body.tenantSlug);
  }

  @Post('register')
  async signupUser(
    @Body()
    userData: {
      email: string;
      name: string;
      password: string;
      tenantSlug: string;
    },
  ): Promise<UserModel> {
    return this.userService.createUser(userData);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/promote-admin')
  async promoteToAdmin(
    @Req() request: { user: { id: string; tenantId: string } },
    @Param('id') userId: string,
  ): Promise<UserModel> {
    if (!request.user.tenantId) {
      throw new BadRequestException('Tenant não encontrado no token');
    }

    await this.checkUserManagementPermission(request);

    const adminRole =
      await this.roleService.ensureAdminRoleHasBlacklistPermission(
        request.user.tenantId,
      );

    return this.userService.addRoleToUser(
      adminRole.id,
      userId,
      request.user.tenantId,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('me')
  async getMe(
    @Request() req: { user: { id: string; email: string; tenantId: string } },
  ) {
    return this.userService.getMe(req.user.id, req.user.tenantId);
  }

  @UseGuards(JwtAuthGuard)
  @Get()
  async getUsersByTenant(
    @Req() request: { user: { id: string; tenantId: string } },
  ): Promise<
    Array<{
      id: string;
      name: string;
      email: string;
      deviceCount: number;
      createdAt: Date;
      status: 'online' | 'offline';
      isBlacklisted: boolean;
    }>
  > {
    await this.checkUserManagementPermission(request);

    const tenantId = request.user.tenantId;
    const users = await this.userService.getUsersByTenant(tenantId);

    const blacklistedUsers =
      await this.blacklistService.getBlacklistedUsers(tenantId);
    const blacklistedUserIds = new Set(blacklistedUsers.map((b) => b.userId));

    const onlineUserIds = await this.redisService.getOnlineUserIds(tenantId);
    const onlineSet = new Set(onlineUserIds);

    return users.map((user) => ({
      ...user,
      status: onlineSet.has(user.id) ? 'online' : 'offline',
      isBlacklisted: blacklistedUserIds.has(user.id),
    }));
  }

  @Post('device-token')
  @UseGuards(JwtAuthGuard)
  saveDeviceToken(
    @Req() req: AuthenticatedRequest,
    @Body() dto: SaveDeviceTokenDto,
  ) {
    return this.userService.saveDeviceToken(req.user.id, dto);
  }
}
