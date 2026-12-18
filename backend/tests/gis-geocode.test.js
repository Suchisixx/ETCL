// Kiểm thử dịch vụ & API tìm kiếm địa điểm GIS (ưu tiên dữ liệu nội bộ ETCL và proxy Photon OpenStreetMap).

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const db = require('../config/db');
const gisRouter = require('../routes/gis');
const { invalidateRuleCache } = require('../services/rule-cache');
const {
  searchGisLocations,
  normalizePhotonFeature,
  clearGeocodeCache,
} = require('../services/gis-geocode-service');

test('normalizePhotonFeature chuẩn hóa tọa độ [lng, lat] GeoJSON của Photon và loại bỏ bản ghi thiếu tọa độ hoặc ngoài vùng', () => {
  const valid = normalizePhotonFeature(
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [106.7521, 10.6352] },
      properties: {
        osm_id: 1001,
        osm_type: 'W',
        osm_key: 'landuse',
        osm_value: 'industrial',
        name: 'Khu công nghiệp Hiệp Phước',
        district: 'Nhà Bè',
        city: 'Thành phố Hồ Chí Minh',
        state: 'Thành phố Hồ Chí Minh',
        countrycode: 'VN',
      },
    },
    0
  );
  assert.ok(valid);
  assert.equal(valid.source, 'OpenStreetMap');
  assert.equal(valid.lat, 10.6352);
  assert.equal(valid.lng, 106.7521);
  assert.equal(valid.isIndustrialPark, true);

  const missingCoords = normalizePhotonFeature(
    { type: 'Feature', geometry: { type: 'Point', coordinates: [] }, properties: { name: 'ABC' } },
    1
  );
  assert.equal(missingCoords, null);

  const outsideVietnam = normalizePhotonFeature(
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [2.3522, 48.8566] },
      properties: { name: 'Paris' },
    },
    2
  );
  assert.equal(outsideVietnam, null);
});

test('searchGisLocations ưu tiên dữ liệu nội bộ ETCL (KCN + dự án đã lưu) và không gọi Photon khi đã có kết quả nội bộ', async () => {
  clearGeocodeCache();
  invalidateRuleCache();
  let photonCalled = false;

  const mockDb = {
    async query(sql) {
      const s = String(sql || '');
      if (s.includes('FROM gis_layers') || s.includes('FROM lop_ban_do')) {
        return {
          rows: [
            {
              id: 'kcn_hiep_phuoc',
              layer_type: 'INDUSTRIAL_PARK',
              name: 'Khu công nghiệp Hiệp Phước',
              latitude: 10.635,
              longitude: 106.752,
              radius_km: 3.5,
              province: 'TP. Hồ Chí Minh',
              geometry_json: null,
              verification_status: 'VERIFIED',
              publication_status: 'PUBLISHED',
              source_document: 'ETCL',
            },
          ],
        };
      }
      if (s.includes('FROM projects')) {
        return {
          rows: [
            {
              id: 55,
              name: 'Nhà máy Chế biến Thủy sản Hiệp Phước',
              dia_chi_hien_thi: 'Lô B4, KCN Hiệp Phước, Nhà Bè, TP.HCM',
              quan_huyen: 'Nhà Bè',
              phuong_xa: 'Xã Hiệp Phước',
              latitude: 10.6361,
              longitude: 106.7532,
            },
          ],
        };
      }
      return { rows: [] };
    },
  };

  const res = await searchGisLocations({
    db: mockDb,
    query: 'Hiệp Phước',
    province: 'Thành phố Hồ Chí Minh',
    fetchImpl: async () => {
      photonCalled = true;
      return { ok: true, json: async () => ({ features: [] }) };
    },
  });

  assert.equal(photonCalled, false, 'Không gọi Photon khi đã tìm thấy kết quả nội bộ ETCL');
  assert.equal(res.results.length, 2);
  assert.ok(res.results.every((r) => r.source === 'ETCL'));
  assert.equal(res.meta.internalCount, 2);
  assert.equal(res.meta.externalCount, 0);
});

