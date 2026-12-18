// Bộ kiểm thử toàn diện phân hệ Quản lý lần quét Crawler theo Phương án C (17 kịch bản backend + RBAC API + kiểm chứng giao diện Vue).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');

const db = require('../config/db');
const { JWT_SECRET, COOKIE_NAME } = require('../utils/constants');
const { runCrawler } = require('../utils/crawler');
const crawlerRouter = require('../routes/crawler');
const {
  RESULT_TYPE,
  REVIEW_STATUS,
  SCAN_STATUS,
  SCAN_TRIGGER,
  normalizeSourceUrl,
  computeCanonicalLawHash,
  analyzeDocumentChanges,
  computeLawVersionDiff,
  listScanRunResults,
  reviewScanResult,
  retryFailedScanResults,
} = require('../services/crawler-scan-service');
const { recoverStaleRunningScans } = require('../services/crawler-scan-schema');

/**
 * Bộ giả lập CSDL quan hệ cho lich_su_lan_quet, ket_qua_lan_quet, laws, law_update_history, audit_logs
 * để kiểm thử đơn vị độc lập 17 kịch bản không phụ thuộc mạng ngoài.
 */
function createInMemoryScanDb(initialLaws = []) {
  const state = {
    users: [
      { id: 1, username: 'admin', full_name: 'Quản trị viên Hệ thống', role: 'admin' },
      { id: 2, username: 'staff1', full_name: 'Chuyên viên Môi trường', role: 'staff' },
    ],
    laws: initialLaws.map((l) => ({ ...l })),
    runs: [],
    results: [],
    history: [],
    auditLogs: [],
    impacts: [],
    candidates: [],
    notifications: [],
  };

  let nextRunId = 1;
  let nextResultId = 1;

  const findUserName = (id) => state.users.find((u) => u.id === Number(id))?.full_name || null;

  const mockDb = {
    state,
    async query(rawSql, params = []) {
      const sql = String(rawSql || '')
        .replace(/\s+/g, ' ')
        .trim();

      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }

      if (
        sql.includes('has_nguoi_dung') ||
        sql.startsWith('CREATE TABLE IF NOT EXISTS lich_su_lan_quet')
      ) {
        return { rows: [{ has_nguoi_dung: true, has_luat: true }], rowCount: 1 };
      }

      // Phục hồi phiên RUNNING bị treo quá hạn
      if (
        sql.startsWith("UPDATE lich_su_lan_quet SET trang_thai = 'FAILED'") &&
        sql.includes("INTERVAL '1 minute'")
      ) {
        const maxAgeMin = Number(params[0]) || 30;
        const cutoff = Date.now() - maxAgeMin * 60 * 1000;
        const recovered = [];
        for (const r of state.runs) {
          if (r.trang_thai === 'RUNNING' && new Date(r.bat_dau_luc).getTime() < cutoff) {
            r.trang_thai = 'FAILED';
            r.ket_thuc_luc = new Date().toISOString();
            r.loi_tong_quat =
              r.loi_tong_quat ||
              'Phiên quét RUNNING bị gián đoạn do khởi động lại máy chủ hoặc quá thời gian chờ.';
            recovered.push({ id: r.id, ma_lan_quet: r.ma_lan_quet });
          }
        }
        return { rows: recovered, rowCount: recovered.length };
      }

      // Kiểm tra phiên đang RUNNING
      if (sql.includes("FROM lich_su_lan_quet WHERE trang_thai = 'RUNNING'")) {
        const active = state.runs.filter((r) => r.trang_thai === 'RUNNING');
        return { rows: active.slice(0, 1), rowCount: active.length ? 1 : 0 };
      }

      // Sinh mã SCAN-YYYYMMDD-XXX
      if (sql.includes('SELECT ma_lan_quet FROM lich_su_lan_quet WHERE ma_lan_quet LIKE')) {
        const prefix = String(params[0] || '').replace(/%$/, '');
        const matching = state.runs
          .filter((r) => r.ma_lan_quet.startsWith(prefix))
          .sort((a, b) => b.id - a.id);
        return { rows: matching.slice(0, 1), rowCount: matching.length ? 1 : 0 };
      }

      // Tạo phiên quét mới
      if (sql.startsWith('INSERT INTO lich_su_lan_quet')) {
        const row = {
          id: nextRunId++,
          ma_lan_quet: params[0],
          nguon_du_lieu: params[1],
          loai_kich_hoat: params[2],
          lan_quet_goc_id: params[3] || null,
          nguoi_thuc_hien: params[4] || null,
          trang_thai: 'RUNNING',
          bat_dau_luc: new Date().toISOString(),
          ket_thuc_luc: null,
          thoi_gian_chay_ms: 0,
          tong_so: 0,
          moi: 0,
          khong_doi: 0,
          thay_doi_thong_tin: 0,
          thay_doi_noi_dung: 0,
          thay_doi_hieu_luc: 0,
          co_thay_doi: 0,
          mat_nguon: 0,
          thanh_cong: 0,
          that_bai: 0,
          nhat_ky_buoc: JSON.parse(params[5] || '[]'),
          loi_tong_quat: null,
          tao_luc: new Date().toISOString(),
        };
        state.runs.push(row);
        return { rows: [{ ...row }], rowCount: 1 };
      }

      // Nối nhật ký bước
      if (sql.startsWith('UPDATE lich_su_lan_quet SET nhat_ky_buoc =')) {
        const entries = JSON.parse(params[0] || '[]');
        const run = state.runs.find((r) => r.id === Number(params[1]));
        if (run) run.nhat_ky_buoc = [...(run.nhat_ky_buoc || []), ...entries];
        return { rows: [], rowCount: run ? 1 : 0 };
      }

      // Hash chờ duyệt gần nhất theo văn bản
      if (
        sql.includes('SELECT DISTINCT ON (van_ban_id) van_ban_id, hash_moi FROM ket_qua_lan_quet')
      ) {
        const map = new Map();
        const sorted = [...state.results].sort((a, b) => b.id - a.id);
        for (const r of sorted) {
          if (
            r.van_ban_id &&
            r.trang_thai_duyet === 'PENDING_REVIEW' &&
            r.hash_moi &&
            !map.has(r.van_ban_id)
          ) {
            map.set(r.van_ban_id, { van_ban_id: r.van_ban_id, hash_moi: r.hash_moi });
          }
        }
        return { rows: [...map.values()], rowCount: map.size };
      }

      // Kiểm tra trùng van_ban_id trong cùng lần quét
      if (
        sql.startsWith('SELECT id FROM ket_qua_lan_quet WHERE lan_quet_id = $1 AND van_ban_id = $2')
      ) {
        const found = state.results.find(
          (r) => r.lan_quet_id === Number(params[0]) && r.van_ban_id === params[1]
        );
        return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
      }

      if (sql.startsWith('UPDATE ket_qua_lan_quet SET so_hieu = COALESCE($3')) {
        const found = state.results.find(
          (r) => r.id === Number(params[0]) && r.lan_quet_id === Number(params[1])
        );
        if (found) {
          found.so_hieu = params[2] || found.so_hieu;
          found.tieu_de = params[3] || found.tieu_de;
          found.loai_ket_qua = params[4];
          found.co_thay_doi_thong_tin = Boolean(params[5]);
          found.co_thay_doi_noi_dung = Boolean(params[6]);
          found.co_thay_doi_hieu_luc = Boolean(params[7]);
          found.hash_cu = params[8];
          found.hash_moi = params[9];
          found.thay_doi_thong_tin = JSON.parse(params[10] || '{}');
          if (params[11]) found.du_lieu_snapshot = JSON.parse(params[11]);
          found.tom_tat_thay_doi = params[12];
          found.trang_thai_duyet = params[13];
          found.loi = params[14];
        }
        return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
      }

      // Ghi kết quả văn bản của lần quét
      if (sql.startsWith('INSERT INTO ket_qua_lan_quet')) {
        const lanQuetId = Number(params[0]);
        const urlChuanHoa = params[6];
        let row = state.results.find(
          (r) => r.lan_quet_id === lanQuetId && r.url_chuan_hoa === urlChuanHoa
        );
        const payload = {
          lan_quet_id: lanQuetId,
          ket_qua_goc_id: params[1] ? Number(params[1]) : null,
          van_ban_id: params[2] || null,
          so_hieu: params[3] || null,
          tieu_de: params[4] || null,
          url_nguon: params[5],
          url_chuan_hoa: urlChuanHoa,
          loai_ket_qua: params[7],
          co_thay_doi_thong_tin: Boolean(params[8]),
          co_thay_doi_noi_dung: Boolean(params[9]),
          co_thay_doi_hieu_luc: Boolean(params[10]),
          hash_cu: params[11] || null,
          hash_moi: params[12] || null,
          thay_doi_thong_tin: JSON.parse(params[13] || '{}'),
          du_lieu_snapshot: params[14] ? JSON.parse(params[14]) : null,
          tom_tat_thay_doi: params[15] || null,
          trang_thai_duyet: params[16] || 'NOT_REQUIRED',
          nguoi_duyet: null,
          duyet_luc: null,
          ghi_chu_duyet: null,
          loi: params[17] || null,
          thoi_gian_quet: new Date().toISOString(),
        };
        if (row) {
          Object.assign(row, payload);
        } else {
          row = { id: nextResultId++, ...payload };
          state.results.push(row);
        }
        return { rows: [{ id: row.id }], rowCount: 1 };
      }

      // Tổng hợp thống kê khi kết thúc phiên quét
      if (
        sql.includes('FROM ket_qua_lan_quet WHERE lan_quet_id = $1') &&
        sql.includes("FILTER (WHERE loai_ket_qua = 'NEW')")
      ) {
        const runId = Number(params[0]);
        const items = state.results.filter((r) => r.lan_quet_id === runId);
        const isFail = (r) => ['FETCH_FAILED', 'PARSE_FAILED'].includes(r.loai_ket_qua);
        return {
          rows: [
            {
              tong_so: items.length,
              moi: items.filter((r) => r.loai_ket_qua === 'NEW').length,
              khong_doi: items.filter((r) => r.loai_ket_qua === 'UNCHANGED').length,
              thay_doi_thong_tin: items.filter((r) => r.co_thay_doi_thong_tin).length,
              thay_doi_noi_dung: items.filter((r) => r.co_thay_doi_noi_dung).length,
              thay_doi_hieu_luc: items.filter((r) => r.co_thay_doi_hieu_luc).length,
              co_thay_doi: items.filter(
                (r) => r.co_thay_doi_thong_tin || r.co_thay_doi_noi_dung || r.co_thay_doi_hieu_luc
              ).length,
              mat_nguon: items.filter((r) => r.loai_ket_qua === 'SOURCE_MISSING').length,
              that_bai: items.filter(isFail).length,
              thanh_cong: items.filter((r) => !isFail(r)).length,
            },
          ],
          rowCount: 1,
        };
      }

      // Hoàn tất cập nhật lich_su_lan_quet
      if (sql.startsWith('UPDATE lich_su_lan_quet SET trang_thai = $2')) {
        const run = state.runs.find((r) => r.id === Number(params[0]));
        if (!run) return { rows: [], rowCount: 0 };
        run.trang_thai = params[1];
        run.ket_thuc_luc = new Date().toISOString();
        run.thoi_gian_chay_ms = params[2];
        run.tong_so = params[3];
        run.moi = params[4];
        run.khong_doi = params[5];
        run.thay_doi_thong_tin = params[6];
        run.thay_doi_noi_dung = params[7];
        run.thay_doi_hieu_luc = params[8];
        run.co_thay_doi = params[9];
        run.mat_nguon = params[10];
        run.thanh_cong = params[11];
        run.that_bai = params[12];
        run.loi_tong_quat = params[13];
        run.nhat_ky_buoc = [...(run.nhat_ky_buoc || []), ...JSON.parse(params[14] || '[]')];
        return { rows: [{ ...run }], rowCount: 1 };
      }

      // API Statistics
      if (sql.includes('AS total_runs') && sql.includes('FROM lich_su_lan_quet')) {
        return {
          rows: [
            {
              total_runs: state.runs.length,
              running_runs: state.runs.filter((r) => r.trang_thai === 'RUNNING').length,
              completed_runs: state.runs.filter((r) => r.trang_thai === 'COMPLETED').length,
              partial_runs: state.runs.filter((r) => r.trang_thai === 'PARTIAL').length,
              failed_runs: state.runs.filter((r) => r.trang_thai === 'FAILED').length,
              total_new_docs: state.runs.reduce((s, r) => s + r.moi, 0),
              total_changed_docs: state.runs.reduce((s, r) => s + r.co_thay_doi, 0),
              total_failed_docs: state.runs.reduce((s, r) => s + r.that_bai, 0),
            },
          ],
          rowCount: 1,
        };
      }

      if (sql.includes('AS pending_review_count FROM ket_qua_lan_quet')) {
        return {
          rows: [
            {
              pending_review_count: state.results.filter(
                (r) => r.trang_thai_duyet === 'PENDING_REVIEW'
              ).length,
            },
          ],
          rowCount: 1,
        };
      }

      if (sql.includes('ORDER BY l.bat_dau_luc DESC, l.id DESC LIMIT 1')) {
        const sorted = [...state.runs].sort((a, b) => b.id - a.id);
        return { rows: sorted.slice(0, 1), rowCount: sorted.length ? 1 : 0 };
      }

      // Danh sách lần quét (COUNT & SELECT)
      if (sql.startsWith('SELECT COUNT(*)::int AS total FROM lich_su_lan_quet l')) {
        return { rows: [{ total: state.runs.length }], rowCount: 1 };
      }

      if (
        sql.includes('FROM lich_su_lan_quet l') &&
        sql.includes('ORDER BY l.bat_dau_luc DESC, l.id DESC LIMIT')
      ) {
        const limit = Number(params[params.length - 2]) || 15;
        const offset = Number(params[params.length - 1]) || 0;
        const rows = [...state.runs]
          .sort((a, b) => b.id - a.id)
          .slice(offset, offset + limit)
          .map((r) => ({
            ...r,
            nguoi_thuc_hien_ten: findUserName(r.nguoi_thuc_hien),
            cho_duyet: state.results.filter(
              (k) => k.lan_quet_id === r.id && k.trang_thai_duyet === 'PENDING_REVIEW'
            ).length,
          }));
        return { rows, rowCount: rows.length };
      }

      // Chi tiết 1 lần quét
      if (sql.includes('FROM lich_su_lan_quet l') && sql.includes('WHERE l.id = $1')) {
        const r = state.runs.find((x) => x.id === Number(params[0]));
        if (!r) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              ...r,
              nguoi_thuc_hien_ten: findUserName(r.nguoi_thuc_hien),
              cho_duyet: state.results.filter(
                (k) => k.lan_quet_id === r.id && k.trang_thai_duyet === 'PENDING_REVIEW'
              ).length,
              da_duyet: state.results.filter(
                (k) => k.lan_quet_id === r.id && k.trang_thai_duyet === 'APPROVED'
              ).length,
              tu_choi: state.results.filter(
                (k) => k.lan_quet_id === r.id && k.trang_thai_duyet === 'REJECTED'
              ).length,
            },
          ],
          rowCount: 1,
        };
      }

      if (sql.includes('FROM lich_su_lan_quet WHERE lan_quet_goc_id = $1')) {
        const rows = state.runs.filter((x) => x.lan_quet_goc_id === Number(params[0]));
        return { rows, rowCount: rows.length };
      }

      if (
        sql.startsWith(
          'SELECT id, ma_lan_quet, trang_thai, bat_dau_luc, ket_thuc_luc, loi_tong_quat, nhat_ky_buoc FROM lich_su_lan_quet WHERE id = $1'
        )
      ) {
        const r = state.runs.find((x) => x.id === Number(params[0]));
        return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
      }

      if (
        sql.startsWith(
          'SELECT id, ma_lan_quet, nguon_du_lieu, trang_thai FROM lich_su_lan_quet WHERE id = $1'
        )
      ) {
        const r = state.runs.find((x) => x.id === Number(params[0]));
        return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
      }

      // Danh sách kết quả theo nhóm (listScanRunResults — KHÔNG có du_lieu_snapshot)
      if (
        sql.includes('FROM ket_qua_lan_quet k') &&
        (sql.startsWith('SELECT COUNT(*)::int AS total') ||
          sql.includes('(k.du_lieu_snapshot IS NOT NULL) AS co_snapshot'))
      ) {
        const runId = Number(params[0]);
        let items = state.results.filter((k) => k.lan_quet_id === runId);
        if (sql.includes("k.loai_ket_qua = 'NEW'"))
          items = items.filter((k) => k.loai_ket_qua === 'NEW');
        if (sql.includes("k.loai_ket_qua = 'UNCHANGED'"))
          items = items.filter((k) => k.loai_ket_qua === 'UNCHANGED');
        if (sql.includes('k.co_thay_doi_thong_tin = TRUE'))
          items = items.filter((k) => k.co_thay_doi_thong_tin);
        if (sql.includes('k.co_thay_doi_noi_dung = TRUE'))
          items = items.filter((k) => k.co_thay_doi_noi_dung);
        if (sql.includes('k.co_thay_doi_hieu_luc = TRUE'))
          items = items.filter((k) => k.co_thay_doi_hieu_luc);
        if (sql.includes("AND k.loai_ket_qua IN ('FETCH_FAILED', 'PARSE_FAILED')")) {
          items = items.filter((k) => ['FETCH_FAILED', 'PARSE_FAILED'].includes(k.loai_ket_qua));
        }
        if (sql.startsWith('SELECT COUNT(*)::int AS total')) {
          return { rows: [{ total: items.length }], rowCount: 1 };
        }
        const limit = Number(params[params.length - 2]) || 20;
        const offset = Number(params[params.length - 1]) || 0;
        const rows = items.slice(offset, offset + limit).map((k) => {
          const { du_lieu_snapshot, ...withoutSnapshot } = k;
          return {
            ...withoutSnapshot,
            nguoi_duyet_ten: findUserName(k.nguoi_duyet),
            co_snapshot: Boolean(du_lieu_snapshot),
          };
        });
        return { rows, rowCount: rows.length };
      }

      // Chi tiết 1 kết quả (getScanResultDetail)
      if (
        sql.includes('FROM ket_qua_lan_quet k') &&
        sql.includes('WHERE k.lan_quet_id = $1 AND k.id = $2')
      ) {
        const row = state.results.find(
          (k) => k.lan_quet_id === Number(params[0]) && k.id === Number(params[1])
        );
        if (!row) return { rows: [], rowCount: 0 };
        const run = state.runs.find((r) => r.id === row.lan_quet_id);
        return {
          rows: [
            {
              ...row,
              ma_lan_quet: run?.ma_lan_quet || '',
              lan_quet_bat_dau_luc: run?.bat_dau_luc || null,
            },
          ],
          rowCount: 1,
        };
      }

      // Khóa FOR UPDATE khi review kết quả
      if (
        sql.startsWith(
          'SELECT * FROM ket_qua_lan_quet WHERE id = $1 AND lan_quet_id = $2 FOR UPDATE'
        )
      ) {
        const row = state.results.find(
          (k) => k.id === Number(params[0]) && k.lan_quet_id === Number(params[1])
        );
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
      }

      // Danh sách lỗi phục vụ logs và retry
      if (
        sql.includes(
          "FROM ket_qua_lan_quet WHERE lan_quet_id = $1 AND loai_ket_qua IN ('FETCH_FAILED', 'PARSE_FAILED'"
        )
      ) {
        const includeMissing = sql.includes('SOURCE_MISSING');
        const allowed = includeMissing
          ? ['FETCH_FAILED', 'PARSE_FAILED', 'SOURCE_MISSING']
          : ['FETCH_FAILED', 'PARSE_FAILED'];
        const rows = state.results.filter(
          (k) => k.lan_quet_id === Number(params[0]) && allowed.includes(k.loai_ket_qua)
        );
        return { rows, rowCount: rows.length };
      }

      // Cập nhật trạng thái duyệt kết quả (REJECT / APPROVE)
      if (sql.startsWith("UPDATE ket_qua_lan_quet SET trang_thai_duyet = 'REJECTED'")) {
        const row = state.results.find((k) => k.id === Number(params[2]));
        if (row) {
          row.trang_thai_duyet = 'REJECTED';
          row.nguoi_duyet = params[0];
          row.duyet_luc = new Date().toISOString();
          row.ghi_chu_duyet = params[1];
        }
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
      }

      if (
        sql.startsWith("UPDATE ket_qua_lan_quet SET van_ban_id = $1, trang_thai_duyet = 'APPROVED'")
      ) {
        const row = state.results.find((k) => k.id === Number(params[3]));
        if (row) {
          row.van_ban_id = params[0];
          row.trang_thai_duyet = 'APPROVED';
          row.nguoi_duyet = params[1];
          row.duyet_luc = new Date().toISOString();
          row.ghi_chu_duyet = params[2];
        }
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
      }

      // Truy vấn & cập nhật bảng laws
      if (
        sql.startsWith('SELECT * FROM laws WHERE id = $1') ||
        sql.startsWith('SELECT id, verification_status FROM laws WHERE id = $1')
      ) {
        const law = state.laws.find((l) => l.id === params[0]);
        return { rows: law ? [{ ...law }] : [], rowCount: law ? 1 : 0 };
      }

      if (sql.includes('FROM laws')) {
        return { rows: state.laws.map((l) => ({ ...l })), rowCount: state.laws.length };
      }

      if (sql.startsWith('UPDATE laws SET last_crawled_mod = $1 WHERE id = $2')) {
        const law = state.laws.find((l) => l.id === params[1]);
        if (law) law.last_crawled_mod = params[0];
        return { rows: [], rowCount: law ? 1 : 0 };
      }

      if (sql.startsWith("UPDATE laws SET verification_status = 'tu_choi'")) {
        const law = state.laws.find((l) => l.id === params[2]);
        if (law) {
          law.verification_status = 'tu_choi';
          law.reviewed_by = params[0];
          law.review_note = params[1];
        }
        return { rows: [], rowCount: law ? 1 : 0 };
      }

      if (sql.startsWith('UPDATE laws SET type = $1')) {
        const law = state.laws.find((l) => l.id === params[16]);
        if (law) {
          law.type = params[0];
          law.year = params[1];
          law.sort_date = params[2];
          law.so = params[3];
          law.ten = params[4];
          law.hieuluc = params[5];
          law.status = params[6];
          law.mo_ta = params[7];
          law.dieu_khoang = JSON.parse(params[8]);
          law.link = params[9] || law.link;
          law.last_crawled_mod = params[10] || law.last_crawled_mod;
          law.issuing_agency = params[11] || law.issuing_agency;
          law.issued_date = params[12] || law.issued_date;
          law.effective_date = params[13] || law.effective_date;
          law.verification_status = 'da_xac_minh';
          law.reviewed_by = params[14];
          law.review_note = params[15];
        }
        return { rows: [], rowCount: law ? 1 : 0 };
      }

      if (sql.startsWith('INSERT INTO laws')) {
        const row = {
          id: params[0],
          type: params[1],
          year: params[2],
          sort_date: params[3],
          so: params[4],
          ten: params[5],
          hieuluc: params[6],
          status: params[7],
          mo_ta: params[8],
          dieu_khoang: JSON.parse(params[9]),
          link: params[10],
          last_crawled_mod: params[11],
          issuing_agency: params[12] || null,
          issued_date: params[13] || null,
          effective_date: params[14] || null,
          detection_source: 'crawler',
          verification_status: sql.includes("'da_xac_minh'") ? 'da_xac_minh' : 'cho_duyet',
        };
        state.laws.push(row);
        return { rows: [row], rowCount: 1 };
      }

      if (sql.startsWith('INSERT INTO law_update_history')) {
        state.history.push({
          id: state.history.length + 1,
          law_id: params[0],
          action: params[1],
          updated_by: params[2],
          description: params[3],
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.startsWith('INSERT INTO audit_logs')) {
        state.auditLogs.push({
          user_id: params[0],
          action: params[1],
          payload: params[4] ? JSON.parse(params[4]) : null,
        });
        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  return mockDb;
}

test('Kịch bản 1, 2, 3, 4, 5, 6, 7: Phân loại đúng 8 loại kết quả, Phương án C, đa cờ thay đổi và 2 lần chạy liên tiếp không trùng lặp', async () => {
  const initialLaws = [
    {
      id: 'nd_08_2022',
      type: 'nd',
      year: 2022,
      sort_date: '2022-01-10',
      so: '08/2022/NĐ-CP',
      ten: 'Nghị định 08/2022/NĐ-CP quy định chi tiết Luật Bảo vệ môi trường',
      issuing_agency: 'Chính phủ',
      issued_date: '2022-01-10',
      effective_date: '2022-01-10',
      hieuluc: 'Đang có hiệu lực',
      status: 'con_hieu_luc',
      mo_ta: 'Quy định gốc đã xác minh',
      dieu_khoang: [
        { tieu_de: 'Điều 1. Phạm vi điều chỉnh', noi_dung: 'Nội dung gốc đã xác minh.' },
      ],
      link: 'https://www.luatmoitruong.vn/nghi-dinh-08-2022-nd-cp',
      last_crawled_mod: '2025-01-01',
      detection_source: 'crawler',
      verification_status: 'da_xac_minh',
    },
    {
      id: 'tt_02_2022',
      type: 'tt',
      year: 2022,
      sort_date: '2022-01-10',
      so: '02/2022/TT-BTNMT',
      ten: 'Thông tư 02/2022/TT-BTNMT hướng dẫn Luật Bảo vệ môi trường',
      issuing_agency: 'Bộ Tài nguyên và Môi trường',
      issued_date: '2022-01-10',
      effective_date: '2022-01-10',
      hieuluc: 'Đang có hiệu lực',
      status: 'con_hieu_luc',
      mo_ta: 'Thông tư đã xác minh',
      dieu_khoang: [
        { tieu_de: 'Điều 1. Đối tượng áp dụng', noi_dung: 'Áp dụng cho cơ quan, tổ chức.' },
      ],
      link: 'https://www.luatmoitruong.vn/thong-tu-02-2022-tt-btnmt',
      last_crawled_mod: '2025-01-01',
      detection_source: 'crawler',
      verification_status: 'da_xac_minh',
    },
    {
      id: 'qd_cu_2020',
      type: 'qd',
      year: 2020,
      sort_date: '2020-05-01',
      so: '15/2020/QĐ-TTg',
      ten: 'Quyết định 15/2020/QĐ-TTg về quy hoạch môi trường',
      issuing_agency: 'Thủ tướng Chính phủ',
      hieuluc: 'Đang có hiệu lực',
      status: 'con_hieu_luc',
      mo_ta: 'Quyết định đang hiệu lực',
      dieu_khoang: [{ tieu_de: 'Điều 1. Mục tiêu', noi_dung: 'Mục tiêu bảo vệ môi trường.' }],
      link: 'https://www.luatmoitruong.vn/quyet-dinh-15-2020-qd-ttg',
      last_crawled_mod: '2025-01-01',
      detection_source: 'crawler',
      verification_status: 'da_xac_minh',
    },
    {
      id: 'luat_bvmt_2020',
      type: 'luat',
      year: 2020,
      sort_date: '2020-11-17',
      so: '72/2020/QH14',
      ten: 'Luật Bảo vệ môi trường 2020',
      issuing_agency: 'Quốc hội',
      hieuluc: 'Đang có hiệu lực',
      status: 'con_hieu_luc',
      mo_ta: 'Luật gốc',
      dieu_khoang: [
        { tieu_de: 'Điều 1. Phạm vi', noi_dung: 'Quy định về hoạt động bảo vệ môi trường.' },
      ],
      link: 'https://www.luatmoitruong.vn/luat-bao-ve-moi-truong-2020',
      last_crawled_mod: '2025-01-01',
      detection_source: 'crawler',
      verification_status: 'da_xac_minh',
    },
    {
      id: 'tt_mat_sitemap',
      type: 'tt',
      year: 2021,
      sort_date: '2021-06-01',
      so: '09/2021/TT-BTNMT',
      ten: 'Thông tư 09/2021/TT-BTNMT từng thu thập nhưng nay ẩn khỏi sitemap',
      issuing_agency: 'Bộ Tài nguyên và Môi trường',
      hieuluc: 'Đang có hiệu lực',
      status: 'con_hieu_luc',
      mo_ta: 'Kiểm thử mất URL nguồn',
      dieu_khoang: [{ tieu_de: 'Điều 1', noi_dung: 'Nội dung bảo toàn.' }],
      link: 'https://www.luatmoitruong.vn/thong-tu-09-2021-tt-btnmt',
      last_crawled_mod: '2025-01-01',
      detection_source: 'crawler',
      verification_status: 'da_xac_minh',
    },
  ];

  const mockDb = createInMemoryScanDb(initialLaws);

  const sitemapXml = `
    <urlset>
      <url><loc>https://www.luatmoitruong.vn/luat-bao-ve-moi-truong-2020</loc><lastmod>2026-06-01</lastmod></url>
      <url><loc>https://luatmoitruong.vn/luat-bao-ve-moi-truong-2020/</loc><lastmod>2026-06-01</lastmod></url>
      <url><loc>https://www.luatmoitruong.vn/thong-tu-02-2022-tt-btnmt</loc><lastmod>2026-06-02</lastmod></url>
      <url><loc>https://www.luatmoitruong.vn/nghi-dinh-08-2022-nd-cp</loc><lastmod>2026-06-03</lastmod></url>
      <url><loc>https://www.luatmoitruong.vn/quyet-dinh-15-2020-qd-ttg</loc><lastmod>2026-06-04</lastmod></url>
      <url><loc>https://www.luatmoitruong.vn/thong-tu-91-2026-tt-bnnmt</loc><lastmod>2026-06-05</lastmod></url>
    </urlset>
  `;

  const mockFetch = async (url) => {
    if (url.includes('sitemap-pages.xml')) {
      return { ok: true, status: 200, text: async () => sitemapXml };
    }
    // 1. Chỉ đổi lastmod kỹ thuật, nội dung và thông tin pháp lý y hệt DB
    if (url.includes('luat-bao-ve-moi-truong-2020')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          `<html><head><title>Luật Bảo vệ môi trường 2020</title><meta name="description" content="Luật gốc"/></head><body><main>Điều 1. Phạm vi\nQuy định về hoạt động bảo vệ môi trường.</main></body></html>`,
      };
    }
    // 2. Chỉ đổi metadata pháp lý (Ngày hiệu lực mới)
    if (url.includes('thong-tu-02-2022-tt-btnmt')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          `<html><head><title>Thông tư 02/2022/TT-BTNMT hướng dẫn Luật Bảo vệ môi trường</title></head><body><main>Ngày hiệu lực: 01/08/2026\nĐiều 1. Đối tượng áp dụng\nÁp dụng cho cơ quan, tổ chức.</main></body></html>`,
      };
    }
    // 3. Đa thay đổi: vừa đổi tên văn bản (metadata pháp lý) vừa đổi nội dung Điều 1 + thêm Điều 2
    if (url.includes('nghi-dinh-08-2022-nd-cp')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          `<html><head><title>Nghị định 08/2022/NĐ-CP quy định chi tiết Luật Bảo vệ môi trường (Bản sửa đổi)</title></head><body><main>Điều 1. Phạm vi điều chỉnh\nNội dung Điều 1 đã bổ sung quy định phân loại mới.\nĐiều 2. Giải thích từ ngữ\nBổ sung thuật ngữ giấy phép môi trường.</main></body></html>`,
      };
    }
    // 4. Đổi hiệu lực (Hết hiệu lực)
    if (url.includes('quyet-dinh-15-2020-qd-ttg')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          `<html><head><title>Quyết định 15/2020/QĐ-TTg - Hết hiệu lực</title></head><body><main>Tình trạng: Hết hiệu lực</main></body></html>`,
      };
    }
    // 5. Văn bản mới hoàn toàn
    return {
      ok: true,
      status: 200,
      text: async () =>
        `<html><head><title>Thông tư 91/2026/TT-BNNMT quy chuẩn kỹ thuật quan trắc môi trường</title></head><body><main>Điều 1. Phạm vi điều chỉnh\nQuy định kỹ thuật quan trắc môi trường tự động liên tục.</main></body></html>`,
    };
  };

  // --- LẦN QUÉT 1 ---
  const run1Stats = await runCrawler(1, {
    db: mockDb,
    fetchImpl: mockFetch,
    delayMs: 0,
    docDelayMs: 0,
  });

  assert.match(run1Stats.scanCode, /^SCAN-\d{8}-001$/);
  assert.equal(run1Stats.scanStatus, SCAN_STATUS.COMPLETED);

  const run1 = mockDb.state.runs[0];
  // 5 URL hợp lệ sau khi khử trùng URL thứ 2 của luat-bao-ve-moi-truong-2020 + 1 văn bản SOURCE_MISSING = 6 kết quả
  assert.equal(run1.tong_so, 6);
  assert.equal(run1.moi, 1);
  assert.equal(run1.mat_nguon, 1);
  assert.equal(run1.that_bai, 0);
  // co_thay_doi đếm số văn bản duy nhất có biến động (luat_bvmt tech meta, tt_02 legal meta, nd_08 meta+content, qd_cu status = 4 văn bản, KHÔNG cộng trùng nd_08 hai lần)
  assert.equal(run1.co_thay_doi, 4);

  const resRun1 = mockDb.state.results.filter((r) => r.lan_quet_id === run1.id);

  // Kiểm tra Kịch bản 3: chỉ đổi metadata kỹ thuật -> NOT_REQUIRED, lưu trước/sau
  const techOnly = resRun1.find((r) => r.van_ban_id === 'luat_bvmt_2020');
  assert.equal(techOnly.loai_ket_qua, RESULT_TYPE.METADATA_CHANGED);
  assert.equal(techOnly.trang_thai_duyet, REVIEW_STATUS.NOT_REQUIRED);
  assert.equal(techOnly.thay_doi_thong_tin.truoc.last_crawled_mod, '2025-01-01');
  assert.equal(techOnly.thay_doi_thong_tin.sau.last_crawled_mod, '2026-06-01');

  // Kiểm tra Kịch bản 4: đổi ngày hiệu lực -> PENDING_REVIEW, bản chính thức trong DB chưa bị ghi đè
  const legalMeta = resRun1.find((r) => r.van_ban_id === 'tt_02_2022');
  assert.equal(legalMeta.loai_ket_qua, RESULT_TYPE.METADATA_CHANGED);
  assert.equal(legalMeta.trang_thai_duyet, REVIEW_STATUS.PENDING_REVIEW);
  assert.equal(
    mockDb.state.laws.find((l) => l.id === 'tt_02_2022').effective_date,
    '2022-01-10',
    'Ngày hiệu lực bản chính thức không được tự động bị ghi đè'
  );

  // Kiểm tra Kịch bản 5 & 7: đa thay đổi (metadata pháp lý + nội dung điều khoản)
  const multiChange = resRun1.find((r) => r.van_ban_id === 'nd_08_2022');
  assert.equal(multiChange.loai_ket_qua, RESULT_TYPE.CONTENT_CHANGED);
  assert.equal(multiChange.co_thay_doi_thong_tin, true);
  assert.equal(multiChange.co_thay_doi_noi_dung, true);
  assert.equal(multiChange.trang_thai_duyet, REVIEW_STATUS.PENDING_REVIEW);
  const nd08InDb = mockDb.state.laws.find((l) => l.id === 'nd_08_2022');
  assert.equal(nd08InDb.dieu_khoang.length, 1);
  assert.equal(nd08InDb.dieu_khoang[0].noi_dung, 'Nội dung gốc đã xác minh.');

  // Kiểm tra hàm chuẩn hóa URL chống trùng & băm chuẩn hóa bỏ qua last_crawled_mod
  assert.equal(
    normalizeSourceUrl('HTTPS://WWW.luatmoitruong.vn/luat-bao-ve-moi-truong-2020/#top'),
    'https://luatmoitruong.vn/luat-bao-ve-moi-truong-2020'
  );
  assert.equal(
    computeCanonicalLawHash({ ...nd08InDb, last_crawled_mod: '2025-01-01' }),
    computeCanonicalLawHash({ ...nd08InDb, last_crawled_mod: '2099-12-31' })
  );
  const directAnalysis = analyzeDocumentChanges(nd08InDb, nd08InDb, { lastmod: null });
  assert.equal(directAnalysis.loaiKetQua, RESULT_TYPE.UNCHANGED);

  // Kiểm tra văn bản đa thay đổi (nd_08_2022) xuất hiện đầy đủ ở cả nhóm METADATA_CHANGED và CONTENT_CHANGED
  const metaGroup = await listScanRunResults(mockDb, run1.id, { group: 'METADATA_CHANGED' });
  const contentGroup = await listScanRunResults(mockDb, run1.id, { group: 'CONTENT_CHANGED' });
  assert.ok(metaGroup.results.some((r) => r.van_ban_id === 'nd_08_2022'));
  assert.ok(contentGroup.results.some((r) => r.van_ban_id === 'nd_08_2022'));

  // Kiểm tra diff tiếng Việt có dấu trên nd_08_2022
  const diff = computeLawVersionDiff(multiChange.du_lieu_snapshot, multiChange.thay_doi_thong_tin);
  assert.equal(diff.summary.clausesModifiedCount, 1);
  assert.equal(diff.summary.clausesAddedCount, 1);

  // Kiểm tra Kịch bản 6: đổi hiệu lực -> PENDING_REVIEW, không tự đổi status bản chính thức
  const statusChange = resRun1.find((r) => r.van_ban_id === 'qd_cu_2020');
  assert.equal(statusChange.loai_ket_qua, RESULT_TYPE.STATUS_CHANGED);
  assert.equal(statusChange.co_thay_doi_hieu_luc, true);
  assert.equal(statusChange.trang_thai_duyet, REVIEW_STATUS.PENDING_REVIEW);
  assert.equal(mockDb.state.laws.find((l) => l.id === 'qd_cu_2020').status, 'con_hieu_luc');

  // Kiểm tra Kịch bản 14: URL biến mất khỏi sitemap -> SOURCE_MISSING, không đổi sang hết hiệu lực
  const missingItem = resRun1.find((r) => r.van_ban_id === 'tt_mat_sitemap');
  assert.equal(missingItem.loai_ket_qua, RESULT_TYPE.SOURCE_MISSING);
  assert.equal(mockDb.state.laws.find((l) => l.id === 'tt_mat_sitemap').status, 'con_hieu_luc');

  // --- LẦN QUÉT 2 LIÊN TIẾP TRÊN CÙNG TẬP NGUỒN (cả trường hợp forceFullCheck không dựa vào lastmod) ---
  const pendingCountBeforeRun2 = mockDb.state.results.filter(
    (r) => r.trang_thai_duyet === 'PENDING_REVIEW'
  ).length;

  const run2Stats = await runCrawler(1, {
    db: mockDb,
    fetchImpl: mockFetch,
    delayMs: 0,
    docDelayMs: 0,
    forceFullCheck: true,
  });

  const run2 = mockDb.state.runs[1];
  assert.match(run2Stats.scanCode, /^SCAN-\d{8}-002$/);
  assert.equal(run2.moi, 0, 'Lần chạy thứ 2 không được sinh văn bản mới trùng');
  assert.equal(run2.co_thay_doi, 0, 'Lần chạy thứ 2 không được sinh thay đổi trùng');
  assert.equal(run2.khong_doi, 5, 'Toàn bộ 5 văn bản trên sitemap phải là UNCHANGED ở lần 2');

  const pendingCountAfterRun2 = mockDb.state.results.filter(
    (r) => r.trang_thai_duyet === 'PENDING_REVIEW'
  ).length;
  assert.equal(
    pendingCountAfterRun2,
    pendingCountBeforeRun2,
    'Lần chạy thứ 2 liên tiếp không được tạo thêm đề xuất PENDING_REVIEW trùng lặp'
  );
});

