// Dịch vụ Quản lý lần quét Crawler theo Phương án C:
// - Lưu trữ phiên quét độc lập (lich_su_lan_quet) và kết quả từng văn bản (ket_qua_lan_quet).
// - Tự động cập nhật metadata kỹ thuật an toàn (lưu dấu vết trước/sau), bắt buộc kiểm duyệt mọi thay đổi pháp lý.
// - Bảo toàn dữ liệu đã xác minh (da_xac_minh), so sánh phiên bản điều khoản tiếng Việt, chống xung đột duyệt và thử lại an toàn.

const crypto = require('crypto');
const defaultDb = require('../config/db');
const logger = require('../utils/logger');
const { ACTIONS } = require('../utils/constants');
const { logAudit } = require('../utils/audit');
const { ensureCrawlerScanSchema, recoverStaleRunningScans } = require('./crawler-scan-schema');
const { syncCrawlerEvents } = require('./crawler-sync-service');
const { taoThongBaoPhapLy } = require('./thong-bao-phap-ly-service');
const { invalidateRuleCache } = require('./rule-cache');

const SCAN_STATUS = {
  RUNNING: 'RUNNING',
  COMPLETED: 'COMPLETED',
  PARTIAL: 'PARTIAL',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
};

const SCAN_TRIGGER = {
  MANUAL: 'MANUAL',
  SCHEDULED: 'SCHEDULED',
  RETRY: 'RETRY',
};

const RESULT_TYPE = {
  NEW: 'NEW',
  UNCHANGED: 'UNCHANGED',
  METADATA_CHANGED: 'METADATA_CHANGED',
  CONTENT_CHANGED: 'CONTENT_CHANGED',
  STATUS_CHANGED: 'STATUS_CHANGED',
  FETCH_FAILED: 'FETCH_FAILED',
  PARSE_FAILED: 'PARSE_FAILED',
  SOURCE_MISSING: 'SOURCE_MISSING',
};

const REVIEW_STATUS = {
  NOT_REQUIRED: 'NOT_REQUIRED',
  PENDING_REVIEW: 'PENDING_REVIEW',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
};

const MAX_SNAPSHOT_BYTES = 420 * 1024;
const SCAN_ADVISORY_LOCK_ID = 849201;
const activeRetryRunIds = new Set();

function createHttpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function normalizeText(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function normalizeMultilineText(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

function normalizeDateStr(value) {
  if (!value) return '';
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    return raw.slice(0, 10);
  }
  const dmy = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  return raw;
}

function normalizeSourceUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (parsed.pathname.length > 1) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '');
    }
    const entries = [...parsed.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b));
    parsed.search = '';
    for (const [k, v] of entries) {
      parsed.searchParams.append(k, v);
    }
    return parsed.toString();
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '');
  }
}

function normalizeClauses(dieuKhoang) {
  let arr = dieuKhoang;
  if (typeof arr === 'string') {
    try {
      arr = JSON.parse(arr);
    } catch {
      arr = arr.trim() ? [{ tieu_de: 'Nội dung', noi_dung: arr }] : [];
    }
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item, index) => {
      if (typeof item === 'string') {
        const cleaned = normalizeMultilineText(item);
        return cleaned ? { tieu_de: `Mục ${index + 1}`, noi_dung: cleaned } : null;
      }
      if (item && typeof item === 'object') {
        const tieuDe = normalizeText(item.tieu_de || item.title || `Mục ${index + 1}`);
        const noiDung = normalizeMultilineText(item.noi_dung || item.content || item.mo_ta || '');
        if (!tieuDe && !noiDung) return null;
        return { tieu_de: tieuDe, noi_dung: noiDung };
      }
      return null;
    })
    .filter(Boolean);
}

function isExpiredStatus(status, hieuluc) {
  const st = normalizeText(status).toLowerCase();
  const hl = normalizeText(hieuluc).toLowerCase();
  if (['expired', 'het_hieu_luc', ' hết hiệu lực'].includes(st)) return true;
  if (hl.includes('hết hiệu lực')) return true;
  return false;
}

function normalizeEffectiveStatusCode(status, hieuluc) {
  return isExpiredStatus(status, hieuluc) ? 'het_hieu_luc' : 'con_hieu_luc';
}

