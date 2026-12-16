import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { join } from 'node:path';
import { statSync } from 'node:fs';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  app.enableCors();

  app.use('/uploads', (req, res, next) => {
    const requestedPath = decodeURIComponent(req.path).replace(/^\//, '');
    const absolutePath = join(process.cwd(), 'uploads', requestedPath);

    try {
      const stats = statSync(absolutePath);

      if (!stats.isFile() || stats.size <= 0) {
        res.status(404).send('Not Found');

        return;
      }

      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'no-store');
    } catch {
      next();

      return;
    }

    next();
  });

  app.useStaticAssets(join(process.cwd(), 'uploads'), {
    prefix: '/uploads/',
  });

  await app.listen(process.env.PORT ?? 3000);
}

void bootstrap();