test('Kịch bản 8, 9, 10: Phê duyệt (APPROVE), Từ chối bắt buộc lý do (REJECT) và chặn xung đột phiên bản 409 VERSION_CONFLICT', async () => {
  const baseLaw = {
    id: 'nd_08_2022',
    type: 'nd',
    year: 2022,
    sort_date: '2022-01-10',
    so: '08/2022/NĐ-CP',
    ten: 'Nghị định 08/2022/NĐ-CP bản gốc v1',
    issuing_agency: 'Chính phủ',
    hieuluc: 'Đang có hiệu lực',
    status: 'con_hieu_luc',
    mo_ta: 'Bản gốc',
    dieu_khoang: [{ tieu_de: 'Điều 1', noi_dung: 'Nội dung v1.' }],
    link: 'https://www.luatmoitruong.vn/nghi-dinh-08-2022-nd-cp',
    last_crawled_mod: '2025-01-01',
    detection_source: 'crawler',
    verification_status: 'da_xac_minh',
  };

  const mockDb = createInMemoryScanDb([baseLaw]);

  // Quét lần 1 thu được phiên bản v2
  await runCrawler(1, {
    db: mockDb,
    delayMs: 0,
    docDelayMs: 0,
    fetchImpl: async (url) => {
      if (url.includes('sitemap-pages.xml')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            `<urlset><url><loc>https://www.luatmoitruong.vn/nghi-dinh-08-2022-nd-cp</loc><lastmod>2026-07-01</lastmod></url></urlset>`,
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          `<html><head><title>Nghị định 08/2022/NĐ-CP bản sửa đổi v2</title></head><body><main>Điều 1\nNội dung v2.</main></body></html>`,
      };
    },
  });

  // Quét lần 2 thu được phiên bản v3 mới hơn nữa
  await runCrawler(1, {
    db: mockDb,
    delayMs: 0,
    docDelayMs: 0,
    fetchImpl: async (url) => {
      if (url.includes('sitemap-pages.xml')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            `<urlset><url><loc>https://www.luatmoitruong.vn/nghi-dinh-08-2022-nd-cp</loc><lastmod>2026-07-05</lastmod></url></urlset>`,
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          `<html><head><title>Nghị định 08/2022/NĐ-CP bản sửa đổi v3</title></head><body><main>Điều 1. Quy định chung\nNội dung v3 mới nhất.</main></body></html>`,
      };
    },
  });

  const proposalV2 = mockDb.state.results[0];
  const proposalV3 = mockDb.state.results[1];

  // Kịch bản 9a: Từ chối không nhập lý do -> lỗi 400 REJECT_REASON_REQUIRED
  await assert.rejects(
    reviewScanResult(mockDb, {
      runId: proposalV2.lan_quet_id,
      resultId: proposalV2.id,
      action: 'REJECT',
      note: '   ',
      reviewerId: 1,
    }),
    (err) => err.statusCode === 400 && err.code === 'REJECT_REASON_REQUIRED'
  );

  // Kịch bản 8: Phê duyệt đề xuất v3 thành công -> cập nhật bản chính thức lên v3
  const approved = await reviewScanResult(mockDb, {
    runId: proposalV3.lan_quet_id,
    resultId: proposalV3.id,
    action: 'APPROVE',
    note: 'Đã đối chiếu Công báo đối với bản v3.',
    reviewerId: 1,
  });
  assert.equal(approved.trang_thai_duyet, REVIEW_STATUS.APPROVED);
  assert.equal(mockDb.state.laws[0].ten, 'Nghị định 08/2022/NĐ-CP bản sửa đổi v3');
  assert.equal(mockDb.state.laws[0].dieu_khoang[0].noi_dung, 'Nội dung v3 mới nhất.');

  // Kịch bản 10: Cố tình duyệt đề xuất cũ v2 (có hash_cu = v1, trong khi DB hiện là v3) -> 409 VERSION_CONFLICT
  await assert.rejects(
    reviewScanResult(mockDb, {
      runId: proposalV2.lan_quet_id,
      resultId: proposalV2.id,
      action: 'APPROVE',
      note: 'Duyệt nhầm bản cũ',
      reviewerId: 1,
    }),
    (err) => err.statusCode === 409 && err.code === 'VERSION_CONFLICT'
  );
  // Đảm bảo dữ liệu v3 không bị ghi đè lùi về v2
  assert.equal(mockDb.state.laws[0].ten, 'Nghị định 08/2022/NĐ-CP bản sửa đổi v3');

  // Kịch bản 9b: Từ chối đề xuất cũ v2 với lý do hợp lệ -> REJECTED
  const rejected = await reviewScanResult(mockDb, {
    runId: proposalV2.lan_quet_id,
    resultId: proposalV2.id,
    action: 'REJECT',
    note: 'Đã có bản sửa đổi v3 mới hơn được phê duyệt.',
    reviewerId: 1,
  });
  assert.equal(rejected.trang_thai_duyet, REVIEW_STATUS.REJECTED);
});