function computeCanonicalLawHash(record = {}) {
  const clauses = normalizeClauses(record.dieu_khoang);
  const canonical = {
    so: normalizeText(record.so).toUpperCase(),
    ten: normalizeText(record.ten),
    type: normalizeText(record.type || record.loai).toLowerCase(),
    year: record.year ? Number(record.year) : null,
    issuing_agency: normalizeText(record.issuing_agency || record.co_quan_ban_hanh),
    issued_date: normalizeDateStr(record.issued_date || record.ngay_ban_hanh),
    effective_date: normalizeDateStr(record.effective_date || record.ngay_hieu_luc),
    status: normalizeEffectiveStatusCode(
      record.status || record.trang_thai,
      record.hieuluc || record.hieu_luc
    ),
    hieuluc: normalizeText(record.hieuluc || record.hieu_luc),
    dieu_khoang: clauses,
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function buildBoundedSnapshot(record = {}, extra = {}) {
  if (!record) return null;
  const clauses = normalizeClauses(record.dieu_khoang);
  const base = {
    id: record.id || null,
    so: normalizeText(record.so) || null,
    ten: normalizeText(record.ten || record.docTitle) || null,
    type: normalizeText(record.type || record.loai) || 'khac',
    year: record.year ? Number(record.year) : new Date().getFullYear(),
    sort_date: normalizeDateStr(record.sort_date || record.ngay_sap_xep) || null,
    issuing_agency: normalizeText(record.issuing_agency || record.co_quan_ban_hanh) || null,
    issued_date: normalizeDateStr(record.issued_date || record.ngay_ban_hanh) || null,
    effective_date: normalizeDateStr(record.effective_date || record.ngay_hieu_luc) || null,
    hieuluc:
      normalizeText(record.hieuluc || record.hieu_luc) ||
      (record.isExpired ? 'Hết hiệu lực' : 'Đang có hiệu lực'),
    status: normalizeEffectiveStatusCode(
      record.status || record.trang_thai || (record.isExpired ? 'het_hieu_luc' : 'con_hieu_luc'),
      record.hieuluc || record.hieu_luc
    ),
    mo_ta: normalizeText(record.mo_ta) || null,
    link: normalizeText(record.link || record.mainUrl) || null,
    last_crawled_mod:
      extra.last_crawled_mod !== undefined
        ? extra.last_crawled_mod
        : record.last_crawled_mod || null,
    so_trang_con:
      extra.subpage_count !== undefined
        ? Number(extra.subpage_count)
        : Array.isArray(extra.subpage_urls)
          ? extra.subpage_urls.length
          : undefined,
    dieu_khoang: clauses,
    da_rut_gon_dung_luong: false,
  };

  const serialized = JSON.stringify(base);
  if (Buffer.byteLength(serialized, 'utf8') <= MAX_SNAPSHOT_BYTES) {
    return base;
  }

  let runningBytes = 2048;
  const trimmedClauses = [];
  for (const clause of clauses) {
    const entryJson = JSON.stringify(clause);
    const entryBytes = Buffer.byteLength(entryJson, 'utf8');
    if (runningBytes + entryBytes <= MAX_SNAPSHOT_BYTES) {
      trimmedClauses.push(clause);
      runningBytes += entryBytes;
    } else {
      const remainingChars = Math.max(200, Math.floor((MAX_SNAPSHOT_BYTES - runningBytes) / 3));
      trimmedClauses.push({
        tieu_de: clause.tieu_de,
        noi_dung: `${String(clause.noi_dung || '').slice(0, remainingChars)}\n[...Đã rút gọn snapshot để bảo vệ bộ nhớ...]`,
      });
      break;
    }
  }

  return {
    ...base,
    dieu_khoang: trimmedClauses,
    tong_so_dieu_khoan_goc: clauses.length,
    da_rut_gon_dung_luong: true,
  };
}

/**
 * Phân tích thay đổi văn bản theo Phương án C:
 * - Tách riêng metadata kỹ thuật an toàn và thay đổi có ý nghĩa pháp lý (metadata pháp lý, nội dung, hiệu lực).
 * - Hỗ trợ 3 cờ boolean độc lập để một văn bản vừa đổi metadata vừa đổi nội dung xuất hiện đầy đủ ở các nhóm.
 */
function analyzeDocumentChanges(
  existingRecord,
  docData,
  { lastmod = null, subpageUrls = [], latestPendingHash = null } = {}
) {
  const subpageCount = Array.isArray(subpageUrls) ? subpageUrls.length : 0;

  if (!existingRecord) {
    const sau = buildBoundedSnapshot(docData, {
      last_crawled_mod: lastmod,
      subpage_count: subpageCount,
    });
    const hashMoi = computeCanonicalLawHash(sau);
    return {
      loaiKetQua: RESULT_TYPE.NEW,
      coThayDoiThongTin: false,
      coThayDoiNoiDung: false,
      coThayDoiHieuLuc: false,
      trangThaiDuyet: REVIEW_STATUS.PENDING_REVIEW,
      autoUpdateTechnicalOnly: false,
      hashCu: null,
      hashMoi,
      thayDoiThongTin: {},
      duLieuSnapshot: { truoc: null, sau },
      tomTatThayDoi: `Phát hiện văn bản mới từ nguồn thu thập (${sau.dieu_khoang.length} điều khoản/phụ lục), chờ Quản trị viên kiểm duyệt.`,
    };
  }

  const truoc = buildBoundedSnapshot(existingRecord);
  const hashCu = computeCanonicalLawHash(truoc);

  // 1. Kiểm tra thay đổi hiệu lực
  const prevExpired = isExpiredStatus(existingRecord.status, existingRecord.hieuluc);
  const nextExpired =
    Boolean(docData.isExpired) || isExpiredStatus(docData.status, docData.hieuluc);
  const prevHieuLucNorm = normalizeText(existingRecord.hieuluc);
  const nextHieuLucNorm = docData.isExpired
    ? 'Hết hiệu lực'
    : normalizeText(docData.hieuluc || existingRecord.hieuluc);
  const explicitHieuLucChanged =
    Boolean(docData.explicit_hieuluc) &&
    prevHieuLucNorm &&
    nextHieuLucNorm &&
    prevHieuLucNorm.toLowerCase() !== nextHieuLucNorm.toLowerCase();
  const coThayDoiHieuLuc = prevExpired !== nextExpired || explicitHieuLucChanged;

  // 2. Kiểm tra thay đổi nội dung điều khoản / phụ lục
  // Khi trang nguồn chỉ báo hết hiệu lực và không quét lại điều khoản con, bảo toàn điều khoản cũ trong bản đề xuất
  const existingClauses = normalizeClauses(existingRecord.dieu_khoang);
  const scrapedClauses = docData.isExpired
    ? existingClauses
    : normalizeClauses(docData.dieu_khoang);
  const coThayDoiNoiDung =
    !docData.isExpired && JSON.stringify(existingClauses) !== JSON.stringify(scrapedClauses);

  // 3. Kiểm tra thay đổi metadata pháp lý (cần kiểm duyệt) vs metadata kỹ thuật (tự động cập nhật an toàn)
  const legalBefore = {};
  const legalAfter = {};

  const nextTen = normalizeText(docData.ten || docData.docTitle);
  if (nextTen && nextTen !== normalizeText(existingRecord.ten)) {
    legalBefore.ten = normalizeText(existingRecord.ten) || null;
    legalAfter.ten = nextTen;
  }

  const nextSo = normalizeText(docData.so);
  if (nextSo && nextSo.toUpperCase() !== normalizeText(existingRecord.so).toUpperCase()) {
    legalBefore.so = normalizeText(existingRecord.so) || null;
    legalAfter.so = nextSo;
  }

  if (docData.year && existingRecord.year && Number(docData.year) !== Number(existingRecord.year)) {
    legalBefore.year = Number(existingRecord.year);
    legalAfter.year = Number(docData.year);
  }

  const nextAgency = normalizeText(docData.issuing_agency);
  const prevAgency = normalizeText(existingRecord.issuing_agency);
  if (nextAgency && prevAgency && nextAgency.toLowerCase() !== prevAgency.toLowerCase()) {
    legalBefore.issuing_agency = prevAgency;
    legalAfter.issuing_agency = nextAgency;
  } else if (nextAgency && !prevAgency && docData.explicit_issuing_agency) {
    legalBefore.issuing_agency = null;
    legalAfter.issuing_agency = nextAgency;
  }

  const nextIssuedDate = normalizeDateStr(docData.issued_date);
  const prevIssuedDate = normalizeDateStr(existingRecord.issued_date);
  if (nextIssuedDate && nextIssuedDate !== prevIssuedDate) {
    legalBefore.issued_date = prevIssuedDate || null;
    legalAfter.issued_date = nextIssuedDate;
  }

  const nextEffectiveDate = normalizeDateStr(docData.effective_date);
  const prevEffectiveDate = normalizeDateStr(existingRecord.effective_date);
  if (nextEffectiveDate && nextEffectiveDate !== prevEffectiveDate) {
    legalBefore.effective_date = prevEffectiveDate || null;
    legalAfter.effective_date = nextEffectiveDate;
  }

  const hasLegalMetadataChange = Object.keys(legalAfter).length > 0;

  // Metadata kỹ thuật an toàn
  const techBefore = {};
  const techAfter = {};
  if (lastmod && normalizeText(existingRecord.last_crawled_mod) !== normalizeText(lastmod)) {
    techBefore.last_crawled_mod = existingRecord.last_crawled_mod || null;
    techAfter.last_crawled_mod = lastmod;
  }
  const incomingUrl = normalizeText(docData.link || docData.mainUrl);
  const existingUrl = normalizeText(existingRecord.link);
  if (
    incomingUrl &&
    existingUrl &&
    normalizeSourceUrl(incomingUrl) !== normalizeSourceUrl(existingUrl)
  ) {
    techBefore.url_nguon = existingUrl;
    techAfter.url_nguon = incomingUrl;
  } else if (incomingUrl && !existingUrl) {
    techBefore.url_nguon = null;
    techAfter.url_nguon = incomingUrl;
  }
  const hasTechMetadataChange = Object.keys(techAfter).length > 0;

  // Xây dựng bản đề xuất sau khi gộp các trường thay đổi (giữ nguyên các trường pháp lý không đổi)
  const proposedRecord = {
    ...existingRecord,
    so: legalAfter.so || existingRecord.so || docData.so,
    ten: legalAfter.ten || existingRecord.ten || nextTen,
    type: existingRecord.type || docData.type || 'khac',
    year: legalAfter.year || existingRecord.year || docData.year,
    issuing_agency:
      legalAfter.issuing_agency || existingRecord.issuing_agency || docData.issuing_agency || null,
    issued_date: legalAfter.issued_date || prevIssuedDate || null,
    effective_date: legalAfter.effective_date || prevEffectiveDate || null,
    status: nextExpired ? 'het_hieu_luc' : 'con_hieu_luc',
    hieuluc: nextExpired
      ? 'Hết hiệu lực'
      : coThayDoiHieuLuc
        ? nextHieuLucNorm
        : existingRecord.hieuluc || 'Đang có hiệu lực',
    mo_ta: docData.isExpired
      ? existingRecord.mo_ta
      : normalizeText(docData.mo_ta) || existingRecord.mo_ta,
    link: incomingUrl || existingRecord.link,
    last_crawled_mod: lastmod || existingRecord.last_crawled_mod || null,
    dieu_khoang: scrapedClauses,
  };

  const sau = buildBoundedSnapshot(proposedRecord, {
    last_crawled_mod: lastmod || existingRecord.last_crawled_mod || null,
    subpage_count: subpageCount,
  });
  const hashMoi = computeCanonicalLawHash(sau);

  const hasAnyLegalChange = hasLegalMetadataChange || coThayDoiNoiDung || coThayDoiHieuLuc;

  // Chống tạo đề xuất trùng lặp giữa 2 lần chạy liên tiếp khi phiên bản chờ duyệt đã có cùng hash_moi
  if (hasAnyLegalChange && latestPendingHash && latestPendingHash === hashMoi) {
    if (hasTechMetadataChange) {
      return {
        loaiKetQua: RESULT_TYPE.METADATA_CHANGED,
        coThayDoiThongTin: true,
        coThayDoiNoiDung: false,
        coThayDoiHieuLuc: false,
        trangThaiDuyet: REVIEW_STATUS.NOT_REQUIRED,
        autoUpdateTechnicalOnly: true,
        hashCu,
        hashMoi,
        thayDoiThongTin: {
          pham_vi: 'ky_thuat_an_toan',
          tu_dong_cap_nhat: true,
          truoc: techBefore,
          sau: techAfter,
        },
        duLieuSnapshot: null,
        tomTatThayDoi:
          'Cập nhật tự động dấu thời gian kỹ thuật; nội dung thay đổi pháp lý đã có trong đề xuất chờ duyệt trước đó.',
      };
    }

    return {
      loaiKetQua: RESULT_TYPE.UNCHANGED,
      coThayDoiThongTin: false,
      coThayDoiNoiDung: false,
      coThayDoiHieuLuc: false,
      trangThaiDuyet: REVIEW_STATUS.NOT_REQUIRED,
      autoUpdateTechnicalOnly: false,
      hashCu,
      hashMoi,
      thayDoiThongTin: {},
      duLieuSnapshot: null,
      tomTatThayDoi:
        'Không phát sinh thay đổi mới so với phiên bản đã thu thập đang chờ kiểm duyệt.',
    };
  }

  if (!hasAnyLegalChange && !hasTechMetadataChange) {
    return {
      loaiKetQua: RESULT_TYPE.UNCHANGED,
      coThayDoiThongTin: false,
      coThayDoiNoiDung: false,
      coThayDoiHieuLuc: false,
      trangThaiDuyet: REVIEW_STATUS.NOT_REQUIRED,
      autoUpdateTechnicalOnly: false,
      hashCu,
      hashMoi: hashCu,
      thayDoiThongTin: {},
      duLieuSnapshot: null,
      tomTatThayDoi: 'Nội dung và thông tin văn bản không thay đổi so với cơ sở dữ liệu.',
    };
  }

  if (!hasAnyLegalChange && hasTechMetadataChange) {
    return {
      loaiKetQua: RESULT_TYPE.METADATA_CHANGED,
      coThayDoiThongTin: true,
      coThayDoiNoiDung: false,
      coThayDoiHieuLuc: false,
      trangThaiDuyet: REVIEW_STATUS.NOT_REQUIRED,
      autoUpdateTechnicalOnly: true,
      hashCu,
      hashMoi: hashCu,
      thayDoiThongTin: {
        pham_vi: 'ky_thuat_an_toan',
        tu_dong_cap_nhat: true,
        truoc: techBefore,
        sau: techAfter,
      },
      duLieuSnapshot: null,
      tomTatThayDoi:
        'Tự động cập nhật thông tin kỹ thuật an toàn (mốc nguồn / đường dẫn truy xuất).',
    };
  }

  const coThayDoiThongTin = hasLegalMetadataChange;
  let loaiKetQua = RESULT_TYPE.METADATA_CHANGED;
  if (coThayDoiHieuLuc && !coThayDoiNoiDung) {
    loaiKetQua = RESULT_TYPE.STATUS_CHANGED;
  } else if (coThayDoiNoiDung) {
    loaiKetQua = RESULT_TYPE.CONTENT_CHANGED;
  }

  const summaryParts = [];
  if (coThayDoiThongTin) {
    summaryParts.push(`thay đổi thông tin pháp lý (${Object.keys(legalAfter).join(', ')})`);
  }
  if (coThayDoiNoiDung) {
    summaryParts.push(
      `thay đổi nội dung điều khoản/phụ lục (${existingClauses.length} -> ${scrapedClauses.length} mục)`
    );
  }
  if (coThayDoiHieuLuc) {
    summaryParts.push(
      `thay đổi tình trạng hiệu lực (${truoc.hieuluc || truoc.status} -> ${sau.hieuluc || sau.status})`
    );
  }

  return {
    loaiKetQua,
    coThayDoiThongTin,
    coThayDoiNoiDung,
    coThayDoiHieuLuc,
    trangThaiDuyet: REVIEW_STATUS.PENDING_REVIEW,
    autoUpdateTechnicalOnly: hasTechMetadataChange,
    hashCu,
    hashMoi,
    thayDoiThongTin:
      hasLegalMetadataChange || hasTechMetadataChange
        ? {
            pham_vi: hasLegalMetadataChange ? 'phap_ly_can_duyet' : 'ky_thuat_an_toan',
            tu_dong_cap_nhat: false,
            truoc: { ...techBefore, ...legalBefore },
            sau: { ...techAfter, ...legalAfter },
          }
        : {},
    duLieuSnapshot: { truoc, sau },
    tomTatThayDoi: `Phát hiện ${summaryParts.join('; ')} — đã lưu đề xuất chờ Quản trị viên phê duyệt.`,
  };
}

function computeLineDiff(beforeText = '', afterText = '') {
  const a = normalizeMultilineText(beforeText).split('\n').filter(Boolean);
  const b = normalizeMultilineText(afterText).split('\n').filter(Boolean);

  if (a.length === 0 && b.length === 0) return [];
  if (a.length === 0) return b.map((text) => ({ type: 'added', text }));
  if (b.length === 0) return a.map((text) => ({ type: 'removed', text }));

  // Giới hạn ma trận LCS cho văn bản rất dài để luôn phản hồi tức thì
  if (a.length * b.length > 90000) {
    const beforeSet = new Set(a);
    const afterSet = new Set(b);
    const approx = [];
    for (const line of a) {
      if (!afterSet.has(line)) approx.push({ type: 'removed', text: line });
      else approx.push({ type: 'same', text: line });
    }
    for (const line of b) {
      if (!beforeSet.has(line)) approx.push({ type: 'added', text: line });
    }
    return approx;
  }

  const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'removed', text: a[i] });
      i++;
    } else {
      out.push({ type: 'added', text: b[j] });
      j++;
    }
  }
  while (i < a.length) out.push({ type: 'removed', text: a[i++] });
  while (j < b.length) out.push({ type: 'added', text: b[j++] });
  return out;
}

