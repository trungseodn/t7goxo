import { Module } from '@nestjs/common';
import { ZTTeamStorageCleanupCron } from './storage-cleanup.cron';
import { PrismaModule } from '../prisma/prisma.module';
import { TelegramModule } from '../telegram/telegram.module';

@Module({
  imports: [PrismaModule, TelegramModule],
  providers: [ZTTeamStorageCleanupCron],
  exports: [ZTTeamStorageCleanupCron],
})
export class StorageModule {}