test('Kịch bản 11, 12, 15, 17: Tách lỗi FETCH_FAILED / PARSE_FAILED (PARTIAL), Sitemap chết (FAILED), Thử lại (RETRY bất biến lịch sử cũ) và phục hồi phiên kẹt', async () => {
  const mockDb = createInMemoryScanDb([]);

  // 1. Kịch bản 12: Sitemap chết hoàn toàn -> phiên quét FAILED và ghi loi_tong_quat
  await assert.rejects(
    runCrawler(1, {
      db: mockDb,
      delayMs: 0,
      docDelayMs: 0,
      fetchImpl: async () => ({ ok: false, status: 503, text: async () => 'Service Unavailable' }),
    })
  );
  assert.equal(mockDb.state.runs[0].trang_thai, SCAN_STATUS.FAILED);
  assert.match(mockDb.state.runs[0].loi_tong_quat, /HTTP Status: 503/);

  // 2. Kịch bản 11: 1 văn bản hợp lệ + 1 lỗi tải trang (HTTP 500) + 1 lỗi phân tích (HTML hỏng rỗng) -> PARTIAL
  let shouldFailFetch = true;
  let shouldFailParse = true;
  const partialFetch = async (url) => {
    if (url.includes('sitemap-pages.xml')) {
      return {
        ok: true,
        status: 200,
        text: async () => `
          <urlset>
            <url><loc>https://www.luatmoitruong.vn/thong-tu-10-2026-tt-bnnmt</loc></url>
            <url><loc>https://www.luatmoitruong.vn/thong-tu-11-2026-tt-bnnmt</loc></url>
            <url><loc>https://www.luatmoitruong.vn/thong-tu-12-2026-tt-bnnmt</loc></url>
          </urlset>`,
      };
    }
    if (url.includes('thong-tu-11-2026') && shouldFailFetch) {
      return { ok: false, status: 502, text: async () => 'Bad Gateway' };
    }
    if (url.includes('thong-tu-12-2026') && shouldFailParse) {
      return { ok: true, status: 200, text: async () => '   ' };
    }
    const code = url.includes('11-2026') ? '11' : url.includes('12-2026') ? '12' : '10';
    return {
      ok: true,
      status: 200,
      text: async () =>
        `<html><head><title>Thông tư ${code}/2026/TT-BNNMT</title></head><body><main>Điều 1. Quy định chi tiết số ${code}.</main></body></html>`,
    };
  };

  const partialStats = await runCrawler(1, {
    db: mockDb,
    fetchImpl: partialFetch,
    delayMs: 0,
    docDelayMs: 0,
  });
  const partialRun = mockDb.state.runs[1];
  assert.equal(partialStats.scanStatus, SCAN_STATUS.PARTIAL);
  assert.equal(partialRun.thanh_cong, 1);
  assert.equal(partialRun.that_bai, 2);

  const partialResults = mockDb.state.results.filter((r) => r.lan_quet_id === partialRun.id);
  assert.equal(
    partialResults.find((r) => r.url_nguon.includes('11-2026')).loai_ket_qua,
    RESULT_TYPE.FETCH_FAILED
  );
  assert.equal(
    partialResults.find((r) => r.url_nguon.includes('12-2026')).loai_ket_qua,
    RESULT_TYPE.PARSE_FAILED
  );

  // 3. Kịch bản 15: Thử lại các văn bản lỗi -> tạo phiên RETRY mới, giữ nguyên lịch sử lỗi ở phiên gốc
  shouldFailFetch = false;
  shouldFailParse = false;
  const retryStats = await retryFailedScanResults(mockDb, {
    runId: partialRun.id,
    userId: 1,
    runCrawlerFn: runCrawler,
    crawlerOptions: { fetchImpl: partialFetch, delayMs: 0, docDelayMs: 0 },
  });

  const retryRun = mockDb.state.runs[2];
  assert.equal(retryRun.loai_kich_hoat, SCAN_TRIGGER.RETRY);
  assert.equal(retryRun.lan_quet_goc_id, partialRun.id);
  assert.equal(retryStats.scanStatus, SCAN_STATUS.COMPLETED);
  assert.equal(retryRun.tong_so, 2);
  assert.equal(retryRun.moi, 2);
  assert.equal(retryRun.that_bai, 0);

  // Phiên gốc vẫn nguyên vẹn that_bai = 2 và 2 bản ghi lỗi cũ không bị xóa/sửa
  assert.equal(mockDb.state.runs[1].that_bai, 2);
  const origFailedStillIntact = mockDb.state.results.filter(
    (r) =>
      r.lan_quet_id === partialRun.id && ['FETCH_FAILED', 'PARSE_FAILED'].includes(r.loai_ket_qua)
  );
  assert.equal(origFailedStillIntact.length, 2);

  // 4. Kịch bản 17: Phục hồi phiên RUNNING bị treo quá thời gian và chặn chạy chồng
  mockDb.state.runs.push({
    id: 99,
    ma_lan_quet: 'SCAN-20260101-099',
    nguon_du_lieu: 'luatmoitruong.vn',
    loai_kich_hoat: 'MANUAL',
    trang_thai: 'RUNNING',
    bat_dau_luc: new Date().toISOString(),
  });
  await assert.rejects(
    runCrawler(1, { db: mockDb, fetchImpl: partialFetch, delayMs: 0, docDelayMs: 0 }),
    /CRAWLER_BUSY/
  );
  // Lùi thời gian phiên treo quá 45 phút -> tự động phục hồi sang FAILED
  mockDb.state.runs.find((r) => r.id === 99).bat_dau_luc = new Date(
    Date.now() - 45 * 60 * 1000
  ).toISOString();
  const recovered = await recoverStaleRunningScans(mockDb, { maxAgeMinutes: 30 });
  assert.equal(recovered.length, 1);
  assert.equal(mockDb.state.runs.find((r) => r.id === 99).trang_thai, 'FAILED');
});