function getClauseMatchKey(clause, fallbackIdx) {
  const title = normalizeText(clause?.tieu_de || '');
  const match = title.match(
    /^((?:Điều|Khoản|Chương|Mục|Phụ\s*lục)\s+[0-9IVXLCDM]+[A-Za-z0-9.-]*)/i
  );
  if (match) {
    return match[1].replace(/\s+/g, ' ').toUpperCase();
  }
  return title ? title.toUpperCase() : `IDX_${fallbackIdx}`;
}

function computeLawVersionDiff(snapshotJson = null, thayDoiThongTin = {}) {
  const truoc = snapshotJson?.truoc || null;
  const sau = snapshotJson?.sau || null;

  const METADATA_FIELDS = [
    { key: 'so', label: 'Số hiệu văn bản', isLegal: true },
    { key: 'ten', label: 'Tên văn bản', isLegal: true },
    { key: 'type', label: 'Loại văn bản', isLegal: true },
    { key: 'year', label: 'Năm ban hành', isLegal: true },
    { key: 'issuing_agency', label: 'Cơ quan ban hành', isLegal: true },
    { key: 'issued_date', label: 'Ngày ban hành', isLegal: true },
    { key: 'effective_date', label: 'Ngày hiệu lực', isLegal: true },
    { key: 'hieuluc', label: 'Tình trạng hiệu lực', isLegal: true },
    { key: 'status', label: 'Mã trạng thái hiệu lực', isLegal: true },
    { key: 'mo_ta', label: 'Mô tả tóm tắt', isLegal: false },
    { key: 'link', label: 'Đường dẫn nguồn', isLegal: false },
    { key: 'last_crawled_mod', label: 'Mốc cập nhật nguồn (lastmod)', isLegal: false },
  ];

  const metadataDiff = [];
  if (truoc || sau) {
    for (const f of METADATA_FIELDS) {
      const bVal = truoc ? normalizeText(truoc[f.key]) : '';
      const aVal = sau ? normalizeText(sau[f.key]) : '';
      if (!bVal && !aVal) continue;
      let changeType = 'UNCHANGED';
      if (!truoc || (!bVal && aVal)) changeType = 'ADDED';
      else if (!sau || (bVal && !aVal)) changeType = 'REMOVED';
      else if (bVal !== aVal) changeType = 'MODIFIED';
      metadataDiff.push({
        field: f.key,
        label: f.label,
        isLegal: f.isLegal,
        before: bVal || null,
        after: aVal || null,
        changeType,
      });
    }
  } else if (thayDoiThongTin && (thayDoiThongTin.truoc || thayDoiThongTin.sau)) {
    const tBefore = thayDoiThongTin.truoc || {};
    const tAfter = thayDoiThongTin.sau || {};
    const allKeys = [...new Set([...Object.keys(tBefore), ...Object.keys(tAfter)])];
    const TECH_LABELS = {
      last_crawled_mod: 'Mốc cập nhật nguồn (lastmod)',
      url_nguon: 'Đường dẫn nguồn',
      ten: 'Tên văn bản',
      so: 'Số hiệu văn bản',
      issuing_agency: 'Cơ quan ban hành',
      issued_date: 'Ngày ban hành',
      effective_date: 'Ngày hiệu lực',
      year: 'Năm ban hành',
    };
    for (const k of allKeys) {
      const bVal = normalizeText(tBefore[k]);
      const aVal = normalizeText(tAfter[k]);
      metadataDiff.push({
        field: k,
        label: TECH_LABELS[k] || k,
        isLegal: thayDoiThongTin.pham_vi === 'phap_ly_can_duyet',
        before: bVal || null,
        after: aVal || null,
        changeType:
          !bVal && aVal
            ? 'ADDED'
            : bVal && !aVal
              ? 'REMOVED'
              : bVal !== aVal
                ? 'MODIFIED'
                : 'UNCHANGED',
      });
    }
  }

  const beforeClauses = normalizeClauses(truoc?.dieu_khoang);
  const afterClauses = normalizeClauses(sau?.dieu_khoang);

  const beforeMap = new Map();
  beforeClauses.forEach((c, idx) => {
    let key = getClauseMatchKey(c, idx);
    while (beforeMap.has(key)) key = `${key}__${idx}`;
    beforeMap.set(key, { ...c, key, index: idx });
  });

  const matchedBeforeKeys = new Set();
  const clausesDiff = [];

  afterClauses.forEach((afterClause, idx) => {
    let key = getClauseMatchKey(afterClause, idx);
    if (matchedBeforeKeys.has(key)) key = `${key}__${idx}`;
    const beforeClause = beforeMap.get(key) || null;
    if (!beforeClause) {
      clausesDiff.push({
        key,
        changeType: 'ADDED',
        titleBefore: null,
        titleAfter: afterClause.tieu_de,
        contentBefore: null,
        contentAfter: afterClause.noi_dung,
        lineDiff: computeLineDiff('', afterClause.noi_dung),
      });
    } else {
      matchedBeforeKeys.add(key);
      const sameTitle = beforeClause.tieu_de === afterClause.tieu_de;
      const sameContent = beforeClause.noi_dung === afterClause.noi_dung;
      const changeType = sameTitle && sameContent ? 'UNCHANGED' : 'MODIFIED';
      clausesDiff.push({
        key,
        changeType,
        titleBefore: beforeClause.tieu_de,
        titleAfter: afterClause.tieu_de,
        contentBefore: beforeClause.noi_dung,
        contentAfter: afterClause.noi_dung,
        lineDiff:
          changeType === 'MODIFIED'
            ? computeLineDiff(beforeClause.noi_dung, afterClause.noi_dung)
            : [],
      });
    }
  });

  for (const [key, beforeClause] of beforeMap.entries()) {
    if (!matchedBeforeKeys.has(key)) {
      clausesDiff.push({
        key,
        changeType: 'REMOVED',
        titleBefore: beforeClause.tieu_de,
        titleAfter: null,
        contentBefore: beforeClause.noi_dung,
        contentAfter: null,
        lineDiff: computeLineDiff(beforeClause.noi_dung, ''),
      });
    }
  }

  return {
    metadataDiff,
    clausesDiff,
    summary: {
      metadataChangedCount: metadataDiff.filter((m) => m.changeType !== 'UNCHANGED').length,
      clausesAddedCount: clausesDiff.filter((c) => c.changeType === 'ADDED').length,
      clausesRemovedCount: clausesDiff.filter((c) => c.changeType === 'REMOVED').length,
      clausesModifiedCount: clausesDiff.filter((c) => c.changeType === 'MODIFIED').length,
      clausesUnchangedCount: clausesDiff.filter((c) => c.changeType === 'UNCHANGED').length,
    },
  };
}