test('searchGisLocations gọi Photon khi nội bộ không có, cache truy vấn lặp và chịu lỗi timeout an toàn', async () => {
  clearGeocodeCache();
  invalidateRuleCache();
  const emptyInternalDb = {
    async query(sql) {
      if (String(sql).includes('FROM gis_layers')) {
        return { rows: [] };
      }
      return { rows: [] };
    },
  };

  let fetchCount = 0;
  const mockPhotonFetch = async (url) => {
    fetchCount++;
    assert.ok(String(url).includes('photon.komoot.io/api/'));
    assert.ok(!String(url).includes('lang=vi'), 'Không gửi lang=vi làm Photon trả 400');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [106.6952, 10.7769] },
            properties: {
              osm_id: 2002,
              osm_type: 'W',
              osm_key: 'highway',
              osm_value: 'primary',
              name: 'Đường Nguyễn Thị Minh Khai',
              district: 'Quận 1',
              state: 'Thành phố Hồ Chí Minh',
            },
          },
        ],
      }),
    };
  };

  const first = await searchGisLocations({
    db: emptyInternalDb,
    query: 'Nguyễn Thị Minh Khai',
    province: 'Thành phố Hồ Chí Minh',
    fetchImpl: mockPhotonFetch,
  });
  assert.equal(first.results.length, 1);
  assert.equal(first.results[0].source, 'OpenStreetMap');
  assert.equal(first.meta.attributionRequired, true);
  assert.equal(fetchCount, 1);

  const second = await searchGisLocations({
    db: emptyInternalDb,
    query: 'Nguyễn Thị Minh Khai',
    province: 'Thành phố Hồ Chí Minh',
    fetchImpl: mockPhotonFetch,
  });
  assert.equal(second.results.length, 1);
  assert.equal(fetchCount, 1, 'Truy vấn lặp phải dùng cache, không gọi lại Photon');

  // Kiểm tra lỗi mạng / timeout Photon không làm sập dịch vụ
  clearGeocodeCache();
  const degraded = await searchGisLocations({
    db: emptyInternalDb,
    query: 'Địa điểm không kết nối được',
    fetchImpl: async () => {
      throw new Error('ETIMEDOUT');
    },
  });
  assert.equal(degraded.results.length, 0);
  assert.equal(degraded.meta.externalDegraded, true);
});

test('GET /api/gis/geocode/search kiểm tra độ dài từ khóa (< 3 ký tự trả 400) và trả kết quả hợp lệ', async () => {
  clearGeocodeCache();
  invalidateRuleCache();
  const origQuery = db.query.bind(db);
  db.query = async (sql) => {
    if (String(sql).includes('FROM gis_layers')) {
      return {
        rows: [
          {
            id: 'kcn_vsip_1',
            layer_type: 'INDUSTRIAL_PARK',
            name: 'Khu công nghiệp VSIP I Bình Dương',
            latitude: 10.931,
            longitude: 106.716,
            radius_km: 2.8,
            province: 'Bình Dương',
            geometry_json: null,
            verification_status: 'VERIFIED',
            publication_status: 'PUBLISHED',
            source_document: 'ETCL',
          },
        ],
      };
    }
    return { rows: [] };
  };

  const app = express();
  app.use('/api/gis', gisRouter);
  const server = app.listen(0);
  const { port } = server.address();

  try {
    const shortRes = await fetch(`http://127.0.0.1:${port}/api/gis/geocode/search?q=ab`);
    assert.equal(shortRes.status, 400);

    const okRes = await fetch(
      `http://127.0.0.1:${port}/api/gis/geocode/search?q=${encodeURIComponent('VSIP')}`
    );
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.success, true);
    assert.equal(body.results.length, 1);
    assert.equal(body.results[0].source, 'ETCL');
  } finally {
    db.query = origQuery;
    await new Promise((resolve) => server.close(resolve));
  }
});
