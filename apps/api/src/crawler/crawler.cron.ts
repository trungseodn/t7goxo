import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ZTTeamFetcherService } from './fetcher.service';
import { ZTTeamWordpressService } from '../wordpress/wordpress.service';
import { ZTTeamCrawlerService } from './crawler.service';
import Parser from 'rss-parser';
import { TelegramService, ztteam_extractErrorMessage } from '../telegram/telegram.service';

@Injectable()
export class ZTTeamCrawlerCron implements OnApplicationBootstrap {
  private readonly logger = new Logger(ZTTeamCrawlerCron.name);
  private rssParser: Parser;
  private isRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly fetcherService: ZTTeamFetcherService,
    private readonly wordpressService: ZTTeamWordpressService,
    private readonly telegramService: TelegramService,
    private readonly crawlerService: ZTTeamCrawlerService,
  ) {
    this.rssParser = new Parser({
      timeout: 10000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      },
    });
  }

  onApplicationBootstrap() {
    if (process.env.ENABLE_AUTO_CRON === 'false') {
      this.logger.log('Auto-Crawler Cron is disabled via ENABLE_AUTO_CRON=false');
      return;
    }
    this.logger.log('Application started, triggering initial crawler run...');
    this.ztteam_handleCron();
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async ztteam_handleCron() {
    if (process.env.ENABLE_AUTO_CRON === 'false') {
      return;
    }
    if (this.isRunning) {
      this.logger.warn('Crawler cron is already running, skipping this tick');
      return;
    }
    this.isRunning = true;
    this.logger.log('Starting Auto-Crawler Cron...');

    try {
      const [unpostedBufferCount, activePagesCount, sources] = await Promise.all([
        this.prisma.ztteam_images.count({
          where: { is_posted: false, status: 'COMPLETED' },
        }),
        this.prisma.ztteam_pages.count({
          where: {
            is_active: true,
            auto_publish_enabled: true,
            token_status: { not: 'expired' },
            fb_account: { status: 'active' },
          },
        }),
        this.prisma.ztteam_crawl_sources.findMany({
          where: { enabled: true },
          include: { target_site: true },
          take: 50, /** Batch limit */
        }),
      ]);

      const targetBuffer = Math.max(250, activePagesCount * 2);
      const allowBackfill = unpostedBufferCount < targetBuffer;
      this.logger.log(
        `[Buffer Check] Kho bài chờ đăng: ${unpostedBufferCount}/${targetBuffer} (${activePagesCount} Page). Chế độ cào kho cũ (Backfill): ${allowBackfill ? 'BẬT (Đang bổ sung kho)' : 'TẠM NGHỈ (Đã đủ kho)'}`
      );

      for (const source of sources) {
        if (!source.target_site) continue;
        
        /** Determine the interval in milliseconds based on frequency_cron */
        let intervalMs = 0;
        switch (source.frequency_cron) {
          case '0 */5 * * * *': intervalMs = 5 * 60 * 1000; break;
          case '0 */15 * * * *': intervalMs = 15 * 60 * 1000; break;
          case '0 */30 * * * *': intervalMs = 30 * 60 * 1000; break;
          case '0 */1 * * *': intervalMs = 1 * 60 * 60 * 1000; break;
          case '0 */2 * * *': intervalMs = 2 * 60 * 60 * 1000; break;
          case '0 */3 * * *': intervalMs = 3 * 60 * 60 * 1000; break;
          case '0 */4 * * *': intervalMs = 4 * 60 * 60 * 1000; break;
          case '0 */6 * * *': intervalMs = 6 * 60 * 60 * 1000; break;
          case '0 */12 * * *': intervalMs = 12 * 60 * 60 * 1000; break;
          case '0 0 * * *': intervalMs = 24 * 60 * 60 * 1000; break;
          default: intervalMs = 60 * 60 * 1000; /** Default 1 hour instead of 2 mins */
        }

        /** Check last crawl time */
        const lastCrawl = await this.prisma.ztteam_crawl_history.findFirst({
          where: { source_id: source.id },
          orderBy: { created_at: 'desc' }
        });

        if (lastCrawl) {
          const timeSinceLastCrawl = Date.now() - new Date(lastCrawl.created_at).getTime();
          if (timeSinceLastCrawl < intervalMs) {
            this.logger.debug(`Skipping source ${source.source_url} (Crawled recently. Next run in ${Math.round((intervalMs - timeSinceLastCrawl) / 60000)} mins)`);
            continue;
          }
        }

        this.logger.log(`Crawling source: ${source.source_url} for site: ${source.target_site.wp_url}`);
        
        try {
          await this.ztteam_crawlSource(source, false, allowBackfill);
        } catch (error: any) {
          this.logger.error(`Failed to crawl source ${source.id}: ${error.message}`);
        }
      }
    } catch (error: any) {
      this.logger.error(`Crawler cron failed: ${error.message}`);
    } finally {
      this.isRunning = false;
      this.logger.log('Auto-Crawler Cron finished.');
    }
  }

  /**
   * ZTTeam: Kích hoạt quét ngay lập tức 1 nguồn cào cụ thể (hỗ trợ gọi từ Web UI hoặc API)
   */
  async ztteam_scanSourceNow(sourceId: string): Promise<{ success: boolean; message: string; processedCount: number; freshFoundCount: number }> {
    const source = await this.prisma.ztteam_crawl_sources.findUnique({
      where: { id: sourceId },
      include: { target_site: true },
    });
    if (!source) {
      throw new Error('Không tìm thấy nguồn cào bài viết tương ứng');
    }
    this.logger.log(`[Manual Scan] Người dùng yêu cầu quét ngay nguồn #${source.id}: ${source.source_url}`);
    const res = await this.ztteam_crawlSource(source, true);
    return {
      success: true,
      message: `Đã quét sâu qua ${res.scannedPagesCount} trang, phát hiện ${res.freshFoundCount} bài viết mới và xử lý thành công ${res.processedCount} bài viết.`,
      processedCount: res.processedCount,
      freshFoundCount: res.freshFoundCount,
    };
  }

  /**
   * ZTTeam: Bóc tách danh sách link bài viết từ trang chỉ định với hỗ trợ RSS, HTML trực tiếp và Smart Proxy
   */
  private async ztteam_extractArticleLinksFromPage(
    pageUrl: string,
    source: any,
    pageNum: number
  ): Promise<{ articles: string[]; nextPageUrl?: string | null; allPageUrls?: string[]; loadMoreData?: any }> {
    const extractedSet = new Set<string>();
    let nextPageUrl: string | null = null;
    let allPageUrls: string[] = [];
    let loadMoreData: any = null;

    // 1. Nếu là RSS feed
    const isRssCandidate = pageUrl.includes('/feed') || pageUrl.includes('/rss') || pageUrl.endsWith('.xml');
    if (isRssCandidate || pageNum === 1) {
      try {
        const rssLinks = await this.fetcherService.ztteam_fetchRssArticles(pageUrl, pageNum);
        if (rssLinks.length > 0) {
          return { articles: rssLinks };
        }
      } catch (e) {
        // Tiếp tục bóc tách HTML
      }
    }

    // 2. Bóc tách HTML trực tiếp & phát hiện phân trang / load more
    try {
      const html = await this.fetcherService.ztteam_fetchHtml(pageUrl);
      const discovery = this.fetcherService.ztteam_discoverPagination(html, pageUrl);
      nextPageUrl = discovery.nextPageUrl;
      allPageUrls = discovery.allPageUrls;
      loadMoreData = discovery.loadMoreData;

      const directArticles = this.fetcherService.ztteam_extractArticleLinksFromHtml(html, pageUrl);
      for (const a of directArticles) {
        extractedSet.add(a);
      }

      if (extractedSet.size === 0) {
        this.logger.log(`Không tìm thấy link bài viết trực tiếp trên ${pageUrl}. Chuyển sang Smart Proxy...`);
        const proxyLinks = await this.fetcherService.ztteam_extractArticleLinksViaProxy(pageUrl);
        for (const pl of proxyLinks) {
          extractedSet.add(pl);
        }
      }
    } catch (htmlErr: any) {
      this.logger.warn(`Lấy HTML trực tiếp thất bại cho ${pageUrl} (${htmlErr.message}). Chuyển sang Smart Proxy...`);
      try {
        const proxyLinks = await this.fetcherService.ztteam_extractArticleLinksViaProxy(pageUrl);
        for (const pl of proxyLinks) {
          extractedSet.add(pl);
        }
      } catch (proxyErr: any) {
        this.logger.error(`Smart proxy cũng thất bại cho ${pageUrl}: ${proxyErr.message}`);
      }
    }

    return {
      articles: Array.from(extractedSet),
      nextPageUrl,
      allPageUrls,
      loadMoreData,
    };
  }

  /**
   * ZTTeam: Quét sâu phân trang và Load More của nguồn cào (Deep Flexible Pagination & Load More Engine)
   */
  public async ztteam_crawlSource(
    source: any,
    isManualTrigger = false,
    allowBackfill = true
  ): Promise<{ processedCount: number; freshFoundCount: number; scannedPagesCount: number }> {
    let maxArticlesPerCycle = 3;
    let maxScanPages = 200; // Mặc định quét sâu tối đa 200 trang phân trang
    let keepContentImages = false;

    try {
      const rules = JSON.parse(source.extract_rules_json || '{}');
      if (rules.batchSize && Number(rules.batchSize) > 0) {
        maxArticlesPerCycle = Math.max(1, Math.min(20, parseInt(rules.batchSize, 10)));
      } else {
        maxArticlesPerCycle = 3;
      }
      if (rules.maxScanPages && Number(rules.maxScanPages) > 0) {
        maxScanPages = Math.max(5, Math.min(500, parseInt(rules.maxScanPages, 10)));
      }
      keepContentImages = Boolean(rules.keepContentImages);
    } catch (e) {
      maxArticlesPerCycle = 3;
    }

    // Nếu là chu kỳ cron tự động (chạy định kỳ 5-15p), giới hạn quét tối đa 30 trang mỗi lần để không nghẽn luồng
    if (!isManualTrigger) {
      maxScanPages = Math.min(maxScanPages, 30);
    }

    // Ngưỡng gom bài viết mới để đảm bảo kho bài dồi dào, không bị dừng sớm
    const targetPoolSize = Math.max(15, maxArticlesPerCycle * 3);
    const cursorSettingKey = `crawler_cursor_${source.id}`;
    let savedCursorPage = 4;
    if (!isManualTrigger && allowBackfill) {
      try {
        const cursorRow = await this.prisma.ztteam_settings.findUnique({ where: { key: cursorSettingKey } });
        if (cursorRow?.value) {
          const parsed = parseInt(cursorRow.value, 10);
          if (!isNaN(parsed) && parsed >= 4) savedCursorPage = parsed;
        }
      } catch (e) {}
    }

    const urlsToFetch: string[] = [];
    const seenArticleSignatures = new Set<string>();
    const visitedPageUrls = new Set<string>();
    let queuedNextPageUrl: string | null = null;
    let explicitPageLinks: string[] = [];
    let detectedLoadMoreData: any = null;
    let wpRestAvailable: boolean | null = null;
    let wpTotalPages = 0;
    let isRssSource = false;
    let scannedPagesCount = 0;
    let consecutiveEmptyPages = 0;
    let inBackfillMode = false;
    let backfillPagesScanned = 0;
    let nextCursorToSave: number | null = null;

    this.logger.log(
      `[Deep Crawler] Bắt đầu quét sâu nguồn: ${source.source_url} (Độ sâu tối đa: ${maxScanPages} trang, Mục tiêu bài/lần: ${maxArticlesPerCycle}, Cursor kho cũ: trang ${savedCursorPage})`
    );

    let p = 1;
    while (scannedPagesCount < maxScanPages) {
      scannedPagesCount++;
      if (inBackfillMode) {
        backfillPagesScanned++;
      }

      // Kiểm tra trạng thái nguồn: nếu người dùng tắt nguồn giữa chừng thì dừng ngay
      if (!isManualTrigger) {
        const freshSource = await this.prisma.ztteam_crawl_sources.findUnique({
          where: { id: source.id },
          select: { enabled: true },
        });
        if (!freshSource || !freshSource.enabled) {
          this.logger.log(`Nguồn #${source.id} đã bị tắt bởi người dùng. Dừng vòng lặp quét ngay lập tức.`);
          break;
        }
      }

      let pageArticles: string[] = [];

      // Kiểm tra WP REST API nếu chưa thử hoặc đã xác nhận có
      if (wpRestAvailable !== false) {
        const wpResult = await this.fetcherService.ztteam_fetchWpRestApiPosts(source.source_url, p, 20);
        if (wpResult && wpResult.articles.length > 0) {
          wpRestAvailable = true;
          if (wpResult.totalPages > 0) wpTotalPages = wpResult.totalPages;
          pageArticles = wpResult.articles;
          this.logger.log(`[Trang ${p}${inBackfillMode ? ' (Backfill)' : ''}/${maxScanPages}] WP REST API trả về ${pageArticles.length} bài viết (Tổng số trang: ${wpResult.totalPages})`);
        } else if (p === 1) {
          wpRestAvailable = false;
        } else if (wpResult && wpResult.totalPages > 0) {
          wpTotalPages = wpResult.totalPages;
        }
      }

      // Nếu không dùng WP REST API, thử RSS Feed hoặc HTML
      if (pageArticles.length === 0) {
        if (isRssSource || source.source_url.includes('/feed') || source.source_url.includes('/rss')) {
          isRssSource = true;
          pageArticles = await this.fetcherService.ztteam_fetchRssArticles(source.source_url, p);
          if (pageArticles.length > 0) {
            this.logger.log(`[Trang ${p}/${maxScanPages}] RSS Feed trả về ${pageArticles.length} bài viết`);
          }
        }
      }

      // Nếu vẫn chưa có bài viết, sử dụng HTML scraping & Load More
      if (pageArticles.length === 0) {
        // Thử Load More AJAX nếu ở trang > 1 và đã nhận diện được endpoint
        if (p > 1 && detectedLoadMoreData) {
          const ajaxArticles = await this.fetcherService.ztteam_fetchLoadMoreAjaxArticles(detectedLoadMoreData, source.source_url, p);
          if (ajaxArticles.length > 0) {
            pageArticles = ajaxArticles;
            this.logger.log(`[Trang ${p}/${maxScanPages}] Load More AJAX trả về ${pageArticles.length} bài viết`);
          }
        }

        // Nếu chưa có, xác định URL trang cần fetch
        if (pageArticles.length === 0) {
          let targetPageUrl = '';
          if (p === 1) {
            targetPageUrl = source.source_url;
          } else if (!inBackfillMode && queuedNextPageUrl && !visitedPageUrls.has(queuedNextPageUrl)) {
            targetPageUrl = queuedNextPageUrl;
            queuedNextPageUrl = null;
          } else if (explicitPageLinks.length > 0) {
            // Tìm trong danh sách link phân trang đã thu thập được link có chứa trang p
            const matchLink = explicitPageLinks.find(
              (l) => l.includes(`/page/${p}/`) || l.includes(`page=${p}`) || l.includes(`paged=${p}`) || l.includes(`/p/${p}/`)
            );
            if (matchLink && !visitedPageUrls.has(matchLink)) {
              targetPageUrl = matchLink;
            }
          }

          // Nếu chưa có URL rõ ràng, thử danh sách URL ứng viên phân trang linh hoạt
          if (!targetPageUrl) {
            const candidates = this.fetcherService.ztteam_generateCandidatePageUrls(source.source_url, p);
            for (const candUrl of candidates) {
              if (visitedPageUrls.has(candUrl)) continue;

              this.logger.log(`[Trang ${p}/${maxScanPages}] Thử quét URL ứng viên: ${candUrl}`);
              visitedPageUrls.add(candUrl);

              const pageData = await this.ztteam_extractArticleLinksFromPage(candUrl, source, p);
              if (pageData.articles.length > 0) {
                targetPageUrl = candUrl;
                pageArticles = pageData.articles;
                if (pageData.nextPageUrl) queuedNextPageUrl = pageData.nextPageUrl;
                if (pageData.allPageUrls && pageData.allPageUrls.length > 0) {
                  explicitPageLinks = Array.from(new Set([...explicitPageLinks, ...pageData.allPageUrls]));
                }
                if (pageData.loadMoreData) detectedLoadMoreData = pageData.loadMoreData;
                break;
              }
            }
          } else {
            this.logger.log(`[Trang ${p}/${maxScanPages}] Đang quét URL phân trang: ${targetPageUrl}`);
            visitedPageUrls.add(targetPageUrl);
            const pageData = await this.ztteam_extractArticleLinksFromPage(targetPageUrl, source, p);
            pageArticles = pageData.articles;
            if (pageData.nextPageUrl) queuedNextPageUrl = pageData.nextPageUrl;
            if (pageData.allPageUrls && pageData.allPageUrls.length > 0) {
              explicitPageLinks = Array.from(new Set([...explicitPageLinks, ...pageData.allPageUrls]));
            }
            if (pageData.loadMoreData) detectedLoadMoreData = pageData.loadMoreData;
          }
        }
      }

      // Nếu trang hoàn toàn không có bài viết nào (404 hoặc đã hết phân trang), kết thúc quét
      if (pageArticles.length === 0) {
        this.logger.log(
          `[Trang ${p}/${maxScanPages}] Không tìm thấy bài viết nào (đã hết phân trang hoặc trang không tồn tại). Kết thúc quét sâu cho ${source.source_url}.`
        );
        if (inBackfillMode) {
          nextCursorToSave = 4; // Quay vòng lại đầu kho cũ
        }
        break;
      }

      // Kiểm tra trùng lặp toàn trang (Chống website redirect trang không tồn tại về trang 1 gây lặp vô tận)
      const pageSignature = pageArticles.slice(0, 3).sort().join('|');
      if (seenArticleSignatures.has(pageSignature)) {
        this.logger.log(
          `[Trang ${p}/${maxScanPages}] Nội dung trang này trùng lặp với trang trước (Website đã chuyển hướng về trang đầu). Kết thúc quét phân trang.`
        );
        if (inBackfillMode) {
          nextCursorToSave = 4;
        }
        break;
      }
      seenArticleSignatures.add(pageSignature);

      // Tối ưu hóa ZTTeam: Kiểm tra trùng lặp hàng loạt (Batch Lookup) giảm 98% thời gian DB
      const candidateUrls = pageArticles.filter(u => !urlsToFetch.includes(u));
      const unCrawledOnThisPage: string[] = [];

      if (candidateUrls.length > 0) {
        const [sourceHistories, sameSiteHistories] = await Promise.all([
          this.prisma.ztteam_crawl_history.findMany({
            where: {
              source_id: source.id,
              url: { in: candidateUrls }
            },
            select: { url: true, status: true }
          }),
          this.prisma.ztteam_crawl_history.findMany({
            where: {
              url: { in: candidateUrls },
              status: 'SUCCESS',
              source: { target_site_id: source.target_site_id }
            },
            select: { url: true }
          })
        ]);

        const processedUrlSet = new Set(
          sourceHistories
            .filter(h => h.status === 'SUCCESS' || h.status.startsWith('SKIPPED') || h.status === 'FAILED')
            .map(h => h.url)
        );
        const sameSiteSet = new Set(sameSiteHistories.map(h => h.url));

        for (const url of candidateUrls) {
          if (!processedUrlSet.has(url) && !sameSiteSet.has(url)) {
            unCrawledOnThisPage.push(url);
          }
        }
      }

      this.logger.log(
        `[Trang ${p}${inBackfillMode ? ' (Backfill)' : ''}/${maxScanPages}] Quét được ${pageArticles.length} bài (${unCrawledOnThisPage.length} bài mới chưa cào). Tổng tích lũy: ${urlsToFetch.length + unCrawledOnThisPage.length} bài.`
      );

      if (unCrawledOnThisPage.length > 0) {
        urlsToFetch.push(...unCrawledOnThisPage);
        consecutiveEmptyPages = 0;
      } else {
        consecutiveEmptyPages++;
      }

      if (inBackfillMode) {
        // Nếu đang quét kho cũ: lưu lại trang kế tiếp nếu chưa đủ hoặc giữ nguyên trang hiện tại nếu còn nhiều bài chưa xử lý hết
        const remainingUnusedOnPage = Math.max(0, unCrawledOnThisPage.length - maxArticlesPerCycle);
        nextCursorToSave = remainingUnusedOnPage >= 3 ? p : p + 1;
        if (wpTotalPages > 0 && nextCursorToSave > wpTotalPages) {
          nextCursorToSave = 4;
        }
      }

      // Nếu đã tích lũy đủ số lượng bài mới cần thiết cho đợt xử lý, dừng quét phân trang để bắt đầu cào bài
      if (urlsToFetch.length >= targetPoolSize) {
        this.logger.log(
          `[Deep Crawler] Đã tích lũy đủ kho bài (${urlsToFetch.length} bài mới >= mục tiêu ${targetPoolSize}). Bắt đầu chuyển sang khâu xử lý bài viết!`
        );
        break;
      }

      // Khi trang đầu đã cào sạch (2 trang liên tiếp trống) và đang cần bổ sung kho (allowBackfill), nhảy tới con trỏ kho cũ
      if (!isManualTrigger && !inBackfillMode && consecutiveEmptyPages >= 2) {
        if (allowBackfill && (wpTotalPages === 0 || wpTotalPages >= 4)) {
          inBackfillMode = true;
          consecutiveEmptyPages = 0;
          let jumpPage = savedCursorPage;
          if (wpTotalPages > 0 && jumpPage > wpTotalPages) {
            jumpPage = 4;
          }
          if (jumpPage <= p) {
            jumpPage = p + 1;
          }
          this.logger.log(
            `[Backfill Cursor] Trang 1-${p} đã cào sạch -> Nhảy thẳng đến kho bài cũ trang ${jumpPage}${wpTotalPages ? `/${wpTotalPages}` : ''} để bổ sung đủ bài cho 200 Page!`
          );
          p = jumpPage;
          continue;
        } else if (consecutiveEmptyPages >= 3) {
          this.logger.log(
            `[Deep Crawler] Đã qua ${consecutiveEmptyPages} trang liên tiếp toàn bài cũ đã cào. Dừng quét sớm để tối ưu tốc độ.`
          );
          break;
        }
      }

      // Trong chế độ Backfill, chỉ quét tối đa 6 trang mỗi chu kỳ cron để không tốn thời gian, lần sau quét tiếp từ cursor
      if (inBackfillMode && backfillPagesScanned >= 6) {
        this.logger.log(
          `[Backfill Cursor] Đã quét 6 trang kho cũ trong chu kỳ này (Lưu con trỏ tại trang ${nextCursorToSave || p + 1} cho lần sau).`
        );
        break;
      }

      p++;
    }

    if (nextCursorToSave !== null && !isManualTrigger) {
      try {
        await this.prisma.ztteam_settings.upsert({
          where: { key: cursorSettingKey },
          create: { key: cursorSettingKey, value: String(nextCursorToSave) },
          update: { value: String(nextCursorToSave) },
        });
      } catch (e) {}
    }

    if (urlsToFetch.length === 0) {
      this.logger.warn(`Không tìm thấy bài viết mới nào sau khi quét sâu ${scannedPagesCount} trang cho nguồn ${source.source_url}`);
      await this.ztteam_markSourceSyncTime(source.id);
      return { processedCount: 0, freshFoundCount: 0, scannedPagesCount };
    }

    // Đánh dấu thời điểm đồng bộ nguồn ngay để chốt interval
    await this.ztteam_markSourceSyncTime(source.id);

    // 2. Xử lý xuất bản các bài viết mới thu thập được
    let processedCount = 0;
    let attemptCount = 0;

    for (const url of urlsToFetch) {
      if (processedCount >= maxArticlesPerCycle) {
        break;
      }

      // Kiểm tra thời gian thực nếu người dùng tắt nguồn
      if (!isManualTrigger) {
        const freshSource = await this.prisma.ztteam_crawl_sources.findUnique({
          where: { id: source.id },
          select: { enabled: true },
        });
        if (!freshSource || !freshSource.enabled) {
          this.logger.log(`Nguồn #${source.id} đã bị tắt. Dừng chu trình cào ngay lập tức.`);
          break;
        }
      }

      try {
        const history = await this.prisma.ztteam_crawl_history.findUnique({
          where: { source_id_url: { source_id: source.id, url } },
        });

        if (history && (history.status === 'SUCCESS' || history.status.startsWith('SKIPPED') || history.status === 'FAILED')) {
          continue;
        }

        // Bỏ qua nếu URL này đã được cào bởi bất kỳ nguồn nào khác trên cùng website đích
        const alreadyCrawledSameSite = await this.prisma.ztteam_crawl_history.findFirst({
          where: {
            url,
            status: 'SUCCESS',
            source: { target_site_id: source.target_site_id }
          }
        });

        if (alreadyCrawledSameSite) {
          this.logger.log(`[BỎ QUA TRÙNG NGUỒN] URL ${url} đã được xử lý bởi nguồn #${alreadyCrawledSameSite.source_id}. Bỏ qua để tránh bài viết bị gán trùng giữa các Fanpage.`);
          await this.prisma.ztteam_crawl_history.upsert({
            where: { source_id_url: { source_id: source.id, url } },
            create: { source_id: source.id, url, status: 'SKIPPED_DUPLICATE_SITE' },
            update: { status: 'SKIPPED_DUPLICATE_SITE' },
          });
          continue;
        }

        const result = await this.crawlerService.ztteam_crawlAndPublishStory({
          sourceId: source.id,
          sourceUrl: url,
          targetSiteId: source.target_site_id,
          sourceCategory: source.source_category,
          keepContentImages,
        });

        await this.prisma.ztteam_crawl_history.upsert({
          where: { source_id_url: { source_id: source.id, url } },
          create: { source_id: source.id, url, title: result.title, status: 'SUCCESS' },
          update: { title: result.title, status: 'SUCCESS' },
        });

        this.logger.log(`Đã xử lý bài viết thành công: "${result.title}" -> WP: ${result.wpPostUrl} | Fanpage Ready: ${result.imageId || 'N/A'}`);
        processedCount++;
        attemptCount++;
      } catch (err: any) {
        const isConditionUnmet =
          err.message?.includes('Không phải bài viết hợp lệ') ||
          err.message?.includes('Nội dung không đạt tiêu chuẩn bài viết') ||
          err.message?.includes('tin tức') ||
          err.message?.includes('thời sự') ||
          err.message?.includes('tai nạn') ||
          err.message?.includes('mất tích') ||
          err.message?.includes('cáo phó') ||
          err.message?.includes('y tế') ||
          err.message?.includes('thể thao') ||
          err.message?.includes('không phải câu chuyện') ||
          err.message?.includes('thiếu đặc trưng câu chuyện') ||
          err.message?.includes('thiếu yếu tố nhân vật') ||
          err.message?.includes('[KHÔNG ĐỦ ĐIỀU KIỆN]');

        if (isConditionUnmet) {
          const isNews =
            err.message?.includes('tin tức') ||
            err.message?.includes('thời sự') ||
            err.message?.includes('tai nạn') ||
            err.message?.includes('mất tích') ||
            err.message?.includes('cáo phó') ||
            err.message?.includes('y tế') ||
            err.message?.includes('thể thao') ||
            err.message?.includes('không phải câu chuyện') ||
            err.message?.includes('thiếu đặc trưng câu chuyện');
          const skipStatus = isNews ? 'SKIPPED_NOT_STORY' : 'SKIPPED_NOT_ARTICLE';
          this.logger.log(`[TỰ ĐỘNG BỎ QUA - KHÔNG PHẢI STORY] Bỏ qua URL tin tức/không hợp lệ: ${url} (${err.message})`);
          try {
            await this.prisma.ztteam_crawl_history.upsert({
              where: { source_id_url: { source_id: source.id, url } },
              create: { source_id: source.id, url, status: skipStatus },
              update: { status: skipStatus },
            });
          } catch (e) {}
          // Tiếp tục bài viết tiếp theo trong danh sách urlsToFetch đã thu thập
          continue;
        }

        attemptCount++;
        this.logger.error(`Lỗi khi xử lý URL ${url}: ${err.message}`);

        let sourceDomain = 'Không rõ';
        try {
          sourceDomain = new URL(source.source_url).hostname;
        } catch (e) {
          sourceDomain = source.source_url;
        }

        let targetWpSite = source.target_site?.wp_url || 'Không rõ';
        let memberEmail = 'N/A';
        if (source.target_site?.owner_user_id) {
          const u = await this.prisma.ztteam_users.findUnique({
            where: { id: source.target_site.owner_user_id },
            select: { email: true },
          });
          if (u) memberEmail = u.email;
        }

        let failStep = 'Xử lý luồng cào bài viết tự động';
        const extractedError = ztteam_extractErrorMessage(err);
        const em = extractedError.toLowerCase();
        if (em.includes('không thể lấy nội dung') || em.includes('fetch') || em.includes('không phải bài viết')) {
          failStep = 'Bước 1/4: Thu thập và kiểm duyệt nội dung bài viết từ website nguồn';
        } else if (em.includes('ảnh gốc') || em.includes('tải ảnh') || em.includes('image')) {
          failStep = 'Bước 2/4: Tải và xử lý ảnh đại diện từ bài viết';
        } else if (em.includes('wordpress') || em.includes('featured media') || em.includes('tải ảnh lên wp')) {
          failStep = 'Bước 3/4: Đăng bài viết & Featured Media lên Website WordPress đích';
        } else if (em.includes('fanpage') || em.includes('facebook')) {
          failStep = 'Bước 4/4: Chuẩn bị nội dung bài đăng Fanpage Facebook';
        }

        const alertText = this.telegramService.ztteam_formatAlert({
          systemName: `Auto-Crawler (${sourceDomain})`,
          targetSite: targetWpSite,
          sourceUrl: url,
          step: failStep,
          rawError: extractedError,
          nextAction: 'Hệ thống đã tự động BỎ QUA bài viết này để tiếp tục cào các bài tiếp theo, không lặp lại.',
          memberEmail,
        });

        this.telegramService.ztteam_sendMessage(alertText).catch(() => {});

        try {
          await this.prisma.ztteam_crawl_history.upsert({
            where: { source_id_url: { source_id: source.id, url } },
            create: { source_id: source.id, url, status: 'SKIPPED_FAILED' },
            update: { status: 'SKIPPED_FAILED' },
          });
        } catch (e) {}

        const isAuthOrForbidden =
          err.message?.toLowerCase().includes('forbidden') ||
          err.message?.toLowerCase().includes('401') ||
          err.message?.toLowerCase().includes('unauthorized') ||
          err.message?.toLowerCase().includes('status is forbidden');
        if (isAuthOrForbidden) {
          this.logger.error(`Circuit breaker triggered: WordPress auth error. Aborting remaining URLs.`);
          break;
        }
      }
    }

    return {
      processedCount,
      freshFoundCount: urlsToFetch.length,
      scannedPagesCount,
    };
  }

  /** Update SYNC_CHECK record to mark the last time we checked this source */
  private async ztteam_markSourceSyncTime(sourceId: string): Promise<void> {
    try {
      const syncUrl = 'SYNC_CHECK';
      await this.prisma.ztteam_crawl_history.deleteMany({
        where: { source_id: sourceId, url: syncUrl }
      });
      await this.prisma.ztteam_crawl_history.create({
        data: { source_id: sourceId, url: syncUrl, status: 'SYNC' }
      });
    } catch (e: any) {
      this.logger.warn(`Could not update SYNC_CHECK for source ${sourceId}: ${e.message}`);
    }
  }
}