async function generateNextScanCode(db, now = new Date()) {
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const prefix = `SCAN-${yyyy}${mm}${dd}-`;

  const res = await db.query(
    `SELECT ma_lan_quet
     FROM lich_su_lan_quet
     WHERE ma_lan_quet LIKE $1
     ORDER BY id DESC
     LIMIT 1`,
    [`${prefix}%`]
  );

  let nextSeq = 1;
  const latest = res.rows?.[0]?.ma_lan_quet;
  if (latest && latest.startsWith(prefix)) {
    const tail = Number.parseInt(latest.slice(prefix.length), 10);
    if (Number.isFinite(tail) && tail >= 1) {
      nextSeq = tail + 1;
    }
  }
  return `${prefix}${String(nextSeq).padStart(3, '0')}`;
}

async function startScanRun(
  db = defaultDb,
  {
    userId = null,
    source = 'luatmoitruong.vn',
    triggerType = SCAN_TRIGGER.MANUAL,
    parentRunId = null,
  } = {}
) {
  try {
    await ensureCrawlerScanSchema(db);
    await recoverStaleRunningScans(db, { maxAgeMinutes: 30 });
  } catch {
    // Môi trường mockDb tối giản trong unit test cũ không có bảng vật lý -> bỏ qua theo dõi bảng
    return null;
  }

  // Kiểm tra khóa phiên đang RUNNING trong DB để chống chạy chồng giữa nhiều tiến trình
  const activeRes = await db.query(
    `SELECT id, ma_lan_quet FROM lich_su_lan_quet WHERE trang_thai = 'RUNNING' LIMIT 1`
  );
  if (activeRes.rows && activeRes.rows.length > 0) {
    throw createHttpError(
      409,
      'CRAWLER_BUSY',
      `Hệ thống đang thực hiện phiên quét ${activeRes.rows[0].ma_lan_quet}. Vui lòng đợi hoàn tất.`
    );
  }

  const safeTrigger = Object.values(SCAN_TRIGGER).includes(triggerType)
    ? triggerType
    : SCAN_TRIGGER.MANUAL;

  const initialLogs = [
    {
      thoi_gian: new Date().toISOString(),
      muc_do: 'INFO',
      buoc: 'KHOI_TAO',
      thong_diep: `Khởi tạo phiên quét nguồn ${source} (${safeTrigger}).`,
    },
  ];

  for (let attempt = 0; attempt < 5; attempt++) {
    const maLanQuet = await generateNextScanCode(db);
    try {
      const ins = await db.query(
        `INSERT INTO lich_su_lan_quet (
           ma_lan_quet, nguon_du_lieu, loai_kich_hoat, lan_quet_goc_id,
           nguoi_thuc_hien, trang_thai, bat_dau_luc, nhat_ky_buoc
         )
         VALUES ($1, $2, $3, $4, $5, 'RUNNING', CURRENT_TIMESTAMP, $6::jsonb)
         RETURNING *`,
        [
          maLanQuet,
          source,
          safeTrigger,
          parentRunId || null,
          userId || null,
          JSON.stringify(initialLogs),
        ]
      );
      if (!ins.rows || !ins.rows[0]) return null;
      return ins.rows[0];
    } catch (err) {
      if (err && err.code === '23505' && attempt < 4) {
        continue;
      }
      throw err;
    }
  }
  return null;
}

async function appendScanStepLog(db, runId, { level = 'INFO', step = 'XU_LY', message = '' } = {}) {
  if (!runId) return;
  try {
    const entry = {
      thoi_gian: new Date().toISOString(),
      muc_do: level,
      buoc: step,
      thong_diep: String(message || ''),
    };
    await db.query(
      `UPDATE lich_su_lan_quet
       SET nhat_ky_buoc = COALESCE(nhat_ky_buoc, '[]'::jsonb) || $1::jsonb
       WHERE id = $2`,
      [JSON.stringify([entry]), runId]
    );
  } catch (err) {
    logger.warn('Không thể ghi nhật ký bước quét:', err.message);
  }
}

async function loadLatestPendingHashesByLaw(db) {
  const map = new Map();
  try {
    const res = await db.query(
      `SELECT DISTINCT ON (van_ban_id) van_ban_id, hash_moi
       FROM ket_qua_lan_quet
       WHERE van_ban_id IS NOT NULL
         AND trang_thai_duyet = 'PENDING_REVIEW'
         AND hash_moi IS NOT NULL
       ORDER BY van_ban_id, id DESC`
    );
    for (const row of res.rows || []) {
      map.set(row.van_ban_id, row.hash_moi);
    }
  } catch {
    // Bỏ qua nếu môi trường mockDb không hỗ trợ truy vấn này
  }
  return map;
}

async function recordScanItemResult(db, runId, item = {}) {
  if (!runId) return null;
  const urlNguon = String(item.urlNguon || '').trim();
  const urlChuanHoa = normalizeSourceUrl(urlNguon || item.vanBanId || `unknown-${Date.now()}`);

  const params = [
    runId,
    item.ketQuaGocId || null,
    item.vanBanId || null,
    item.soHieu || null,
    item.tieuDe || null,
    urlNguon || urlChuanHoa,
    urlChuanHoa,
    item.loaiKetQua,
    Boolean(item.coThayDoiThongTin),
    Boolean(item.coThayDoiNoiDung),
    Boolean(item.coThayDoiHieuLuc),
    item.hashCu || null,
    item.hashMoi || null,
    JSON.stringify(item.thayDoiThongTin || {}),
    item.duLieuSnapshot ? JSON.stringify(item.duLieuSnapshot) : null,
    item.tomTatThayDoi || null,
    item.trangThaiDuyet || REVIEW_STATUS.NOT_REQUIRED,
    item.loi || null,
  ];

  // Nếu cùng một van_ban_id đã được ghi nhận trong cùng lần quét qua URL alias khác, hợp nhất an toàn không văng lỗi UNIQUE
  if (item.vanBanId) {
    const existingByLaw = await db.query(
      `SELECT id FROM ket_qua_lan_quet WHERE lan_quet_id = $1 AND van_ban_id = $2 LIMIT 1`,
      [runId, item.vanBanId]
    );
    if (existingByLaw.rows && existingByLaw.rows.length > 0) {
      const upd = await db.query(
        `UPDATE ket_qua_lan_quet
         SET so_hieu = COALESCE($3, so_hieu),
             tieu_de = COALESCE($4, tieu_de),
             loai_ket_qua = $5,
             co_thay_doi_thong_tin = $6,
             co_thay_doi_noi_dung = $7,
             co_thay_doi_hieu_luc = $8,
             hash_cu = $9,
             hash_moi = $10,
             thay_doi_thong_tin = $11::jsonb,
             du_lieu_snapshot = COALESCE($12::jsonb, du_lieu_snapshot),
             tom_tat_thay_doi = $13,
             trang_thai_duyet = $14,
             loi = $15,
             thoi_gian_quet = CURRENT_TIMESTAMP
         WHERE id = $1 AND lan_quet_id = $2
         RETURNING id`,
        [
          existingByLaw.rows[0].id,
          runId,
          item.soHieu || null,
          item.tieuDe || null,
          item.loaiKetQua,
          Boolean(item.coThayDoiThongTin),
          Boolean(item.coThayDoiNoiDung),
          Boolean(item.coThayDoiHieuLuc),
          item.hashCu || null,
          item.hashMoi || null,
          JSON.stringify(item.thayDoiThongTin || {}),
          item.duLieuSnapshot ? JSON.stringify(item.duLieuSnapshot) : null,
          item.tomTatThayDoi || null,
          item.trangThaiDuyet || REVIEW_STATUS.NOT_REQUIRED,
          item.loi || null,
        ]
      );
      return upd.rows?.[0] || null;
    }
  }

  const res = await db.query(
    `INSERT INTO ket_qua_lan_quet (
       lan_quet_id, ket_qua_goc_id, van_ban_id, so_hieu, tieu_de,
       url_nguon, url_chuan_hoa, loai_ket_qua,
       co_thay_doi_thong_tin, co_thay_doi_noi_dung, co_thay_doi_hieu_luc,
       hash_cu, hash_moi, thay_doi_thong_tin, du_lieu_snapshot,
       tom_tat_thay_doi, trang_thai_duyet, loi, thoi_gian_quet
     )
     VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8,
       $9, $10, $11,
       $12, $13, $14::jsonb, $15::jsonb,
       $16, $17, $18, CURRENT_TIMESTAMP
     )
     ON CONFLICT (lan_quet_id, url_chuan_hoa) DO UPDATE
     SET ket_qua_goc_id = COALESCE(EXCLUDED.ket_qua_goc_id, ket_qua_lan_quet.ket_qua_goc_id),
         van_ban_id = COALESCE(EXCLUDED.van_ban_id, ket_qua_lan_quet.van_ban_id),
         so_hieu = COALESCE(EXCLUDED.so_hieu, ket_qua_lan_quet.so_hieu),
         tieu_de = COALESCE(EXCLUDED.tieu_de, ket_qua_lan_quet.tieu_de),
         loai_ket_qua = EXCLUDED.loai_ket_qua,
         co_thay_doi_thong_tin = EXCLUDED.co_thay_doi_thong_tin,
         co_thay_doi_noi_dung = EXCLUDED.co_thay_doi_noi_dung,
         co_thay_doi_hieu_luc = EXCLUDED.co_thay_doi_hieu_luc,
         hash_cu = EXCLUDED.hash_cu,
         hash_moi = EXCLUDED.hash_moi,
         thay_doi_thong_tin = EXCLUDED.thay_doi_thong_tin,
         du_lieu_snapshot = EXCLUDED.du_lieu_snapshot,
         tom_tat_thay_doi = EXCLUDED.tom_tat_thay_doi,
         trang_thai_duyet = EXCLUDED.trang_thai_duyet,
         loi = EXCLUDED.loi,
         thoi_gian_quet = CURRENT_TIMESTAMP
     RETURNING id`,
    params
  );

  return res.rows?.[0] || null;
}

