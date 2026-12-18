// Dịch vụ tìm kiếm địa điểm GIS kết hợp:
// 1. Ưu tiên tìm kiếm trong dữ liệu nội bộ ETCL (gis_layers / lop_ban_do và projects / du_an đã lưu tọa độ).
// 2. Khi dữ liệu nội bộ không có kết quả phù hợp, gọi proxy tới dịch vụ Photon (OpenStreetMap).
// Có cache TTL 10 phút, timeout an toàn, chuẩn hóa schema thống nhất và không tự tạo polygon giả.

const defaultDb = require('../config/db');
const logger = require('../utils/logger');
const { getAllGisLayersWithDb } = require('./spatial-gis-service');

const MIN_QUERY_LENGTH = 3;
const MAX_QUERY_LENGTH = 120;
const DEFAULT_LIMIT = 7;
const MAX_LIMIT = 8;
const DEFAULT_PHOTON_URL = 'https://photon.komoot.io/api/';
const DEFAULT_TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_SIZE = 300;
const VIETNAM_BBOX = '102.14,8.18,109.46,23.39';

const geocodeCache = new Map();

function normalizeViText(value) {
  if (!value) return '';
  return String(value)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim();
}

function isValidVietnamCoordinate(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  return lat >= 7.5 && lat <= 24.0 && lng >= 101.8 && lng <= 110.5;
}

function mapOsmCategory(props = {}) {
  const key = String(props.osm_key || '').toLowerCase();
  const val = String(props.osm_value || '').toLowerCase();
  const nameNorm = normalizeViText(props.name || '');

  if (
    val === 'industrial' ||
    key === 'industrial' ||
    nameNorm.includes('khu cong nghiep') ||
    nameNorm.includes('cum cong nghiep') ||
    nameNorm.includes('kcn ') ||
    nameNorm.startsWith('kcn')
  ) {
    return { category: 'industrial', categoryLabel: 'KCN / Cụm CN', isIndustrialPark: true };
  }
  if (key === 'highway' || val === 'residential' || val === 'road') {
    return { category: 'road', categoryLabel: 'Tuyến đường', isIndustrialPark: false };
  }
  if (key === 'boundary' || key === 'place') {
    return { category: 'admin', categoryLabel: 'Khu vực / Địa bàn', isIndustrialPark: false };
  }
  if (key === 'building' || key === 'amenity' || key === 'office' || key === 'shop') {
    return { category: 'facility', categoryLabel: 'Cơ sở / Địa điểm', isIndustrialPark: false };
  }
  return { category: 'place', categoryLabel: 'Địa điểm', isIndustrialPark: false };
}

function buildPhotonAddress(props = {}) {
  const parts = [];
  const streetLine = [props.housenumber, props.street].filter(Boolean).join(' ').trim();
  if (streetLine) parts.push(streetLine);
  if (props.district) parts.push(props.district);
  if (props.city && props.city !== props.district) parts.push(props.city);
  if (props.county && props.county !== props.city && props.county !== props.district) {
    parts.push(props.county);
  }
  if (props.state && props.state !== props.city) parts.push(props.state);
  return parts.join(', ');
}

function normalizePhotonFeature(feature, idx) {
  const coords = feature?.geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const lng = Number(coords[0]);
  const lat = Number(coords[1]);
  if (!isValidVietnamCoordinate(lat, lng)) return null;

  const props = feature.properties || {};
  const address = buildPhotonAddress(props);
  const name = String(props.name || address || '').trim();
  if (!name) return null;

  const displayName = address && address !== name ? `${name}, ${address}` : name;
  const cat = mapOsmCategory(props);

  return {
    id: `osm_${props.osm_type || 'N'}_${props.osm_id || idx}_${lat.toFixed(5)}_${lng.toFixed(5)}`,
    name,
    displayName,
    address: address || props.state || props.country || 'Việt Nam',
    category: cat.category,
    categoryLabel: cat.categoryLabel,
    source: 'OpenStreetMap',
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    province: props.state || props.city || null,
    isIndustrialPark: cat.isIndustrialPark,
  };
}

