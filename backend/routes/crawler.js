// Tuyến API quản trị trình thu thập văn bản pháp luật và phân hệ Quản lý lần quét:
// xem trạng thái tiến trình, kích hoạt quét thủ công, tra cứu lịch sử lần quét, so sánh phiên bản, kiểm duyệt đề xuất và thử lại mục lỗi.

const express = require('express');
const router = express.Router();
const db = require('../config/db');
const { runCrawler, getCrawlerRunningState } = require('../utils/crawler');
const { requireAdmin } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const logger = require('../utils/logger');
const { CRAWLER_SETTING_KEY, ACTIONS } = require('../utils/constants');
const { isVietnamesePhysicalSchema } = require('../services/repository-shared');
const {
  getCrawlerStatistics,
  listScanRuns,
  getScanRunDetail,
  listScanRunResults,
  getScanResultDetail,
  getScanRunLogs,
  reviewScanResult,
  retryFailedScanResults,
} = require('../services/crawler-scan-service');

function handleServiceError(res, err, fallbackMessage) {
  if (err && err.message === 'CRAWLER_BUSY') {
    return res.status(409).json({
      code: 'CRAWLER_BUSY',
      error: 'Quá trình đồng bộ dữ liệu pháp lý đang được thực hiện. Vui lòng đợi hoàn tất.',
    });
  }
  if (err && Number.isFinite(err.statusCode)) {
    return res.status(err.statusCode).json({
      code: err.code || 'SCAN_SERVICE_ERROR',
      error: err.message || fallbackMessage,
    });
  }
  logger.error(fallbackMessage, err);
  return res.status(500).json({ error: fallbackMessage });
}

// 1. GET /api/crawler/settings — xem chế độ vận hành (thủ công theo yêu cầu) và trạng thái tiến trình hiện tại (Admin)
router.get('/settings', requireAdmin, async (req, res) => {
  try {
    return res.json({
      success: true,
      mode: 'manual_only',
      autoCrawlEnabled: false,
      isRunning: getCrawlerRunningState(),
    });
  } catch (err) {
    logger.error('Lỗi khi lấy cấu hình crawler:', err);
    return res.status(500).json({ error: 'Không thể lấy cấu hình từ cơ sở dữ liệu.' });
  }
});

