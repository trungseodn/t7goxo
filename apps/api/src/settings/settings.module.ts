import { Module } from '@nestjs/common';
import { ZTTeamSettingsController } from './settings.controller';
import { ZTTeamSettingsService } from './settings.service';
import { PrismaModule } from '../prisma/prisma.module';
import { StorageModule } from '../storage-cleanup/storage.module';

@Module({
  imports: [PrismaModule, StorageModule],
  controllers: [ZTTeamSettingsController],
  providers: [ZTTeamSettingsService],
})
export class ZTTeamSettingsModule {}
