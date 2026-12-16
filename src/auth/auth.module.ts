import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { DatabaseModule } from 'src/database/database.module';
import { JwtStrategy } from './jwt.strategy';
import { MailModule } from 'src/mail/mail.module';
import { MailQueueModule } from 'src/mail-queue/mail-queue.module';
import { RedisModule } from 'src/redis/redis.module';
import { BlacklistModule } from 'src/blacklist/blacklist.module';

@Module({
  imports: [
    MailModule,
    MailQueueModule,
    DatabaseModule,
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: process.env.JWT_SECRET,
        signOptions: { expiresIn: '7d' },
      }),
    }),
    RedisModule,
    BlacklistModule,
  ],
  controllers: [AuthController],
  providers: [AuthService, JwtStrategy],
})
export class AuthModule {}
