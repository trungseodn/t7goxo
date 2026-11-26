import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { TelegramService } from '../telegram/telegram.service';
import { ztteam_getReelsPath, ztteam_getImagesPath, ztteam_getVideosPath } from '../common/ztteam_storage.util';
import * as fs from 'fs';
import * as path from 'path';

@Injectable()
export class ZTTeamStorageCleanupCron {
  private readonly logger = new Logger(ZTTeamStorageCleanupCron.name);
  private isCleaning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegramService: TelegramService,
  ) {}

  /** Run every day at 02:00 AM */
  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async ztteam_handleCron() {
    this.logger.log('Starting daily storage cleanup...');
    await this.ztteam_cleanStorage();
  }

  /**
   * ZTTeam Storage Cleaner:
   * Dọn dẹp triệt để toàn bộ video, ảnh 2K, audio và file tạm của các bài viết ĐÃ ĐĂNG THÀNH CÔNG (is_posted = true)
   * Giúp giải phóng hàng chục GB dung lượng đĩa cho VPS.
   */
  async ztteam_cleanStorage(customRetentionDays?: number): Promise<{
    deletedReelsCount: number;
    deletedImagesCount: number;
    freedMb: number;
  }> {
    if (this.isCleaning) {
      this.logger.warn('Storage cleanup is already running, skipping concurrent call.');
      return { deletedReelsCount: 0, deletedImagesCount: 0, freedMb: 0 };
    }
    this.isCleaning = true;

    try {
      let retentionDays = customRetentionDays;
      if (retentionDays === undefined) {
        const setting = await this.prisma.ztteam_settings.findUnique({ where: { key: 'video_retention_days' } });
        retentionDays = setting ? parseInt(setting.value, 10) : 7;
      }

      if (isNaN(retentionDays) || retentionDays < 0) {
        this.logger.log('Retention days is invalid or disabled. Skipping cleanup.');
        return { deletedReelsCount: 0, deletedImagesCount: 0, freedMb: 0 };
      }

      const cutoffDate = new Date();
      if (retentionDays > 0) {
        cutoffDate.setDate(cutoffDate.getDate() - retentionDays);
      }
      // If retentionDays === 0, cutoffDate is now (deletes all posted articles)

      this.logger.log(
        `[Storage Cleanup] Bắt đầu dọn dẹp các bài viết đã đăng cũ hơn ${retentionDays} ngày (trước ${cutoffDate.toISOString()})`
      );

      let totalFreedBytes = 0;
      let deletedReelsCount = 0;
      let deletedImagesCount = 0;

      /** 1. Cleanup Reels (ztteam_reels) */
      const oldReels = await this.prisma.ztteam_reels.findMany({
        where: {
          created_at: { lt: cutoffDate },
          is_posted: true,
          video_url: { not: 'DELETED' },
        },
      });

      for (const reel of oldReels) {
        const reelDir = ztteam_getReelsPath(reel.id);
        if (fs.existsSync(reelDir)) {
          try {
            const files = fs.readdirSync(reelDir);
            for (const file of files) {
              const filePath = path.join(reelDir, file);
              try {
                const stat = fs.statSync(filePath);
                totalFreedBytes += stat.size;
                fs.unlinkSync(filePath);
              } catch (e) {}
            }
            fs.rmSync(reelDir, { recursive: true, force: true });
          } catch (e) {}
        }
        await this.prisma.ztteam_reels.update({
          where: { id: reel.id },
          data: { video_url: 'DELETED' },
        });
        deletedReelsCount++;
      }

      /** 2. Cleanup Posted Images & Videos (ztteam_images) - Nguồn tiêu tốn GB chính của VPS */
      const oldImages = await this.prisma.ztteam_images.findMany({
        where: {
          created_at: { lt: cutoffDate },
          is_posted: true,
          OR: [
            { image_url: { not: 'DELETED' } },
            { video_url: { not: 'DELETED' } },
          ],
        },
        select: { id: true, image_url: true, video_url: true },
      });

      this.logger.log(`[Storage Cleanup] Tìm thấy ${oldImages.length} bài viết đã đăng trong ztteam_images cần dọn dẹp.`);

      const videosDir = ztteam_getVideosPath();

      // Xử lý theo từng batch 200 bản ghi để tối ưu DB update
      const BATCH_SIZE = 200;
      for (let i = 0; i < oldImages.length; i += BATCH_SIZE) {
        const batch = oldImages.slice(i, i + BATCH_SIZE);
        const batchIdsToUpdate: string[] = [];

        for (const img of batch) {
          // Xóa thư mục storage/images/{id}
          const imgDir = ztteam_getImagesPath(img.id);
          if (fs.existsSync(imgDir)) {
            try {
              const files = fs.readdirSync(imgDir);
              for (const file of files) {
                const filePath = path.join(imgDir, file);
                try {
                  const stat = fs.statSync(filePath);
                  totalFreedBytes += stat.size;
                } catch (e) {}
              }
              fs.rmSync(imgDir, { recursive: true, force: true });
            } catch (e) {}
          }

          // Xóa video độc lập trong storage/videos nếu có
          if (img.video_url && img.video_url.includes('/storage/videos/')) {
            const filename = path.basename(img.video_url);
            const videoPath = path.join(videosDir, filename);
            if (fs.existsSync(videoPath)) {
              try {
                const stat = fs.statSync(videoPath);
                totalFreedBytes += stat.size;
                fs.unlinkSync(videoPath);
              } catch (e) {}
            }
          }

          batchIdsToUpdate.push(img.id);
          deletedImagesCount++;
        }

        if (batchIdsToUpdate.length > 0) {
          await this.prisma.ztteam_images.updateMany({
            where: { id: { in: batchIdsToUpdate } },
            data: {
              image_url: 'DELETED',
              video_url: 'DELETED',
            },
          });
        }
      }

      /** 3. Dọn dẹp video mồ côi trong storage/videos */
      if (fs.existsSync(videosDir)) {
        try {
          const activeImages = await this.prisma.ztteam_images.findMany({
            where: {
              is_posted: false,
              video_url: { not: null },
            },
            select: { video_url: true },
          });
          const activeBasenames = new Set(
            activeImages
              .map(img => img.video_url ? path.basename(img.video_url) : '')
              .filter(Boolean)
          );

          const allVideoFiles = fs.readdirSync(videosDir);
          const nowMs = Date.now();
          for (const file of allVideoFiles) {
            if (!file.endsWith('.mp4')) continue;
            if (!activeBasenames.has(file)) {
              const vPath = path.join(videosDir, file);
              try {
                const stat = fs.statSync(vPath);
                // Nếu file đã cũ hơn 2 giờ và không thuộc bài chưa đăng nào -> Xóa
                if (nowMs - stat.mtimeMs > 2 * 3600 * 1000) {
                  totalFreedBytes += stat.size;
                  fs.unlinkSync(vPath);
                }
              } catch (e) {}
            }
          }
        } catch (e) {}
      }

      const freedMb = Number((totalFreedBytes / (1024 * 1024)).toFixed(1));
      this.logger.log(
        `[Storage Cleanup] Hoàn thành! Đã xóa ${deletedImagesCount} bài ảnh/video đã đăng, ${deletedReelsCount} reel cũ. Giải phóng an toàn: ${freedMb} MB.`
      );

      if ((deletedReelsCount > 0 || deletedImagesCount > 0) && freedMb > 0) {
        this.telegramService.ztteam_sendMessage(
          `🧹 *[DỌN DẸP Ổ CỨNG VPS]*\n\n` +
          `Đã giải phóng an toàn *${freedMb} MB* bộ nhớ đĩa VPS:\n` +
          `• Bài viết đã đăng (Ảnh & Video): ${deletedImagesCount} bài\n` +
          `• Reels cũ: ${deletedReelsCount} bài\n` +
          `• Tiêu chuẩn lưu giữ: ${retentionDays === 0 ? 'Toàn bộ bài đã đăng' : `Cũ hơn ${retentionDays} ngày`}`
        );
      }

      return { deletedReelsCount, deletedImagesCount, freedMb };
    } catch (error: any) {
      this.logger.error(`Storage cleanup failed: ${error.message}`);
      this.telegramService.ztteam_sendMessage(
        `🚨 *[LỖI DỌN DẸP Ổ CỨNG]*\n\n` +
        `• *Lỗi:* ${error.message}`
      );
      return { deletedReelsCount: 0, deletedImagesCount: 0, freedMb: 0 };
    } finally {
      this.isCleaning = false;
    }
  }
}