async function finishScanRun(
  db,
  runId,
  { durationMs = 0, fatalError = null, forceStatus = null } = {}
) {
  if (!runId) return null;

  // Tổng hợp trực tiếp từ ket_qua_lan_quet để đảm bảo bất biến số liệu 100%
  const aggRes = await db.query(
    `SELECT
       COUNT(*)::int AS tong_so,
       COUNT(*) FILTER (WHERE loai_ket_qua = 'NEW')::int AS moi,
       COUNT(*) FILTER (WHERE loai_ket_qua = 'UNCHANGED')::int AS khong_doi,
       COUNT(*) FILTER (WHERE co_thay_doi_thong_tin = TRUE)::int AS thay_doi_thong_tin,
       COUNT(*) FILTER (WHERE co_thay_doi_noi_dung = TRUE)::int AS thay_doi_noi_dung,
       COUNT(*) FILTER (WHERE co_thay_doi_hieu_luc = TRUE)::int AS thay_doi_hieu_luc,
       COUNT(*) FILTER (
         WHERE co_thay_doi_thong_tin = TRUE
            OR co_thay_doi_noi_dung = TRUE
            OR co_thay_doi_hieu_luc = TRUE
       )::int AS co_thay_doi,
       COUNT(*) FILTER (WHERE loai_ket_qua = 'SOURCE_MISSING')::int AS mat_nguon,
       COUNT(*) FILTER (WHERE loai_ket_qua IN ('FETCH_FAILED', 'PARSE_FAILED'))::int AS that_bai,
       COUNT(*) FILTER (WHERE loai_ket_qua NOT IN ('FETCH_FAILED', 'PARSE_FAILED'))::int AS thanh_cong
     FROM ket_qua_lan_quet
     WHERE lan_quet_id = $1`,
    [runId]
  );

  const counts = aggRes.rows?.[0] || {
    tong_so: 0,
    moi: 0,
    khong_doi: 0,
    thay_doi_thong_tin: 0,
    thay_doi_noi_dung: 0,
    thay_doi_hieu_luc: 0,
    co_thay_doi: 0,
    mat_nguon: 0,
    that_bai: 0,
    thanh_cong: 0,
  };

  let finalStatus = forceStatus;
  if (!finalStatus) {
    if (fatalError && counts.thanh_cong === 0) {
      finalStatus = SCAN_STATUS.FAILED;
    } else if (fatalError && counts.thanh_cong > 0) {
      finalStatus = SCAN_STATUS.PARTIAL;
    } else if (counts.tong_so > 0 && counts.that_bai === counts.tong_so) {
      finalStatus = SCAN_STATUS.FAILED;
    } else if (counts.that_bai > 0 && counts.thanh_cong > 0) {
      finalStatus = SCAN_STATUS.PARTIAL;
    } else {
      finalStatus = SCAN_STATUS.COMPLETED;
    }
  }

  const finalLogEntry = {
    thoi_gian: new Date().toISOString(),
    muc_do:
      finalStatus === SCAN_STATUS.FAILED
        ? 'ERROR'
        : finalStatus === SCAN_STATUS.PARTIAL
          ? 'WARN'
          : 'INFO',
    buoc: 'KET_THUC',
    thong_diep: fatalError
      ? `Kết thúc phiên quét với lỗi: ${fatalError}`
      : `Hoàn tất phiên quét (${finalStatus}): tổng ${counts.tong_so}, mới ${counts.moi}, có thay đổi ${counts.co_thay_doi}, không đổi ${counts.khong_doi}, lỗi ${counts.that_bai}.`,
  };

  const upd = await db.query(
    `UPDATE lich_su_lan_quet
     SET trang_thai = $2,
         ket_thuc_luc = CURRENT_TIMESTAMP,
         thoi_gian_chay_ms = $3,
         tong_so = $4,
         moi = $5,
         khong_doi = $6,
         thay_doi_thong_tin = $7,
         thay_doi_noi_dung = $8,
         thay_doi_hieu_luc = $9,
         co_thay_doi = $10,
         mat_nguon = $11,
         thanh_cong = $12,
         that_bai = $13,
         loi_tong_quat = $14,
         nhat_ky_buoc = COALESCE(nhat_ky_buoc, '[]'::jsonb) || $15::jsonb
     WHERE id = $1
     RETURNING *`,
    [
      runId,
      finalStatus,
      Math.max(0, Math.round(Number(durationMs) || 0)),
      counts.tong_so,
      counts.moi,
      counts.khong_doi,
      counts.thay_doi_thong_tin,
      counts.thay_doi_noi_dung,
      counts.thay_doi_hieu_luc,
      counts.co_thay_doi,
      counts.mat_nguon,
      counts.thanh_cong,
      counts.that_bai,
      fatalError ? String(fatalError) : null,
      JSON.stringify([finalLogEntry]),
    ]
  );

  return upd.rows?.[0] || null;
}

async function getCrawlerStatistics(db = defaultDb) {
  await ensureCrawlerScanSchema(db);
  const runStatsRes = await db.query(
    `SELECT
       COUNT(*)::int AS total_runs,
       COUNT(*) FILTER (WHERE trang_thai = 'RUNNING')::int AS running_runs,
       COUNT(*) FILTER (WHERE trang_thai = 'COMPLETED')::int AS completed_runs,
       COUNT(*) FILTER (WHERE trang_thai = 'PARTIAL')::int AS partial_runs,
       COUNT(*) FILTER (WHERE trang_thai = 'FAILED')::int AS failed_runs,
       COALESCE(SUM(moi), 0)::int AS total_new_docs,
       COALESCE(SUM(co_thay_doi), 0)::int AS total_changed_docs,
       COALESCE(SUM(that_bai), 0)::int AS total_failed_docs
     FROM lich_su_lan_quet`
  );

  const pendingRes = await db.query(
    `SELECT COUNT(*)::int AS pending_review_count
     FROM ket_qua_lan_quet
     WHERE trang_thai_duyet = 'PENDING_REVIEW'`
  );

  const latestRunRes = await db.query(
    `SELECT l.id, l.ma_lan_quet, l.nguon_du_lieu, l.loai_kich_hoat, l.trang_thai,
            l.bat_dau_luc, l.ket_thuc_luc, l.thoi_gian_chay_ms, l.tong_so, l.moi,
            l.khong_doi, l.co_thay_doi, l.thanh_cong, l.that_bai,
            u.full_name AS nguoi_thuc_hien_ten
     FROM lich_su_lan_quet l
     LEFT JOIN users u ON l.nguoi_thuc_hien = u.id
     ORDER BY l.bat_dau_luc DESC, l.id DESC
     LIMIT 1`
  );

  const statsRow = runStatsRes.rows?.[0] || {};
  return {
    totalRuns: Number(statsRow.total_runs || 0),
    runningRuns: Number(statsRow.running_runs || 0),
    completedRuns: Number(statsRow.completed_runs || 0),
    partialRuns: Number(statsRow.partial_runs || 0),
    failedRuns: Number(statsRow.failed_runs || 0),
    totalNewDocs: Number(statsRow.total_new_docs || 0),
    totalChangedDocs: Number(statsRow.total_changed_docs || 0),
    totalFailedDocs: Number(statsRow.total_failed_docs || 0),
    pendingReviewCount: Number(pendingRes.rows?.[0]?.pending_review_count || 0),
    latestRun: latestRunRes.rows?.[0] || null,
  };
}