test('Kịch bản 16 & Frontend: Kiểm chứng phân quyền API (401/403/200), không rò snapshot ở API danh sách và giao diện Vue đầy đủ', async () => {
  const mockDb = createInMemoryScanDb([]);
  await runCrawler(1, {
    db: mockDb,
    delayMs: 0,
    docDelayMs: 0,
    fetchImpl: async (url) => {
      if (url.includes('sitemap-pages.xml')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            `<urlset><url><loc>https://www.luatmoitruong.vn/thong-tu-77-2026-tt-bnnmt</loc></url></urlset>`,
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          `<html><head><title>Thông tư 77/2026/TT-BNNMT</title></head><body><main>Điều 1. Nội dung kiểm thử API.</main></body></html>`,
      };
    },
  });

  const origQuery = db.query.bind(db);
  db.query = mockDb.query;
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/crawler', crawlerRouter);
  const server = app.listen(0);
  const { port } = server.address();

  const staffToken = jwt.sign({ id: 2, username: 'staff1', role: 'staff' }, JWT_SECRET, {
    expiresIn: '1h',
  });
  const adminToken = jwt.sign({ id: 1, username: 'admin', role: 'admin' }, JWT_SECRET, {
    expiresIn: '1h',
  });

  try {
    // 1. Chưa đăng nhập -> 401
    const unauthRes = await fetch(`http://127.0.0.1:${port}/api/crawler/runs`);
    assert.equal(unauthRes.status, 401);

    // 2. Tài khoản staff không có quyền Admin -> 403
    const staffRes = await fetch(`http://127.0.0.1:${port}/api/crawler/runs`, {
      headers: { Cookie: `${COOKIE_NAME}=${staffToken}` },
    });
    assert.equal(staffRes.status, 403);

    // 3. Admin truy cập statistics, runs, results, result detail
    const statsRes = await fetch(`http://127.0.0.1:${port}/api/crawler/statistics`, {
      headers: { Cookie: `${COOKIE_NAME}=${adminToken}` },
    });
    assert.equal(statsRes.status, 200);
    const statsBody = await statsRes.json();
    assert.equal(statsBody.statistics.totalRuns, 1);
    assert.equal(statsBody.statistics.pendingReviewCount, 1);

    const listResultsRes = await fetch(`http://127.0.0.1:${port}/api/crawler/runs/1/results`, {
      headers: { Cookie: `${COOKIE_NAME}=${adminToken}` },
    });
    assert.equal(listResultsRes.status, 200);
    const listBody = await listResultsRes.json();
    assert.equal(listBody.results.length, 1);
    assert.equal(
      Object.prototype.hasOwnProperty.call(listBody.results[0], 'du_lieu_snapshot'),
      false,
      'API danh sách kết quả tuyệt đối không được trả du_lieu_snapshot nặng'
    );
    assert.equal(listBody.results[0].co_snapshot, true);

    const detailRes = await fetch(`http://127.0.0.1:${port}/api/crawler/runs/1/results/1`, {
      headers: { Cookie: `${COOKIE_NAME}=${adminToken}` },
    });
    assert.equal(detailRes.status, 200);
    const detailBody = await detailRes.json();
    assert.ok(detailBody.result.du_lieu_snapshot?.sau);
    assert.ok(Array.isArray(detailBody.result.diff?.clausesDiff));
  } finally {
    db.query = origQuery;
    await new Promise((resolve) => server.close(resolve));
  }

  // 4. Kiểm chứng thành phần giao diện Vue đã được tích hợp đủ điều hướng, so sánh song song/hợp nhất và không chứa dữ liệu mẫu cứng
  const rootDir = path.join(__dirname, '../..');
  const appVue = fs.readFileSync(path.join(rootDir, 'frontend/src/App.vue'), 'utf8');
  const adminTabVue = fs.readFileSync(
    path.join(rootDir, 'frontend/src/components/AdminTab.vue'),
    'utf8'
  );
  const panelVue = fs.readFileSync(
    path.join(rootDir, 'frontend/src/components/admin/AdminScanRunsPanel.vue'),
    'utf8'
  );
  const detailModalVue = fs.readFileSync(
    path.join(rootDir, 'frontend/src/components/admin/AdminScanRunDetailModal.vue'),
    'utf8'
  );
  const diffModalVue = fs.readFileSync(
    path.join(rootDir, 'frontend/src/components/admin/AdminScanDiffModal.vue'),
    'utf8'
  );

  assert.ok(!appVue.includes('/crawler-runs'), 'Sidebar không còn mục Quản lý lần quét độc lập');
  assert.ok(
    adminTabVue.includes('Đồng bộ dữ liệu pháp lý') && adminTabVue.includes('<AdminScanRunsPanel'),
    'AdminTab phải tích hợp Quản lý lần quét bên trong tab Đồng bộ dữ liệu pháp lý'
  );
  assert.ok(panelVue.includes('API.CRAWLER_STATISTICS') && panelVue.includes('API.CRAWLER_RUNS'));
  assert.ok(detailModalVue.includes('Thử lại') && detailModalVue.includes('crawlerRunRetry'));
  assert.ok(
    diffModalVue.includes('So sánh song song') &&
      diffModalVue.includes('So sánh hợp nhất') &&
      diffModalVue.includes('Phê duyệt & Áp dụng chính thức') &&
      diffModalVue.includes('Từ chối đề xuất')
  );
});
