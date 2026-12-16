import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const ADMIN_ROLE_NAME = 'admin';

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const email = rawArgs[rawArgs.length - 2];
  const tenantSlug = rawArgs[rawArgs.length - 1];

  if (!email || !tenantSlug) {
    console.error('Uso: npm run seed:admin -- <email> <tenantSlug>');
    process.exit(1);
  }

  const connectionString = process.env.DATABASE_URL;

  if (!connectionString) {
    console.error('DATABASE_URL não definida no .env');
    process.exit(1);
  }

  const adapter = new PrismaPg({ connectionString });
  const prisma = new PrismaClient({ adapter });

  try {
    const user = await prisma.user.findFirst({
      where: {
        email,
        tenant: {
          slug: tenantSlug,
        },
      },
    });

    if (!user) {
      console.error(
        `Usuário "${email}" não encontrado no tenant "${tenantSlug}". ` +
          'Crie o usuário via POST /users/register antes de promover.',
      );
      process.exit(1);
    }

    const adminRole = await prisma.role.upsert({
      where: {
        name_tenantId: {
          name: ADMIN_ROLE_NAME,
          tenantId: user.tenantId,
        },
      },
      update: {},
      create: {
        name: ADMIN_ROLE_NAME,
        tenantId: user.tenantId,
      },
    });

    await prisma.user.update({
      where: { id: user.id },
      data: {
        roles: {
          connect: { id: adminRole.id },
        },
      },
    });

    console.log(
      `Usuário "${email}" promovido a admin do tenant "${tenantSlug}" com sucesso.`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error('Erro ao executar seed-admin:', error);
  process.exit(1);
});
