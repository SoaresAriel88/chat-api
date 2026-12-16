import { Module } from '@nestjs/common';
import { UserController } from './user.controller';
import { UserService } from './user.service';
import { DatabaseModule } from 'src/database/database.module';
import { MailModule } from 'src/mail/mail.module';
import { MailQueueModule } from 'src/mail-queue/mail-queue.module';
import { RedisModule } from 'src/redis/redis.module';
import { RoleModule } from '../role/role.module';
import { BlacklistModule } from '../blacklist/blacklist.module';

@Module({
  imports: [DatabaseModule, MailModule, MailQueueModule, RedisModule, RoleModule, BlacklistModule],
  controllers: [UserController],
  providers: [UserService],
})
export class UserModule {}