async function searchInternalLocations(db, { query, province = '', limit = DEFAULT_LIMIT } = {}) {
  const cleanQ = normalizeViText(query);
  if (!cleanQ) return [];
  const provNorm = normalizeViText(String(province || '').replace(/^(Thành phố|Tỉnh)\s+/i, ''));
  const tokens = cleanQ.split(' ').filter(Boolean);
  const matches = [];

  // 1. Tìm trong lớp bản đồ nội bộ (KCN, vùng nhạy cảm)
  try {
    const layers = await getAllGisLayersWithDb({ db });
    const allLayers = [
      ...(layers?.industrialParks || []).map((item) => ({ ...item, _kind: 'kcn' })),
      ...(layers?.sensitiveZones || []).map((item) => ({ ...item, _kind: 'sensitive' })),
    ];

    for (const item of allLayers) {
      const lat = Number(item.lat);
      const lng = Number(item.lng);
      if (!isValidVietnamCoordinate(lat, lng)) continue;

      const haystack = normalizeViText(`${item.name || ''} ${item.province || ''}`);
      const isMatch = tokens.every((t) => haystack.includes(t));
      if (!isMatch) continue;

      const itemProvNorm = normalizeViText(item.province || '');
      const provScore = provNorm && itemProvNorm.includes(provNorm) ? 20 : 0;
      const prefixScore = normalizeViText(item.name || '').startsWith(cleanQ) ? 10 : 0;

      matches.push({
        score: 100 + provScore + prefixScore + (item._kind === 'kcn' ? 5 : 0),
        item: {
          id: `etcl_layer_${item.id}`,
          name: item.name,
          displayName: item.province ? `${item.name}, ${item.province}` : item.name,
          address: item.province || 'Dữ liệu GIS nội bộ ETCL',
          category: item._kind === 'kcn' ? 'industrial' : 'sensitive',
          categoryLabel: item._kind === 'kcn' ? 'KCN (ETCL)' : 'Vùng nhạy cảm (ETCL)',
          source: 'ETCL',
          lat: Number(lat.toFixed(6)),
          lng: Number(lng.toFixed(6)),
          radiusKm: item.radiusKm ? Number(item.radiusKm) : null,
          province: item.province || null,
          isIndustrialPark: item._kind === 'kcn',
        },
      });
    }
  } catch (err) {
    logger.warn('Không thể tìm kiếm lớp GIS nội bộ:', err.message);
  }

  // 2. Tìm trong các dự án / cơ sở đã lưu tọa độ trong hệ thống
  try {
    const projRes = await db.query(
      `SELECT id, name, dia_chi_hien_thi, quan_huyen, phuong_xa, latitude, longitude
       FROM projects
       WHERE latitude IS NOT NULL AND longitude IS NOT NULL
       ORDER BY id DESC
       LIMIT 300`
    );

    for (const row of projRes.rows || []) {
      const lat = Number(row.latitude);
      const lng = Number(row.longitude);
      if (!isValidVietnamCoordinate(lat, lng)) continue;

      const addressParts = [row.dia_chi_hien_thi, row.phuong_xa, row.quan_huyen]
        .filter(Boolean)
        .join(', ');
      const haystack = normalizeViText(`${row.name || ''} ${addressParts}`);
      if (!tokens.every((t) => haystack.includes(t))) continue;

      const provScore = provNorm && haystack.includes(provNorm) ? 15 : 0;
      matches.push({
        score: 80 + provScore,
        item: {
          id: `etcl_project_${row.id}`,
          name: row.name,
          displayName: addressParts ? `${row.name} — ${addressParts}` : row.name,
          address: addressParts || 'Hồ sơ dự án đã lưu trong ETCL',
          category: 'facility',
          categoryLabel: 'Cơ sở đã lưu (ETCL)',
          source: 'ETCL',
          lat: Number(lat.toFixed(6)),
          lng: Number(lng.toFixed(6)),
          radiusKm: null,
          province: null,
          isIndustrialPark: normalizeViText(addressParts).includes('khu cong nghiep'),
        },
      });
    }
  } catch {
    // Bỏ qua nếu môi trường test đơn vị tối giản không có bảng projects
  }

  matches.sort((a, b) => b.score - a.score);
  return matches.slice(0, limit).map((m) => m.item);
}