async function listScanRuns(db = defaultDb, filters = {}) {
  await ensureCrawlerScanSchema(db);
  const page = Math.max(1, Number.parseInt(filters.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(filters.limit, 10) || 15));
  const offset = (page - 1) * limit;

  const conditions = [];
  const params = [];

  if (filters.status && Object.values(SCAN_STATUS).includes(String(filters.status).toUpperCase())) {
    params.push(String(filters.status).toUpperCase());
    conditions.push(`l.trang_thai = $${params.length}`);
  }

  if (
    filters.triggerType &&
    Object.values(SCAN_TRIGGER).includes(String(filters.triggerType).toUpperCase())
  ) {
    params.push(String(filters.triggerType).toUpperCase());
    conditions.push(`l.loai_kich_hoat = $${params.length}`);
  }

  if (filters.source && String(filters.source).trim()) {
    params.push(`%${String(filters.source).trim()}%`);
    conditions.push(`l.nguon_du_lieu ILIKE $${params.length}`);
  }

  if (filters.actor && String(filters.actor).trim()) {
    const rawActor = String(filters.actor).trim();
    if (/^\d+$/.test(rawActor)) {
      params.push(Number(rawActor));
      conditions.push(`l.nguoi_thuc_hien = $${params.length}`);
    } else {
      params.push(`%${rawActor}%`);
      conditions.push(
        `(u.full_name ILIKE $${params.length} OR u.username ILIKE $${params.length})`
      );
    }
  }

  if (filters.fromDate && /^\d{4}-\d{2}-\d{2}$/.test(String(filters.fromDate).trim())) {
    params.push(`${String(filters.fromDate).trim()}T00:00:00.000Z`);
    conditions.push(`l.bat_dau_luc >= $${params.length}::timestamptz`);
  }

  if (filters.toDate && /^\d{4}-\d{2}-\d{2}$/.test(String(filters.toDate).trim())) {
    params.push(`${String(filters.toDate).trim()}T23:59:59.999Z`);
    conditions.push(`l.bat_dau_luc <= $${params.length}::timestamptz`);
  }

  if (filters.search && String(filters.search).trim()) {
    params.push(`%${String(filters.search).trim()}%`);
    const idx = params.length;
    conditions.push(
      `(l.ma_lan_quet ILIKE $${idx}
        OR l.nguon_du_lieu ILIKE $${idx}
        OR EXISTS (
          SELECT 1 FROM ket_qua_lan_quet k
          WHERE k.lan_quet_id = l.id
            AND (k.so_hieu ILIKE $${idx} OR k.tieu_de ILIKE $${idx} OR k.url_nguon ILIKE $${idx})
        ))`
    );
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const countRes = await db.query(
    `SELECT COUNT(*)::int AS total
     FROM lich_su_lan_quet l
     LEFT JOIN users u ON l.nguoi_thuc_hien = u.id
     ${whereSql}`,
    params
  );
  const total = Number(countRes.rows?.[0]?.total || 0);

  const listParams = [...params, limit, offset];
  const rowsRes = await db.query(
    `SELECT
       l.id, l.ma_lan_quet, l.nguon_du_lieu, l.loai_kich_hoat, l.lan_quet_goc_id,
       g.ma_lan_quet AS ma_lan_quet_goc,
       l.nguoi_thuc_hien, u.full_name AS nguoi_thuc_hien_ten, u.username AS nguoi_thuc_hien_username,
       l.trang_thai, l.bat_dau_luc, l.ket_thuc_luc, l.thoi_gian_chay_ms,
       l.tong_so, l.moi, l.khong_doi, l.thay_doi_thong_tin, l.thay_doi_noi_dung,
       l.thay_doi_hieu_luc, l.co_thay_doi, l.mat_nguon, l.thanh_cong, l.that_bai,
       l.loi_tong_quat, l.tao_luc,
       (SELECT COUNT(*)::int FROM ket_qua_lan_quet k
        WHERE k.lan_quet_id = l.id AND k.trang_thai_duyet = 'PENDING_REVIEW') AS cho_duyet
     FROM lich_su_lan_quet l
     LEFT JOIN users u ON l.nguoi_thuc_hien = u.id
     LEFT JOIN lich_su_lan_quet g ON l.lan_quet_goc_id = g.id
     ${whereSql}
     ORDER BY l.bat_dau_luc DESC, l.id DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    listParams
  );

  return {
    runs: rowsRes.rows || [],
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

async function getScanRunDetail(db = defaultDb, runId) {
  await ensureCrawlerScanSchema(db);
  const id = Number.parseInt(runId, 10);
  if (!Number.isFinite(id) || id <= 0) {
    throw createHttpError(400, 'INVALID_RUN_ID', 'Mã định danh lần quét không hợp lệ.');
  }

  const res = await db.query(
    `SELECT
       l.id, l.ma_lan_quet, l.nguon_du_lieu, l.loai_kich_hoat, l.lan_quet_goc_id,
       g.ma_lan_quet AS ma_lan_quet_goc,
       l.nguoi_thuc_hien, u.full_name AS nguoi_thuc_hien_ten, u.username AS nguoi_thuc_hien_username,
       l.trang_thai, l.bat_dau_luc, l.ket_thuc_luc, l.thoi_gian_chay_ms,
       l.tong_so, l.moi, l.khong_doi, l.thay_doi_thong_tin, l.thay_doi_noi_dung,
       l.thay_doi_hieu_luc, l.co_thay_doi, l.mat_nguon, l.thanh_cong, l.that_bai,
       l.loi_tong_quat, l.tao_luc,
       (SELECT COUNT(*)::int FROM ket_qua_lan_quet k
        WHERE k.lan_quet_id = l.id AND k.trang_thai_duyet = 'PENDING_REVIEW') AS cho_duyet,
       (SELECT COUNT(*)::int FROM ket_qua_lan_quet k
        WHERE k.lan_quet_id = l.id AND k.trang_thai_duyet = 'APPROVED') AS da_duyet,
       (SELECT COUNT(*)::int FROM ket_qua_lan_quet k
        WHERE k.lan_quet_id = l.id AND k.trang_thai_duyet = 'REJECTED') AS tu_choi
     FROM lich_su_lan_quet l
     LEFT JOIN users u ON l.nguoi_thuc_hien = u.id
     LEFT JOIN lich_su_lan_quet g ON l.lan_quet_goc_id = g.id
     WHERE l.id = $1`,
    [id]
  );

  if (!res.rows || res.rows.length === 0) {
    throw createHttpError(404, 'RUN_NOT_FOUND', 'Không tìm thấy lịch sử lần quét theo yêu cầu.');
  }

  const retryRunsRes = await db.query(
    `SELECT id, ma_lan_quet, trang_thai, bat_dau_luc, thanh_cong, that_bai
     FROM lich_su_lan_quet
     WHERE lan_quet_goc_id = $1
     ORDER BY id DESC`,
    [id]
  );

  return {
    ...res.rows[0],
    cac_lan_thu_lai: retryRunsRes.rows || [],
  };
}

async function listScanRunResults(db = defaultDb, runId, filters = {}) {
  await ensureCrawlerScanSchema(db);
  const id = Number.parseInt(runId, 10);
  if (!Number.isFinite(id) || id <= 0) {
    throw createHttpError(400, 'INVALID_RUN_ID', 'Mã định danh lần quét không hợp lệ.');
  }

  const page = Math.max(1, Number.parseInt(filters.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(filters.limit, 10) || 20));
  const offset = (page - 1) * limit;

  const conditions = ['k.lan_quet_id = $1'];
  const params = [id];

  // Lọc theo nhóm kết quả (hỗ trợ đa thay đổi qua 3 cột boolean để văn bản vừa đổi metadata vừa đổi nội dung hiển thị ở cả hai tab)
  const group = String(filters.group || filters.resultType || 'ALL').toUpperCase();
  if (group === 'NEW') {
    conditions.push(`k.loai_ket_qua = 'NEW'`);
  } else if (group === 'UNCHANGED') {
    conditions.push(`k.loai_ket_qua = 'UNCHANGED'`);
  } else if (group === 'METADATA_CHANGED') {
    conditions.push(`k.co_thay_doi_thong_tin = TRUE`);
  } else if (group === 'CONTENT_CHANGED') {
    conditions.push(`k.co_thay_doi_noi_dung = TRUE`);
  } else if (group === 'STATUS_CHANGED') {
    conditions.push(`k.co_thay_doi_hieu_luc = TRUE`);
  } else if (group === 'FAILED' || group === 'ERRORS') {
    conditions.push(`k.loai_ket_qua IN ('FETCH_FAILED', 'PARSE_FAILED')`);
  } else if (group === 'FETCH_FAILED' || group === 'PARSE_FAILED' || group === 'SOURCE_MISSING') {
    params.push(group);
    conditions.push(`k.loai_ket_qua = $${params.length}`);
  } else if (group === 'PENDING_REVIEW') {
    conditions.push(`k.trang_thai_duyet = 'PENDING_REVIEW'`);
  }

  if (
    filters.reviewStatus &&
    Object.values(REVIEW_STATUS).includes(String(filters.reviewStatus).toUpperCase())
  ) {
    params.push(String(filters.reviewStatus).toUpperCase());
    conditions.push(`k.trang_thai_duyet = $${params.length}`);
  }

  if (filters.search && String(filters.search).trim()) {
    params.push(`%${String(filters.search).trim()}%`);
    const idx = params.length;
    conditions.push(
      `(k.so_hieu ILIKE $${idx} OR k.tieu_de ILIKE $${idx} OR k.url_nguon ILIKE $${idx} OR k.tom_tat_thay_doi ILIKE $${idx})`
    );
  }

  const whereSql = `WHERE ${conditions.join(' AND ')}`;

  const countRes = await db.query(
    `SELECT COUNT(*)::int AS total FROM ket_qua_lan_quet k ${whereSql}`,
    params
  );
  const total = Number(countRes.rows?.[0]?.total || 0);

  // TUYỆT ĐỐI KHÔNG SELECT du_lieu_snapshot ở API danh sách để tối ưu bộ nhớ và tốc độ phản hồi
  const listParams = [...params, limit, offset];
  const rowsRes = await db.query(
    `SELECT
       k.id, k.lan_quet_id, k.ket_qua_goc_id, k.van_ban_id,
       k.so_hieu, k.tieu_de, k.url_nguon, k.loai_ket_qua,
       k.co_thay_doi_thong_tin, k.co_thay_doi_noi_dung, k.co_thay_doi_hieu_luc,
       k.hash_cu, k.hash_moi, k.thay_doi_thong_tin, k.tom_tat_thay_doi,
       k.trang_thai_duyet, k.nguoi_duyet, u.full_name AS nguoi_duyet_ten,
       k.duyet_luc, k.ghi_chu_duyet, k.loi, k.thoi_gian_quet,
       (k.du_lieu_snapshot IS NOT NULL) AS co_snapshot
     FROM ket_qua_lan_quet k
     LEFT JOIN users u ON k.nguoi_duyet = u.id
     ${whereSql}
     ORDER BY
       CASE WHEN k.trang_thai_duyet = 'PENDING_REVIEW' THEN 0
            WHEN k.loai_ket_qua IN ('FETCH_FAILED', 'PARSE_FAILED') THEN 1
            ELSE 2 END ASC,
       k.id ASC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    listParams
  );

  return {
    results: rowsRes.rows || [],
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

async function getScanResultDetail(db = defaultDb, runId, resultId) {
  await ensureCrawlerScanSchema(db);
  const rId = Number.parseInt(runId, 10);
  const itemId = Number.parseInt(resultId, 10);
  if (!Number.isFinite(rId) || rId <= 0 || !Number.isFinite(itemId) || itemId <= 0) {
    throw createHttpError(400, 'INVALID_ID', 'Mã định danh kết quả quét không hợp lệ.');
  }

  const res = await db.query(
    `SELECT
       k.*,
       u.full_name AS nguoi_duyet_ten,
       l.ma_lan_quet,
       l.bat_dau_luc AS lan_quet_bat_dau_luc
     FROM ket_qua_lan_quet k
     JOIN lich_su_lan_quet l ON k.lan_quet_id = l.id
     LEFT JOIN users u ON k.nguoi_duyet = u.id
     WHERE k.lan_quet_id = $1 AND k.id = $2`,
    [rId, itemId]
  );

  if (!res.rows || res.rows.length === 0) {
    throw createHttpError(
      404,
      'RESULT_NOT_FOUND',
      'Không tìm thấy chi tiết văn bản trong lần quét này.'
    );
  }

  const row = res.rows[0];
  let currentLaw = null;
  if (row.van_ban_id) {
    const lawRes = await db.query(`SELECT * FROM laws WHERE id = $1`, [row.van_ban_id]);
    currentLaw = lawRes.rows?.[0] || null;
  }

  const diff = computeLawVersionDiff(row.du_lieu_snapshot, row.thay_doi_thong_tin);

  return {
    ...row,
    van_ban_hien_tai: currentLaw ? buildBoundedSnapshot(currentLaw) : null,
    diff,
  };
}

async function getScanRunLogs(db = defaultDb, runId) {
  await ensureCrawlerScanSchema(db);
  const id = Number.parseInt(runId, 10);
  if (!Number.isFinite(id) || id <= 0) {
    throw createHttpError(400, 'INVALID_RUN_ID', 'Mã định danh lần quét không hợp lệ.');
  }

  const res = await db.query(
    `SELECT id, ma_lan_quet, trang_thai, bat_dau_luc, ket_thuc_luc, loi_tong_quat, nhat_ky_buoc
     FROM lich_su_lan_quet
     WHERE id = $1`,
    [id]
  );
  if (!res.rows || res.rows.length === 0) {
    throw createHttpError(404, 'RUN_NOT_FOUND', 'Không tìm thấy lần quét.');
  }

  const errorItemsRes = await db.query(
    `SELECT id, so_hieu, tieu_de, url_nguon, loai_ket_qua, loi, thoi_gian_quet
     FROM ket_qua_lan_quet
     WHERE lan_quet_id = $1 AND loai_ket_qua IN ('FETCH_FAILED', 'PARSE_FAILED', 'SOURCE_MISSING')
     ORDER BY id ASC`,
    [id]
  );

  return {
    runId: res.rows[0].id,
    maLanQuet: res.rows[0].ma_lan_quet,
    trangThai: res.rows[0].trang_thai,
    loiTongQuat: res.rows[0].loi_tong_quat,
    steps: Array.isArray(res.rows[0].nhat_ky_buoc) ? res.rows[0].nhat_ky_buoc : [],
    issueItems: errorItemsRes.rows || [],
  };
}

/**
 * Phê duyệt hoặc từ chối một đề xuất thay đổi pháp lý từ lần quét trong Transaction an toàn.
 * Chặn xung đột phiên bản (409 VERSION_CONFLICT) nếu dữ liệu văn bản chính thức đã đổi sau thời điểm quét.
 */
async function reviewScanResult(
  db = defaultDb,
  { runId, resultId, action, note = '', reviewerId = null, req = null } = {}
) {
  await ensureCrawlerScanSchema(db);
  const rId = Number.parseInt(runId, 10);
  const itemId = Number.parseInt(resultId, 10);
  const normalizedAction = String(action || '')
    .trim()
    .toUpperCase();
  const cleanNote = String(note || '').trim();

  if (!Number.isFinite(rId) || rId <= 0 || !Number.isFinite(itemId) || itemId <= 0) {
    throw createHttpError(400, 'INVALID_ID', 'Mã định danh lần quét hoặc kết quả không hợp lệ.');
  }
  if (!['APPROVE', 'REJECT'].includes(normalizedAction)) {
    throw createHttpError(
      400,
      'INVALID_REVIEW_ACTION',
      'Hành động kiểm duyệt không hợp lệ. Chỉ chấp nhận APPROVE hoặc REJECT.'
    );
  }
  if (normalizedAction === 'REJECT' && !cleanNote) {
    throw createHttpError(
      400,
      'REJECT_REASON_REQUIRED',
      'Vui lòng nhập lý do từ chối để lưu hồ sơ kiểm duyệt.'
    );
  }

  const hasConnect = typeof db.connect === 'function';
  const client = hasConnect ? await db.connect() : db;
  let approvedEvent = null;
  let updatedResultRow;

  try {
    await client.query('BEGIN');

    const res = await client.query(
      `SELECT * FROM ket_qua_lan_quet WHERE id = $1 AND lan_quet_id = $2 FOR UPDATE`,
      [itemId, rId]
    );
    if (!res.rows || res.rows.length === 0) {
      throw createHttpError(
        404,
        'RESULT_NOT_FOUND',
        'Không tìm thấy bản ghi kết quả cần kiểm duyệt.'
      );
    }

    const resultRow = res.rows[0];
    if (resultRow.trang_thai_duyet !== REVIEW_STATUS.PENDING_REVIEW) {
      throw createHttpError(
        409,
        'ALREADY_REVIEWED',
        `Đề xuất này không ở trạng thái chờ duyệt (hiện tại: ${resultRow.trang_thai_duyet}).`
      );
    }

    if (normalizedAction === 'REJECT') {
      const upd = await client.query(
        `UPDATE ket_qua_lan_quet
         SET trang_thai_duyet = 'REJECTED',
             nguoi_duyet = $1,
             duyet_luc = CURRENT_TIMESTAMP,
             ghi_chu_duyet = $2
         WHERE id = $3
         RETURNING *`,
        [reviewerId, cleanNote, itemId]
      );
      updatedResultRow = upd.rows[0];

      if (resultRow.loai_ket_qua === RESULT_TYPE.NEW && resultRow.van_ban_id) {
        const lawCheck = await client.query(
          `SELECT id, verification_status FROM laws WHERE id = $1 FOR UPDATE`,
          [resultRow.van_ban_id]
        );
        const lawRow = lawCheck.rows?.[0];
        if (lawRow && lawRow.verification_status === 'cho_duyet') {
          await client.query(
            `UPDATE laws
             SET verification_status = 'tu_choi',
                 reviewed_by = $1,
                 reviewed_at = CURRENT_TIMESTAMP,
                 review_note = $2,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $3`,
            [reviewerId, cleanNote, resultRow.van_ban_id]
          );
        }
      }

      if (resultRow.van_ban_id) {
        await client.query(
          `INSERT INTO law_update_history (law_id, action, updated_by, description)
           VALUES ($1, 'REJECT_SCAN_PROPOSAL', $2, $3)`,
          [
            resultRow.van_ban_id,
            reviewerId,
            `Từ chối đề xuất từ lần quét #${rId} (${resultRow.loai_ket_qua}): ${cleanNote}`,
          ]
        );
      }
    } else {
      const sau = resultRow.du_lieu_snapshot?.sau;
      if (!sau || typeof sau !== 'object') {
        throw createHttpError(
          400,
          'SNAPSHOT_MISSING',
          'Không tìm thấy dữ liệu phiên bản đề xuất (snapshot) để áp dụng phê duyệt.'
        );
      }

      let targetLawId = resultRow.van_ban_id || sau.id;
      let existingLaw = null;
      if (targetLawId) {
        const lawRes = await client.query(`SELECT * FROM laws WHERE id = $1 FOR UPDATE`, [
          targetLawId,
        ]);
        existingLaw = lawRes.rows?.[0] || null;
      }

      if (existingLaw && resultRow.loai_ket_qua !== RESULT_TYPE.NEW && resultRow.hash_cu) {
        const currentHash = computeCanonicalLawHash(existingLaw);
        if (currentHash !== resultRow.hash_cu) {
          throw createHttpError(
            409,
            'VERSION_CONFLICT',
            'Xung đột phiên bản: dữ liệu văn bản chính thức đã thay đổi sau thời điểm quét. Vui lòng quét lại để tránh ghi đè phiên bản mới hơn.'
          );
        }
      }

      const sortDate =
        normalizeDateStr(sau.effective_date) ||
        normalizeDateStr(sau.issued_date) ||
        normalizeDateStr(sau.sort_date) ||
        normalizeDateStr(existingLaw?.sort_date) ||
        `${sau.year || new Date().getFullYear()}-01-01`;

      if (existingLaw) {
        await client.query(
          `UPDATE laws
           SET type = $1,
               year = $2,
               sort_date = $3,
               so = $4,
               ten = $5,
               hieuluc = $6,
               status = $7,
               mo_ta = $8,
               dieu_khoang = $9::jsonb,
               link = COALESCE($10, link),
               last_crawled_mod = COALESCE($11, last_crawled_mod),
               issuing_agency = COALESCE($12, issuing_agency),
               issued_date = COALESCE($13::date, issued_date),
               effective_date = COALESCE($14::date, effective_date),
               verification_status = 'da_xac_minh',
               reviewed_by = $15,
               reviewed_at = CURRENT_TIMESTAMP,
               review_note = $16,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $17`,
          [
            sau.type || existingLaw.type,
            sau.year || existingLaw.year,
            sortDate,
            sau.so || existingLaw.so,
            sau.ten || existingLaw.ten,
            sau.hieuluc || existingLaw.hieuluc,
            sau.status || existingLaw.status,
            sau.mo_ta || existingLaw.mo_ta,
            JSON.stringify(normalizeClauses(sau.dieu_khoang)),
            sau.link || null,
            sau.last_crawled_mod || null,
            sau.issuing_agency || null,
            normalizeDateStr(sau.issued_date) || null,
            normalizeDateStr(sau.effective_date) || null,
            reviewerId,
            cleanNote || 'Phê duyệt từ Quản lý lần quét',
            targetLawId,
          ]
        );
      } else {
        targetLawId = targetLawId || `law_scan_${itemId}`;
        await client.query(
          `INSERT INTO laws (
             id, type, year, sort_date, so, ten, hieuluc, status, mo_ta, dieu_khoang,
             link, last_crawled_mod, issuing_agency, issued_date, effective_date,
             detection_source, detected_at, verification_status, reviewed_by, reviewed_at, review_note
           )
           VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb,
             $11, $12, $13, $14::date, $15::date,
             'crawler', CURRENT_TIMESTAMP, 'da_xac_minh', $16, CURRENT_TIMESTAMP, $17
           )`,
          [
            targetLawId,
            sau.type || 'khac',
            sau.year || new Date().getFullYear(),
            sortDate,
            sau.so || targetLawId,
            sau.ten || sau.so || targetLawId,
            sau.hieuluc || 'Đang có hiệu lực',
            sau.status || 'con_hieu_luc',
            sau.mo_ta || null,
            JSON.stringify(normalizeClauses(sau.dieu_khoang)),
            sau.link || null,
            sau.last_crawled_mod || null,
            sau.issuing_agency || null,
            normalizeDateStr(sau.issued_date) || null,
            normalizeDateStr(sau.effective_date) || null,
            reviewerId,
            cleanNote || 'Phê duyệt văn bản mới từ Quản lý lần quét',
          ]
        );
      }

      const upd = await client.query(
        `UPDATE ket_qua_lan_quet
         SET van_ban_id = $1,
             trang_thai_duyet = 'APPROVED',
             nguoi_duyet = $2,
             duyet_luc = CURRENT_TIMESTAMP,
             ghi_chu_duyet = $3
         WHERE id = $4
         RETURNING *`,
        [targetLawId, reviewerId, cleanNote || 'Đã phê duyệt áp dụng dữ liệu pháp lý.', itemId]
      );
      updatedResultRow = upd.rows[0];

      await client.query(
        `INSERT INTO law_update_history (law_id, action, updated_by, description)
         VALUES ($1, 'APPROVE_SCAN_PROPOSAL', $2, $3)`,
        [
          targetLawId,
          reviewerId,
          `Phê duyệt cập nhật từ lần quét #${rId} (${resultRow.loai_ket_qua})${cleanNote ? `: ${cleanNote}` : ''}`,
        ]
      );

      approvedEvent = {
        lawId: targetLawId,
        lawTitle: sau.ten || resultRow.tieu_de || targetLawId,
        so: sau.so || resultRow.so_hieu || '',
        eventAction:
          resultRow.loai_ket_qua === RESULT_TYPE.NEW
            ? 'AUTO_CRAWL_CREATE'
            : resultRow.co_thay_doi_hieu_luc && isExpiredStatus(sau.status, sau.hieuluc)
              ? 'AUTO_CRAWL_EXPIRE'
              : 'AUTO_CRAWL_UPDATE',
        docData: sau,
        hashMoi: resultRow.hash_moi,
      };
    }

    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Bỏ qua nếu kết nối giao dịch đã đóng
    }
    throw err;
  } finally {
    if (hasConnect && typeof client.release === 'function') {
      client.release();
    }
  }

  if (approvedEvent) {
    try {
      invalidateRuleCache();
    } catch {
      // Không chặn luồng khi làm mới bộ đệm quy tắc
    }
    try {
      await syncCrawlerEvents([approvedEvent], { db });
    } catch (syncErr) {
      logger.warn(
        'Không thể đồng bộ tác động quy tắc sau khi duyệt kết quả quét:',
        syncErr.message
      );
    }
    try {
      await taoThongBaoPhapLy({
        db,
        khoaChongTrung: `scan-approved:${rId}:${itemId}:${approvedEvent.hashMoi || ''}`,
        loaiThayDoi:
          approvedEvent.eventAction === 'AUTO_CRAWL_EXPIRE'
            ? 'thay_the_van_ban'
            : approvedEvent.eventAction === 'AUTO_CRAWL_CREATE'
              ? 'van_ban_moi'
              : 'sua_doi_bo_sung',
        trangThaiXacMinh: 'da_xac_minh',
        doiTuongNhan: 'tat_ca',
        tieuDe: `Cập nhật văn bản pháp lý đã xác minh: ${approvedEvent.so || approvedEvent.lawTitle}`,
        moTaNgan: `Quản trị viên đã phê duyệt cập nhật văn bản "${approvedEvent.lawTitle}" từ phiên quét dữ liệu pháp lý.`,
        maLuat: approvedEvent.lawId,
        soHieuVanBan: approvedEvent.so || null,
        tenVanBanLienQuan: approvedEvent.lawTitle || null,
        lienKetVanBanGoc: approvedEvent.docData?.link || null,
        suKienNguon: 'REVIEW_CRAWLER_SCAN_RESULT',
        maBamNoiDung: approvedEvent.hashMoi || null,
        nguoiTao: reviewerId,
      });
    } catch (notifErr) {
      logger.warn('Không thể tạo thông báo pháp lý sau khi duyệt lần quét:', notifErr.message);
    }
  }

  if (req) {
    await logAudit(reviewerId, ACTIONS.REVIEW_CRAWLER_SCAN_RESULT, req, {
      runId: rId,
      resultId: itemId,
      action: normalizedAction,
      vanBanId: updatedResultRow?.van_ban_id || null,
      note: cleanNote || null,
    }).catch(() => {});
  }

  return updatedResultRow;
}

/**
 * Thử lại các văn bản bị lỗi (FETCH_FAILED / PARSE_FAILED) của một lần quét:
 * - Tạo bản ghi lần quét MỚI (loai_kich_hoat = 'RETRY', lan_quet_goc_id = runId).
 * - Tuyệt đối không ghi đè hoặc xóa lịch sử lỗi ở lần quét gốc.
 */
async function retryFailedScanResults(
  db = defaultDb,
  { runId, userId = null, resultIds = null, runCrawlerFn, crawlerOptions = {}, req = null } = {}
) {
  await ensureCrawlerScanSchema(db);
  const rId = Number.parseInt(runId, 10);
  if (!Number.isFinite(rId) || rId <= 0) {
    throw createHttpError(400, 'INVALID_RUN_ID', 'Mã định danh lần quét không hợp lệ.');
  }
  if (typeof runCrawlerFn !== 'function') {
    throw createHttpError(500, 'CRAWLER_RUNNER_MISSING', 'Chưa cấu hình bộ thực thi crawler.');
  }

  if (activeRetryRunIds.has(rId)) {
    throw createHttpError(
      409,
      'RETRY_IN_PROGRESS',
      'Đang thực hiện tiến trình thử lại cho lần quét này. Vui lòng đợi hoàn tất.'
    );
  }

  const origRunRes = await db.query(
    `SELECT id, ma_lan_quet, nguon_du_lieu, trang_thai FROM lich_su_lan_quet WHERE id = $1`,
    [rId]
  );
  if (!origRunRes.rows || origRunRes.rows.length === 0) {
    throw createHttpError(404, 'RUN_NOT_FOUND', 'Không tìm thấy lần quét gốc để thử lại.');
  }
  if (origRunRes.rows[0].trang_thai === SCAN_STATUS.RUNNING) {
    throw createHttpError(
      409,
      'SCAN_STILL_RUNNING',
      'Lần quét gốc đang chạy, chưa thể thực hiện thử lại.'
    );
  }

  const params = [rId];
  let filterIdsSql = '';
  if (Array.isArray(resultIds) && resultIds.length > 0) {
    const cleanIds = resultIds
      .map((x) => Number.parseInt(x, 10))
      .filter((x) => Number.isFinite(x) && x > 0);
    if (cleanIds.length > 0) {
      params.push(cleanIds);
      filterIdsSql = `AND id = ANY($2::bigint[])`;
    }
  }

  const failedRes = await db.query(
    `SELECT id, van_ban_id, so_hieu, tieu_de, url_nguon, url_chuan_hoa, loai_ket_qua
     FROM ket_qua_lan_quet
     WHERE lan_quet_id = $1
       AND loai_ket_qua IN ('FETCH_FAILED', 'PARSE_FAILED')
       ${filterIdsSql}
     ORDER BY id ASC`,
    params
  );

  const failedItems = failedRes.rows || [];
  if (failedItems.length === 0) {
    throw createHttpError(
      400,
      'NO_FAILED_ITEMS',
      'Lần quét này không có văn bản lỗi tải trang hoặc lỗi phân tích để thử lại.'
    );
  }

  activeRetryRunIds.add(rId);
  try {
    const targetEntries = failedItems.map((item) => ({
      loc: item.url_nguon,
      lastmod: null,
      ketQuaGocId: item.id,
      vanBanIdHint: item.van_ban_id || null,
    }));

    const crawlResult = await runCrawlerFn(userId, {
      ...crawlerOptions,
      db,
      triggerType: SCAN_TRIGGER.RETRY,
      parentRunId: rId,
      source: origRunRes.rows[0].nguon_du_lieu || 'luatmoitruong.vn',
      targetEntries,
    });

    if (req) {
      await logAudit(userId, ACTIONS.RETRY_CRAWLER_SCAN, req, {
        originalRunId: rId,
        newRunId: crawlResult.scanRunId || null,
        retriedCount: targetEntries.length,
      }).catch(() => {});
    }

    return crawlResult;
  } finally {
    activeRetryRunIds.delete(rId);
  }
}

module.exports = {
  SCAN_STATUS,
  SCAN_TRIGGER,
  RESULT_TYPE,
  REVIEW_STATUS,
  SCAN_ADVISORY_LOCK_ID,
  createHttpError,
  normalizeSourceUrl,
  normalizeClauses,
  computeCanonicalLawHash,
  buildBoundedSnapshot,
  analyzeDocumentChanges,
  computeLawVersionDiff,
  computeLineDiff,
  generateNextScanCode,
  startScanRun,
  appendScanStepLog,
  loadLatestPendingHashesByLaw,
  recordScanItemResult,
  finishScanRun,
  getCrawlerStatistics,
  listScanRuns,
  getScanRunDetail,
  listScanRunResults,
  getScanResultDetail,
  getScanRunLogs,
  reviewScanResult,
  retryFailedScanResults,
};
