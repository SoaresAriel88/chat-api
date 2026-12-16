import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/database/prisma.service';
import { Prisma, Permission } from '@prisma/client';

@Injectable()
export class PermissionService {
  constructor(private readonly prisma: PrismaService) {}

  async createPermission(
    data: Prisma.PermissionCreateInput,
  ): Promise<Permission> {
    return this.prisma.permission.create({ data });
  }

  async permission(
    permissionWhereUniqueInput: Prisma.PermissionWhereUniqueInput,
  ): Promise<Permission | null> {
    return this.prisma.permission.findFirst({
      where: {
        ...permissionWhereUniqueInput,
        deletedAt: null,
      },
    });
  }

  async permissions(params: {
    skip?: number;
    take?: number;
    cursor?: Prisma.PermissionWhereUniqueInput;
    where?: Prisma.PermissionWhereInput;
    orderBy?: Prisma.PermissionOrderByWithRelationInput;
  }): Promise<Permission[]> {
    const { skip, take, cursor, where, orderBy } = params;

    return this.prisma.permission.findMany({
      skip,
      take,
      cursor,
      where: { ...where, deletedAt: null },
      orderBy,
    });
  }

  async updatePermission(params: {
    where: Prisma.PermissionWhereUniqueInput;
    data: { name: string };
  }): Promise<Permission> {
    const { where, data } = params;
    return this.prisma.permission.update({ where, data });
  }

  async deletePermission(
    where: Prisma.PermissionWhereUniqueInput,
  ): Promise<Permission> {
    return this.prisma.permission.update({
      where,
      data: { deletedAt: new Date() },
    });
  }

  async createDefaultPermissions(): Promise<void> {
    const defaultPermissions = [{ name: 'MANAGE_USER_BLACKLIST' }];

    for (const permData of defaultPermissions) {
      const existing = await this.prisma.permission.findFirst({
        where: {
          name: permData.name,
          deletedAt: null,
        },
      });

      if (!existing) {
        await this.prisma.permission.create({
          data: permData,
        });
      }
    }
  }
}
