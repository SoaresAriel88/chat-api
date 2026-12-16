import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/database/prisma.service';
import { Prisma, Role } from '@prisma/client';
import { PermissionService } from 'src/permission/permission.service';

@Injectable()
export class RoleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissionService: PermissionService,
  ) {}

  async createRole(data: { name: string; tenantId: string }): Promise<Role> {
    const { name, tenantId } = data;

    return this.prisma.role.create({
      data: {
        name,
        tenant: {
          connect: {
            id: tenantId,
          },
        },
      },
    });
  }

  async ensureAdminRole(tenantId: string): Promise<Role> {
    const existingAdminRole = await this.prisma.role.findFirst({
      where: {
        name: 'admin',
        tenantId,
        deletedAt: null,
      },
    });

    if (existingAdminRole) {
      return existingAdminRole;
    }

    return this.prisma.role.create({
      data: {
        name: 'admin',
        tenant: {
          connect: {
            id: tenantId,
          },
        },
      },
    });
  }

  async addPermissionToRoleByName(
    roleId: string,
    permissionName: string,
    tenantId: string,
  ): Promise<Role> {
    const role = await this.prisma.role.findFirst({
      where: {
        id: roleId,
        tenantId,
        deletedAt: null,
      },
    });

    if (!role) {
      throw new NotFoundException('Role não encontrada nesse tenant');
    }

    const permission = await this.prisma.permission.findFirst({
      where: {
        name: permissionName,
        deletedAt: null,
      },
    });

    if (!permission) {
      throw new NotFoundException(
        `Permission não encontrada: ${permissionName}`,
      );
    }

    return this.prisma.role.update({
      where: {
        id: role.id,
      },
      data: {
        permissions: {
          connect: {
            id: permission.id,
          },
        },
      },
      include: {
        permissions: true,
      },
    });
  }

  async ensureAdminRoleHasBlacklistPermission(tenantId: string): Promise<Role> {
    await this.permissionService.createDefaultPermissions();

    const adminRole = await this.ensureAdminRole(tenantId);

    return this.addPermissionToRoleByName(
      adminRole.id,
      'MANAGE_USER_BLACKLIST',
      tenantId,
    );
  }

  async hasPermission(
    userId: string,
    tenantId: string,
    permissionName: string,
  ): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: {
        id: userId,
        tenantId,
      },
      include: {
        roles: {
          include: {
            permissions: true,
          },
        },
      },
    });

    if (!user) {
      return false;
    }

    return user.roles.some((role) =>
      role.permissions.some((permission) => permission.name === permissionName),
    );
  }

  async addPermissionToRole(
    roleId: string,
    permissionId: string,
    tenantId: string,
  ): Promise<Role> {
    const role = await this.prisma.role.findFirst({
      where: {
        id: roleId,
        tenantId,
        deletedAt: null,
      },
    });

    if (!role) {
      throw new NotFoundException('Role não encontrada nesse tenant');
    }

    const permission = await this.prisma.permission.findUnique({
      where: {
        id: permissionId,
      },
    });

    if (!permission) {
      throw new NotFoundException('Permission não encontrada');
    }

    return this.prisma.role.update({
      where: {
        id: role.id,
      },
      data: {
        permissions: {
          connect: {
            id: permission.id,
          },
        },
      },
      include: {
        permissions: true,
      },
    });
  }

  async role(
    roleWhereUniqueInput: Prisma.RoleWhereUniqueInput,
  ): Promise<Role | null> {
    return this.prisma.role.findFirst({
      where: {
        ...roleWhereUniqueInput,
        deletedAt: null,
      },
    });
  }

  async roles(params: {
    skip?: number;
    take?: number;
    cursor?: Prisma.RoleWhereUniqueInput;
    where?: Prisma.RoleWhereInput;
    orderBy?: Prisma.RoleOrderByWithRelationInput;
  }): Promise<Role[]> {
    const { skip, take, cursor, where, orderBy } = params;

    return this.prisma.role.findMany({
      skip,
      take,
      cursor,
      where: {
        ...where,
        deletedAt: null,
      },
      orderBy,
    });
  }

  async updateRole(params: {
    where: Prisma.RoleWhereUniqueInput;
    data: { name: string };
  }): Promise<Role> {
    const { where, data } = params;

    return this.prisma.role.update({
      where,
      data,
    });
  }

  async deleteRole(where: Prisma.RoleWhereUniqueInput): Promise<Role> {
    return this.prisma.role.update({
      where,
      data: {
        deletedAt: new Date(),
      },
    });
  }
}