// 2. POST /api/crawler/settings — lưu cấu hình trạng thái đồng bộ vào bảng cài đặt hệ thống (Admin)
router.post('/settings', requireAdmin, async (req, res) => {
  const { enabled } = req.body;

  if (typeof enabled !== 'boolean') {
    return res
      .status(400)
      .json({ error: 'Dữ liệu enabled không hợp lệ. Phải là true hoặc false.' });
  }

  try {
    const val = enabled ? 'true' : 'false';
    const useViSchema = await isVietnamesePhysicalSchema(db);
    if (useViSchema) {
      await db.query(
        `INSERT INTO cai_dat_he_thong (khoa, gia_tri)
         VALUES ($1, $2)
         ON CONFLICT (khoa) DO UPDATE SET gia_tri = EXCLUDED.gia_tri`,
        [CRAWLER_SETTING_KEY, val]
      );
    } else {
      await db.query(
        `INSERT INTO system_settings (key, value)
         VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [CRAWLER_SETTING_KEY, val]
      );
    }

    await logAudit(req.user.id, ACTIONS.UPDATE_CRAWLER_SETTINGS, req, {
      auto_crawl_enabled: enabled,
    }).catch(() => {});

    return res.json({
      success: true,
      message: `Đã ${enabled ? 'BẬT' : 'TẮT'} tính năng tự động cập nhật văn bản pháp lý định kỳ.`,
    });
  } catch (err) {
    logger.error('Lỗi khi cập nhật cấu hình crawler:', err);
    return res.status(500).json({ error: 'Không thể lưu cấu hình mới.' });
  }
});

// 3. POST /api/crawler/run — kích hoạt chạy trình thu thập và đồng bộ văn bản thủ công ngay lập tức (Admin)
router.post('/run', requireAdmin, async (req, res) => {
  if (getCrawlerRunningState()) {
    return res.status(409).json({
      code: 'CRAWLER_BUSY',
      error:
        'Hệ thống đang thực hiện một tiến trình đồng bộ dữ liệu pháp lý khác. Vui lòng đợi hoàn tất!',
    });
  }

  try {
    logger.info(`[Admin Manual Trigger] Admin ${req.user.fullName} kích hoạt cập nhật thủ công.`);

    const result = await runCrawler(req.user.id, { triggerType: 'MANUAL' });
    const sec = (result.durationMs / 1000).toFixed(2);

    await logAudit(req.user.id, ACTIONS.TRIGGER_MANUAL_CRAWL, req, {
      scanRunId: result.scanRunId || null,
      scanCode: result.scanCode || null,
      createdCount: result.createdCount,
      updatedCount: result.updatedCount,
      expiredUpdatedCount: result.expiredUpdatedCount,
      protectedVerifiedCount: result.protectedVerifiedCount || 0,
    }).catch(() => {});

    return res.json({
      success: true,
      ...result,
      stats: result,
      message: `Hoàn tất phiên quét ${result.scanCode ? `${result.scanCode} ` : ''}(${result.totalSitemapUrls} liên kết, ${result.totalMainDocs} văn bản gốc) trong ${sec} giây: Văn bản mới chờ duyệt ${result.createdCount}, Đề xuất cập nhật ${result.updatedCount}, Cảnh báo hết hiệu lực ${result.expiredUpdatedCount || 0}, Không đổi ${result.skippedExistingCount}.`,
    });
  } catch (err) {
    return handleServiceError(
      res,
      err,
      'Không thể hoàn tất quá trình đồng bộ dữ liệu pháp lý. Vui lòng thử lại sau.'
    );
  }
});

// 4. GET /api/crawler/history — xem 100 bản ghi lịch sử cập nhật văn bản gần nhất (Admin)
router.get('/history', requireAdmin, async (req, res) => {
  try {
    const historyRes = await db.query(`
      SELECT h.id, h.law_id, h.action, h.updated_at, h.description, u.full_name as updated_by_name
      FROM law_update_history h
      LEFT JOIN users u ON h.updated_by = u.id
      ORDER BY h.updated_at DESC
      LIMIT 100
    `);

    return res.json({
      success: true,
      history: historyRes.rows,
    });
  } catch (err) {
    logger.error('Lỗi lấy lịch sử cập nhật:', err);
    return res.status(500).json({ error: 'Không thể lấy danh sách lịch sử cập nhật.' });
  }
});

// 5. GET /api/crawler/statistics — thống kê tổng quan các lần quét (KPI cards)
router.get('/statistics', requireAdmin, async (req, res) => {
  try {
    const stats = await getCrawlerStatistics(db);
    return res.json({
      success: true,
      isRunning: getCrawlerRunningState(),
      statistics: stats,
    });
  } catch (err) {
    return handleServiceError(res, err, 'Không thể tải số liệu thống kê lần quét.');
  }
});

// 6. GET /api/crawler/runs — danh sách lịch sử các lần quét có lọc và phân trang
router.get('/runs', requireAdmin, async (req, res) => {
  try {
    const data = await listScanRuns(db, {
      page: req.query.page,
      limit: req.query.limit,
      status: req.query.status,
      triggerType: req.query.triggerType,
      source: req.query.source,
      actor: req.query.actor,
      fromDate: req.query.fromDate,
      toDate: req.query.toDate,
      search: req.query.search,
    });
    return res.json({
      success: true,
      isRunning: getCrawlerRunningState(),
      ...data,
    });
  } catch (err) {
    return handleServiceError(res, err, 'Không thể tải danh sách các lần quét.');
  }
});

// 7. GET /api/crawler/runs/:id — chi tiết tổng quan một lần quét
router.get('/runs/:id', requireAdmin, async (req, res) => {
  try {
    const run = await getScanRunDetail(db, req.params.id);
    return res.json({
      success: true,
      run,
    });
  } catch (err) {
    return handleServiceError(res, err, 'Không thể tải chi tiết lần quét.');
  }
});

// 8. GET /api/crawler/runs/:id/results — danh sách kết quả văn bản của lần quét (không tải snapshot lớn)
router.get('/runs/:id/results', requireAdmin, async (req, res) => {
  try {
    const data = await listScanRunResults(db, req.params.id, {
      page: req.query.page,
      limit: req.query.limit,
      group: req.query.group,
      resultType: req.query.resultType,
      reviewStatus: req.query.reviewStatus,
      search: req.query.search,
    });
    return res.json({
      success: true,
      ...data,
    });
  } catch (err) {
    return handleServiceError(res, err, 'Không thể tải danh sách văn bản của lần quét.');
  }
});

// 9. GET /api/crawler/runs/:id/results/:resultId — chi tiết 1 kết quả kèm snapshot và diff trước/sau
router.get('/runs/:id/results/:resultId', requireAdmin, async (req, res) => {
  try {
    const detail = await getScanResultDetail(db, req.params.id, req.params.resultId);
    return res.json({
      success: true,
      result: detail,
    });
  } catch (err) {
    return handleServiceError(res, err, 'Không thể tải chi tiết so sánh phiên bản văn bản.');
  }
});

// 10. POST /api/crawler/runs/:id/results/:resultId/review — phê duyệt hoặc từ chối thay đổi pháp lý
router.post('/runs/:id/results/:resultId/review', requireAdmin, async (req, res) => {
  try {
    const { action, note } = req.body || {};
    const updated = await reviewScanResult(db, {
      runId: req.params.id,
      resultId: req.params.resultId,
      action,
      note,
      reviewerId: req.user.id,
      req,
    });

    const isApproved = String(action || '').toUpperCase() === 'APPROVE';
    return res.json({
      success: true,
      result: updated,
      message: isApproved
        ? 'Đã phê duyệt đề xuất và cập nhật dữ liệu văn bản pháp lý chính thức.'
        : 'Đã từ chối đề xuất thay đổi và lưu lý do vào hồ sơ kiểm duyệt.',
    });
  } catch (err) {
    return handleServiceError(res, err, 'Không thể thực hiện thao tác kiểm duyệt đề xuất.');
  }
});

// 11. GET /api/crawler/runs/:id/logs — nhật ký từng bước và danh sách lỗi của lần quét
router.get('/runs/:id/logs', requireAdmin, async (req, res) => {
  try {
    const logs = await getScanRunLogs(db, req.params.id);
    return res.json({
      success: true,
      ...logs,
    });
  } catch (err) {
    return handleServiceError(res, err, 'Không thể tải nhật ký chi tiết của lần quét.');
  }
});

// 12. POST /api/crawler/runs/:id/retry — thử lại các văn bản lỗi (tạo lần quét RETRY mới, giữ nguyên lịch sử cũ)
router.post('/runs/:id/retry', requireAdmin, async (req, res) => {
  if (getCrawlerRunningState()) {
    return res.status(409).json({
      code: 'CRAWLER_BUSY',
      error:
        'Hệ thống đang thực hiện một tiến trình đồng bộ dữ liệu pháp lý khác. Vui lòng đợi hoàn tất!',
    });
  }

  try {
    const resultIds = Array.isArray(req.body?.resultIds) ? req.body.resultIds : null;
    const retryStats = await retryFailedScanResults(db, {
      runId: req.params.id,
      userId: req.user.id,
      resultIds,
      runCrawlerFn: runCrawler,
      req,
    });

    return res.json({
      success: true,
      ...retryStats,
      message: `Đã tạo phiên quét thử lại ${retryStats.scanCode || ''} cho ${retryStats.totalMainDocs} văn bản lỗi (lỗi còn lại: ${retryStats.errorCount}).`,
    });
  } catch (err) {
    return handleServiceError(res, err, 'Không thể thực hiện thử lại các văn bản lỗi.');
  }
});

module.exports = router;