function getCacheEntry(key) {
  const entry = geocodeCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > CACHE_TTL_MS) {
    geocodeCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCacheEntry(key, data) {
  if (geocodeCache.size >= MAX_CACHE_SIZE) {
    const oldestKey = geocodeCache.keys().next().value;
    if (oldestKey) geocodeCache.delete(oldestKey);
  }
  geocodeCache.set(key, { timestamp: Date.now(), data });
}

function clearGeocodeCache() {
  geocodeCache.clear();
}

async function searchPhotonLocations({
  query,
  province = '',
  ward = '',
  lat = null,
  lng = null,
  bbox = '',
  limit = DEFAULT_LIMIT,
  fetchImpl = fetch,
} = {}) {
  const provider = String(process.env.GIS_GEOCODE_PROVIDER || 'photon')
    .trim()
    .toLowerCase();
  if (provider === 'disabled' || provider === 'none') {
    return { results: [], degraded: false };
  }

  const baseUrl = String(process.env.GIS_GEOCODE_BASE_URL || DEFAULT_PHOTON_URL).trim();
  const timeoutMs = Math.max(
    1000,
    Number.parseInt(process.env.GIS_GEOCODE_TIMEOUT_MS, 10) || DEFAULT_TIMEOUT_MS
  );

  // Ghép ngữ cảnh hành chính nếu từ khóa chưa chứa tên tỉnh/phường để tăng độ chính xác tại Việt Nam
  let scopedQuery = String(query || '').trim();
  const queryNorm = normalizeViText(scopedQuery);
  const cleanWard = String(ward || '').trim();
  const cleanProv = String(province || '')
    .replace(/^(Thành phố|Tỉnh)\s+/i, '')
    .trim();

  if (cleanWard && !queryNorm.includes(normalizeViText(cleanWard))) {
    scopedQuery += `, ${cleanWard}`;
  }
  if (cleanProv && !queryNorm.includes(normalizeViText(cleanProv))) {
    scopedQuery += `, ${cleanProv}`;
  }

  const safeLimit = Math.min(MAX_LIMIT, Math.max(1, Number(limit) || DEFAULT_LIMIT));
  const cacheKey = JSON.stringify({
    provider,
    q: normalizeViText(scopedQuery),
    lat: Number.isFinite(Number(lat)) ? Number(lat).toFixed(2) : null,
    lng: Number.isFinite(Number(lng)) ? Number(lng).toFixed(2) : null,
    bbox: bbox || VIETNAM_BBOX,
    limit: safeLimit,
  });

  const cached = getCacheEntry(cacheKey);
  if (cached) {
    return { results: cached, degraded: false, fromCache: true };
  }

  const buildUrl = (qStr, overrideBbox = '') => {
    const u = new URL(baseUrl);
    u.searchParams.set('q', qStr);
    u.searchParams.set('limit', String(safeLimit));
    u.searchParams.set('bbox', overrideBbox || bbox || VIETNAM_BBOX);
    if (Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))) {
      u.searchParams.set('lat', String(Number(lat).toFixed(5)));
      u.searchParams.set('lon', String(Number(lng).toFixed(5)));
    }
    return u.toString();
  };

  const fetchJson = async (targetUrl) => {
    const res = await fetchImpl(targetUrl, {
      headers: {
        'User-Agent': 'ETC-LegalHub-GIS/1.0',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res || !res.ok) {
      throw new Error(`GEOCODE_HTTP_${res ? res.status : 'NO_RESPONSE'}`);
    }
    return res.json();
  };

  try {
    let payload = await fetchJson(buildUrl(scopedQuery));
    let features = Array.isArray(payload?.features) ? payload.features : [];

    // Nếu gộp cả phường + tỉnh hoặc bbox hẹp không có kết quả, nới lỏng về phạm vi tỉnh/toàn quốc (vẫn giữ lat/lon ưu tiên vùng gần)
    if (
      features.length === 0 &&
      (scopedQuery !== String(query || '').trim() || (bbox && bbox !== VIETNAM_BBOX))
    ) {
      const relaxedQuery = cleanProv
        ? `${String(query || '').trim()}, ${cleanProv}`
        : String(query || '').trim();
      payload = await fetchJson(buildUrl(relaxedQuery, VIETNAM_BBOX));
      features = Array.isArray(payload?.features) ? payload.features : [];
    }

    const normalized = features
      .map((f, idx) => normalizePhotonFeature(f, idx))
      .filter(Boolean)
      .slice(0, safeLimit);

    setCacheEntry(cacheKey, normalized);
    return { results: normalized, degraded: false, fromCache: false };
  } catch (err) {
    logger.warn('Dịch vụ geocoding Photon không khả dụng hoặc quá thời gian chờ:', err.message);
    return { results: [], degraded: true, error: err.message };
  }
}

async function searchGisLocations({
  db = defaultDb,
  query,
  province = '',
  ward = '',
  lat = null,
  lng = null,
  bbox = '',
  limit = DEFAULT_LIMIT,
  fetchImpl = fetch,
} = {}) {
  const cleanQuery = String(query || '').trim();
  if (cleanQuery.length < MIN_QUERY_LENGTH || cleanQuery.length > MAX_QUERY_LENGTH) {
    const err = new Error(
      `Từ khóa tìm kiếm phải có độ dài từ ${MIN_QUERY_LENGTH} đến ${MAX_QUERY_LENGTH} ký tự.`
    );
    err.status = 400;
    err.code = 'INVALID_GEOCODE_QUERY';
    throw err;
  }

  const safeLimit = Math.min(MAX_LIMIT, Math.max(1, Number.parseInt(limit, 10) || DEFAULT_LIMIT));
  const internalResults = await searchInternalLocations(db, {
    query: cleanQuery,
    province,
    limit: safeLimit,
  });

  // Ưu tiên dữ liệu nội bộ ETCL: nếu đã có kết quả nội bộ phù hợp thì trả ngay, không lạm dụng máy chủ công cộng
  if (internalResults.length > 0) {
    return {
      results: internalResults,
      meta: {
        query: cleanQuery,
        total: internalResults.length,
        internalCount: internalResults.length,
        externalCount: 0,
        provider: 'etcl_internal',
        externalDegraded: false,
        attributionRequired: false,
      },
    };
  }

  const photonRes = await searchPhotonLocations({
    query: cleanQuery,
    province,
    ward,
    lat,
    lng,
    bbox,
    limit: safeLimit,
    fetchImpl,
  });

  return {
    results: photonRes.results,
    meta: {
      query: cleanQuery,
      total: photonRes.results.length,
      internalCount: 0,
      externalCount: photonRes.results.length,
      provider: process.env.GIS_GEOCODE_PROVIDER || 'photon',
      externalDegraded: Boolean(photonRes.degraded),
      attributionRequired: photonRes.results.length > 0,
    },
  };
}

module.exports = {
  MIN_QUERY_LENGTH,
  MAX_QUERY_LENGTH,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  VIETNAM_BBOX,
  normalizeViText,
  normalizePhotonFeature,
  searchInternalLocations,
  searchPhotonLocations,
  searchGisLocations,
  clearGeocodeCache,
};
