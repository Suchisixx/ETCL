// Tuyến API GIS: cung cấp tìm kiếm địa điểm kết hợp dữ liệu nội bộ ETCL và proxy Photon (OpenStreetMap).

const express = require('express');
const router = express.Router();
const db = require('../config/db');
const logger = require('../utils/logger');
const { createGeocodeRateLimiter } = require('../middleware/rate-limit');
const { searchGisLocations } = require('../services/gis-geocode-service');

const geocodeRateLimiter = createGeocodeRateLimiter();

// GET /api/gis/geocode/search — tìm kiếm địa điểm (ưu tiên dữ liệu nội bộ ETCL, dự phòng Photon OSM)
router.get('/geocode/search', geocodeRateLimiter, async (req, res) => {
  try {
    const { q, limit, province, ward, lat, lng, bbox } = req.query;
    const data = await searchGisLocations({
      db,
      query: q,
      limit,
      province,
      ward,
      lat: lat !== undefined ? Number(lat) : null,
      lng: lng !== undefined ? Number(lng) : null,
      bbox: typeof bbox === 'string' ? bbox : '',
    });

    return res.json({
      success: true,
      ...data,
    });
  } catch (error) {
    if (error && Number.isFinite(error.status)) {
      return res.status(error.status).json({
        code: error.code || 'INVALID_GEOCODE_REQUEST',
        error: error.message,
      });
    }
    logger.error('Lỗi tìm kiếm địa điểm GIS:', error);
    return res.status(500).json({
      error: 'Không thể tìm kiếm địa điểm lúc này. Vui lòng chọn trực tiếp trên bản đồ.',
    });
  }
});

module.exports = router;
