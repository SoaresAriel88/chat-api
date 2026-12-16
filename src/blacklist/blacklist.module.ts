import { forwardRef, Module } from '@nestjs/common';
import { BlacklistService } from './blacklist.service';
import { BlacklistController } from './blacklist.controller';
import { DatabaseModule } from 'src/database/database.module';
import { RoleModule } from '../role/role.module';
import { ChatModule } from 'src/chat/chat.module';

@Module({
  imports: [DatabaseModule, RoleModule, forwardRef(() => ChatModule)],
  controllers: [BlacklistController],
  providers: [BlacklistService],
  exports: [BlacklistService],
})
export class BlacklistModule {}
