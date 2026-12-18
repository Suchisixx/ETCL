// Khởi tạo an toàn hai bảng tiếng Việt không dấu phục vụ Quản lý lần quét Crawler:
// 1. `lich_su_lan_quet` — thông tin tổng quan, trạng thái và bộ đếm từng phiên quét
// 2. `ket_qua_lan_quet` — kết quả chi tiết từng văn bản, 3 cờ thay đổi độc lập và snapshot trước/sau

async function ensureCrawlerScanSchema(db) {
  const parentCheck = await db.query(
    `SELECT
       EXISTS (
         SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'nguoi_dung' AND c.relkind IN ('r', 'p')
       ) AS has_nguoi_dung,
       EXISTS (
         SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'luat' AND c.relkind IN ('r', 'p')
       ) AS has_luat`
  );

  const userRef = parentCheck.rows?.[0]?.has_nguoi_dung ? 'nguoi_dung(ma_nguoi_dung)' : 'users(id)';
  const lawRef = parentCheck.rows?.[0]?.has_luat ? 'luat(ma_luat)' : 'laws(id)';

  await db.query(`
    CREATE TABLE IF NOT EXISTS lich_su_lan_quet (
      id BIGSERIAL PRIMARY KEY,
      ma_lan_quet VARCHAR(50) NOT NULL UNIQUE,
      nguon_du_lieu VARCHAR(255) NOT NULL DEFAULT 'luatmoitruong.vn',
      loai_kich_hoat VARCHAR(30) NOT NULL DEFAULT 'MANUAL'
        CHECK (loai_kich_hoat IN ('MANUAL', 'SCHEDULED', 'RETRY')),
      lan_quet_goc_id BIGINT NULL REFERENCES lich_su_lan_quet(id) ON DELETE SET NULL,
      nguoi_thuc_hien BIGINT NULL REFERENCES ${userRef} ON DELETE SET NULL,
      trang_thai VARCHAR(30) NOT NULL DEFAULT 'RUNNING'
        CHECK (trang_thai IN ('RUNNING', 'COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED')),
      bat_dau_luc TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ket_thuc_luc TIMESTAMPTZ NULL,
      thoi_gian_chay_ms BIGINT NOT NULL DEFAULT 0,
      tong_so INTEGER NOT NULL DEFAULT 0,
      moi INTEGER NOT NULL DEFAULT 0,
      khong_doi INTEGER NOT NULL DEFAULT 0,
      thay_doi_thong_tin INTEGER NOT NULL DEFAULT 0,
      thay_doi_noi_dung INTEGER NOT NULL DEFAULT 0,
      thay_doi_hieu_luc INTEGER NOT NULL DEFAULT 0,
      co_thay_doi INTEGER NOT NULL DEFAULT 0,
      mat_nguon INTEGER NOT NULL DEFAULT 0,
      thanh_cong INTEGER NOT NULL DEFAULT 0,
      that_bai INTEGER NOT NULL DEFAULT 0,
      nhat_ky_buoc JSONB NOT NULL DEFAULT '[]'::jsonb,
      loi_tong_quat TEXT NULL,
      tao_luc TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_lich_su_lan_quet_bat_dau_luc
      ON lich_su_lan_quet (bat_dau_luc DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_lich_su_lan_quet_trang_thai
      ON lich_su_lan_quet (trang_thai);
    CREATE INDEX IF NOT EXISTS idx_lich_su_lan_quet_nguon_du_lieu
      ON lich_su_lan_quet (nguon_du_lieu);

    CREATE TABLE IF NOT EXISTS ket_qua_lan_quet (
      id BIGSERIAL PRIMARY KEY,
      lan_quet_id BIGINT NOT NULL REFERENCES lich_su_lan_quet(id) ON DELETE CASCADE,
      ket_qua_goc_id BIGINT NULL REFERENCES ket_qua_lan_quet(id) ON DELETE SET NULL,
      van_ban_id VARCHAR(120) NULL REFERENCES ${lawRef} ON DELETE SET NULL,
      so_hieu VARCHAR(100) NULL,
      tieu_de TEXT NULL,
      url_nguon TEXT NOT NULL,
      url_chuan_hoa TEXT NOT NULL,
      loai_ket_qua VARCHAR(30) NOT NULL
        CHECK (loai_ket_qua IN (
          'NEW',
          'UNCHANGED',
          'METADATA_CHANGED',
          'CONTENT_CHANGED',
          'STATUS_CHANGED',
          'FETCH_FAILED',
          'PARSE_FAILED',
          'SOURCE_MISSING'
        )),
      co_thay_doi_thong_tin BOOLEAN NOT NULL DEFAULT FALSE,
      co_thay_doi_noi_dung BOOLEAN NOT NULL DEFAULT FALSE,
      co_thay_doi_hieu_luc BOOLEAN NOT NULL DEFAULT FALSE,
      hash_cu VARCHAR(64) NULL,
      hash_moi VARCHAR(64) NULL,
      thay_doi_thong_tin JSONB NOT NULL DEFAULT '{}'::jsonb,
      du_lieu_snapshot JSONB NULL,
      tom_tat_thay_doi TEXT NULL,
      trang_thai_duyet VARCHAR(30) NOT NULL DEFAULT 'NOT_REQUIRED'
        CHECK (trang_thai_duyet IN ('NOT_REQUIRED', 'PENDING_REVIEW', 'APPROVED', 'REJECTED')),
      nguoi_duyet BIGINT NULL REFERENCES ${userRef} ON DELETE SET NULL,
      duyet_luc TIMESTAMPTZ NULL,
      ghi_chu_duyet TEXT NULL,
      loi TEXT NULL,
      thoi_gian_quet TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (lan_quet_id, url_chuan_hoa)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uq_ket_qua_lan_quet_van_ban
      ON ket_qua_lan_quet (lan_quet_id, van_ban_id)
      WHERE van_ban_id IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_ket_qua_lan_quet_lan_quet_id
      ON ket_qua_lan_quet (lan_quet_id, id ASC);
    CREATE INDEX IF NOT EXISTS idx_ket_qua_lan_quet_van_ban_id
      ON ket_qua_lan_quet (van_ban_id);
    CREATE INDEX IF NOT EXISTS idx_ket_qua_lan_quet_loai_ket_qua
      ON ket_qua_lan_quet (loai_ket_qua);
    CREATE INDEX IF NOT EXISTS idx_ket_qua_lan_quet_trang_thai_duyet
      ON ket_qua_lan_quet (trang_thai_duyet);
  `);
}

async function recoverStaleRunningScans(db, { maxAgeMinutes = 30 } = {}) {
  const safeMinutes = Math.max(1, Number(maxAgeMinutes) || 30);
  const res = await db.query(
    `UPDATE lich_su_lan_quet
     SET trang_thai = 'FAILED',
         ket_thuc_luc = CURRENT_TIMESTAMP,
         thoi_gian_chay_ms = GREATEST(
           0,
           FLOOR(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - bat_dau_luc)) * 1000)::bigint
         ),
         loi_tong_quat = COALESCE(
           loi_tong_quat,
           'Phiên quét RUNNING bị gián đoạn do khởi động lại máy chủ hoặc quá thời gian chờ.'
         )
     WHERE trang_thai = 'RUNNING'
       AND bat_dau_luc < CURRENT_TIMESTAMP - ($1::int * INTERVAL '1 minute')
     RETURNING id, ma_lan_quet`,
    [safeMinutes]
  );
  return res.rows || [];
}

module.exports = {
  ensureCrawlerScanSchema,
  recoverStaleRunningScans,
};
