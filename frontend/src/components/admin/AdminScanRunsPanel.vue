<script setup>
// Phân hệ Quản lý lần quét Crawler: thống kê tổng quan, bộ lọc lịch sử phiên quét, kích hoạt quét mới, mở chi tiết và kiểm duyệt phiên bản.
import { ref, computed, onMounted } from 'vue';
import { API } from '../../utils/constants.js';
import { apiFetch } from '../../services/apiClient.js';
import { getCrawlerScanStatusMeta, getCrawlerTriggerLabel } from '../../utils/legalLabels.js';
import AdminScanRunDetailModal from './AdminScanRunDetailModal.vue';
import AdminScanDiffModal from './AdminScanDiffModal.vue';

defineProps({
  standalone: { type: Boolean, default: false },
  embedded: { type: Boolean, default: false },
  canTriggerScan: { type: Boolean, default: true },
});

const emit = defineEmits(['scan-completed', 'back']);

const loading = ref(false);
const triggering = ref(false);
const isRunningServer = ref(false);
const errorMsg = ref('');
const statusBanner = ref(null);
const filtersExpanded = ref(true);

const stats = ref({
  totalRuns: 0,
  runningRuns: 0,
  completedRuns: 0,
  partialRuns: 0,
  failedRuns: 0,
  totalNewDocs: 0,
  totalChangedDocs: 0,
  totalFailedDocs: 0,
  pendingReviewCount: 0,
  latestRun: null,
});

const runs = ref([]);
const pagination = ref({ page: 1, limit: 15, total: 0, totalPages: 1 });

const filters = ref({
  search: '',
  status: '',
  triggerType: '',
  source: '',
  actor: '',
  fromDate: '',
  toDate: '',
});

const activeFilterCount = computed(() => {
  return Object.values(filters.value).filter((v) => String(v || '').trim() !== '').length;
});

const selectedRunId = ref(null);
const showRunDetailModal = ref(false);
const detailModalRef = ref(null);

const diffRunId = ref(null);
const diffResultId = ref(null);
const showDiffModal = ref(false);

const formatDateTime = (v) => {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString('vi-VN');
};

const formatDuration = (ms) => {
  const n = Number(ms || 0);
  if (n < 1000) return `${n} ms`;
  return `${(n / 1000).toFixed(2)}s`;
};

const fetchStatistics = async () => {
  try {
    const res = await apiFetch(API.CRAWLER_STATISTICS);
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.statistics) {
      stats.value = { ...stats.value, ...data.statistics };
      isRunningServer.value = Boolean(data.isRunning || data.statistics.runningRuns > 0);
    }
  } catch {
    // Đã xử lý tập trung qua bảng danh sách
  }
};

const fetchRuns = async (targetPage = 1) => {
  loading.value = true;
  errorMsg.value = '';
  try {
    const params = new URLSearchParams({
      page: String(targetPage),
      limit: String(pagination.value.limit || 15),
    });
    if (filters.value.search.trim()) params.set('search', filters.value.search.trim());
    if (filters.value.status) params.set('status', filters.value.status);
    if (filters.value.triggerType) params.set('triggerType', filters.value.triggerType);
    if (filters.value.source.trim()) params.set('source', filters.value.source.trim());
    if (filters.value.actor.trim()) params.set('actor', filters.value.actor.trim());
    if (filters.value.fromDate) params.set('fromDate', filters.value.fromDate);
    if (filters.value.toDate) params.set('toDate', filters.value.toDate);

    const res = await apiFetch(`${API.CRAWLER_RUNS}?${params.toString()}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      errorMsg.value = data.error || 'Không thể tải danh sách lịch sử các lần quét.';
      return;
    }
    runs.value = Array.isArray(data.runs) ? data.runs : [];
    pagination.value = data.pagination || { page: 1, limit: 15, total: 0, totalPages: 1 };
    isRunningServer.value = Boolean(data.isRunning);
  } catch {
    errorMsg.value = 'Mất kết nối máy chủ khi tải lịch sử các lần quét.';
  } finally {
    loading.value = false;
  }
};

const refreshAll = async (page = 1) => {
  await Promise.all([fetchStatistics(), fetchRuns(page)]);
};

const resetFilters = () => {
  filters.value = {
    search: '',
    status: '',
    triggerType: '',
    source: '',
    actor: '',
    fromDate: '',
    toDate: '',
  };
  fetchRuns(1);
};

const handleTriggerNewScan = async () => {
  if (triggering.value || isRunningServer.value) return;
  triggering.value = true;
  statusBanner.value = {
    type: 'info',
    text: 'Đang thực thi phiên quét dữ liệu pháp lý mới và phân tích biến động...',
  };
  try {
    const res = await apiFetch(API.CRAWLER_RUN, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      statusBanner.value = {
        type: 'error',
        text: data.error || 'Không thể khởi chạy phiên quét dữ liệu.',
      };
      return;
    }
    statusBanner.value = {
      type: 'success',
      text: data.message || 'Đã hoàn tất phiên quét dữ liệu pháp lý.',
    };
    await refreshAll(1);
    emit('scan-completed', data);
  } catch {
    statusBanner.value = {
      type: 'error',
      text: 'Lỗi kết nối máy chủ khi chạy phiên quét dữ liệu pháp lý.',
    };
  } finally {
    triggering.value = false;
  }
};

const openRunDetail = (runId) => {
  selectedRunId.value = runId;
  showRunDetailModal.value = true;
};

const openDiffFromDetail = ({ runId, resultId }) => {
  diffRunId.value = runId;
  diffResultId.value = resultId;
  showDiffModal.value = true;
};

const handleReviewed = async (payload) => {
  statusBanner.value = {
    type: 'success',
    text: payload?.message || 'Đã cập nhật quyết định kiểm duyệt.',
  };
  await refreshAll(pagination.value.page || 1);
  if (detailModalRef.value && typeof detailModalRef.value.refreshAll === 'function') {
    await detailModalRef.value.refreshAll();
  }
};

const handleRetried = async () => {
  await refreshAll(1);
};

const handleSwitchRun = (newRunId) => {
  selectedRunId.value = newRunId;
};

onMounted(() => {
  refreshAll(1);
});

defineExpose({
  refreshAll,
});
</script>

<template>
  <div
    id="admin-scan-runs"
    :class="standalone ? 'page container fade-up scan-module' : 'admin-subpage scan-module'"
  >
    <!-- A. Khu vực tiêu đề -->
    <header class="scan-header">
      <div class="scan-header-copy">
        <h2 v-if="!embedded" class="scan-title">Quản lý lần quét văn bản pháp lý</h2>
        <h3 v-else class="scan-title scan-title--embedded">
          Lịch sử đồng bộ &amp; Quản lý lần quét
        </h3>
        <p class="scan-subtitle">
          Theo dõi lịch sử thu thập, phát hiện thay đổi và kiểm soát cập nhật dữ liệu pháp lý.
        </p>
      </div>
      <div class="scan-header-actions">
        <button
          v-if="embedded"
          type="button"
          class="btn-secondary scan-action-btn"
          @click="emit('back')"
        >
          <i class="ti ti-arrow-left"></i>
          <span>Quay lại Đồng bộ dữ liệu</span>
        </button>
        <button
          type="button"
          class="btn-secondary scan-action-btn"
          :disabled="loading"
          @click="refreshAll(pagination.page)"
        >
          <i class="ti ti-refresh"></i>
          <span>Làm mới</span>
        </button>
        <button
          v-if="canTriggerScan"
          type="button"
          class="btn-primary scan-action-btn"
          :disabled="triggering || isRunningServer"
          @click="handleTriggerNewScan"
        >
          <i
            class="ti"
            :class="triggering || isRunningServer ? 'ti-loader-2 scan-spin' : 'ti-player-play'"
          ></i>
          <span>{{
            triggering || isRunningServer ? 'Đang chạy phiên quét...' : 'Chạy phiên quét mới'
          }}</span>
        </button>
      </div>
    </header>

    <div class="scan-collapsible-body">
      <div
        v-if="statusBanner"
        class="form-status-banner scan-banner"
        :class="
          statusBanner.type === 'error'
            ? 'form-status-banner--error'
            : statusBanner.type === 'info'
              ? 'form-status-banner--info'
              : 'form-status-banner--success'
        "
        role="status"
      >
        <span>{{ statusBanner.text }}</span>
        <button
          type="button"
          class="scan-banner-close"
          aria-label="Đóng thông báo"
          @click="statusBanner = null"
        >
          ×
        </button>
      </div>

      <!-- B. Khu vực thống kê (3 cột x 2 hàng trên Desktop) -->
      <section class="scan-kpi-grid" aria-label="Thống kê tổng quan lần quét">
        <article class="scan-kpi-card">
          <div class="scan-kpi-top">
            <span class="scan-kpi-label">Tổng số lần quét</span>
            <div class="scan-kpi-icon scan-kpi-icon--neutral">
              <i class="ti ti-history"></i>
            </div>
          </div>
          <div class="scan-kpi-value">{{ stats.totalRuns }}</div>
          <div class="scan-kpi-sub">Đang chạy: {{ stats.runningRuns }} phiên</div>
        </article>

        <article class="scan-kpi-card">
          <div class="scan-kpi-top">
            <span class="scan-kpi-label">Phiên hoàn tất trọn vẹn</span>
            <div class="scan-kpi-icon scan-kpi-icon--success">
              <i class="ti ti-circle-check"></i>
            </div>
          </div>
          <div class="scan-kpi-value scan-kpi-value--success">{{ stats.completedRuns }}</div>
          <div class="scan-kpi-sub">Một phần: {{ stats.partialRuns }} phiên</div>
        </article>

        <article class="scan-kpi-card">
          <div class="scan-kpi-top">
            <span class="scan-kpi-label">Phiên lỗi / Tài liệu lỗi</span>
            <div class="scan-kpi-icon scan-kpi-icon--danger">
              <i class="ti ti-alert-triangle"></i>
            </div>
          </div>
          <div class="scan-kpi-value scan-kpi-value--danger">{{ stats.failedRuns }}</div>
          <div class="scan-kpi-sub">Tổng lượt tài liệu lỗi: {{ stats.totalFailedDocs }}</div>
        </article>

        <article class="scan-kpi-card">
          <div class="scan-kpi-top">
            <span class="scan-kpi-label">Văn bản mới phát hiện</span>
            <div class="scan-kpi-icon scan-kpi-icon--info">
              <i class="ti ti-file-plus"></i>
            </div>
          </div>
          <div class="scan-kpi-value scan-kpi-value--info">{{ stats.totalNewDocs }}</div>
          <div class="scan-kpi-sub">Tích lũy qua các phiên quét</div>
        </article>

        <article class="scan-kpi-card">
          <div class="scan-kpi-top">
            <span class="scan-kpi-label">Văn bản phát sinh thay đổi</span>
            <div class="scan-kpi-icon scan-kpi-icon--accent">
              <i class="ti ti-file-diff"></i>
            </div>
          </div>
          <div class="scan-kpi-value">{{ stats.totalChangedDocs }}</div>
          <div class="scan-kpi-sub">Thông tin, nội dung hoặc hiệu lực</div>
        </article>

        <article class="scan-kpi-card">
          <div class="scan-kpi-top">
            <span class="scan-kpi-label">Đề xuất chờ kiểm duyệt</span>
            <div class="scan-kpi-icon scan-kpi-icon--warn">
              <i class="ti ti-shield-lock"></i>
            </div>
          </div>
          <div class="scan-kpi-value scan-kpi-value--warn">{{ stats.pendingReviewCount }}</div>
          <div class="scan-kpi-sub">Bảo toàn bản chính thức đến khi duyệt</div>
        </article>
      </section>

      <!-- C. Khu vực bộ lọc -->
      <section class="scan-filter-card" aria-label="Bộ lọc lịch sử lần quét">
        <div class="scan-filter-header">
          <div class="scan-filter-title-wrap">
            <i class="ti ti-adjustments-horizontal"></i>
            <span class="scan-filter-title">Bộ lọc tra cứu</span>
            <span v-if="activeFilterCount > 0" class="scan-filter-badge">
              {{ activeFilterCount }} đang áp dụng
            </span>
          </div>
          <button
            type="button"
            class="scan-filter-toggle"
            @click="filtersExpanded = !filtersExpanded"
          >
            <span>{{ filtersExpanded ? 'Thu gọn' : 'Mở rộng' }}</span>
            <i class="ti" :class="filtersExpanded ? 'ti-chevron-up' : 'ti-chevron-down'"></i>
          </button>
        </div>

        <div v-show="filtersExpanded" class="scan-filter-body">
          <div class="scan-filter-grid">
            <div class="scan-field">
              <label class="scan-label" for="scan-filter-search"
                >Từ khóa (mã quét / số hiệu / URL)</label
              >
              <input
                id="scan-filter-search"
                v-model="filters.search"
                type="text"
                class="scan-control"
                placeholder="Nhập mã quét, số hiệu hoặc đường dẫn..."
                @keyup.enter="fetchRuns(1)"
              />
            </div>

            <div class="scan-field">
              <label class="scan-label" for="scan-filter-status">Trạng thái phiên</label>
              <select
                id="scan-filter-status"
                v-model="filters.status"
                class="scan-control"
                @change="fetchRuns(1)"
              >
                <option value="">Tất cả trạng thái</option>
                <option value="RUNNING">Đang chạy</option>
                <option value="COMPLETED">Hoàn tất</option>
                <option value="PARTIAL">Hoàn tất một phần</option>
                <option value="FAILED">Thất bại</option>
                <option value="CANCELLED">Đã hủy</option>
              </select>
            </div>

            <div class="scan-field">
              <label class="scan-label" for="scan-filter-trigger">Hình thức kích hoạt</label>
              <select
                id="scan-filter-trigger"
                v-model="filters.triggerType"
                class="scan-control"
                @change="fetchRuns(1)"
              >
                <option value="">Tất cả hình thức</option>
                <option value="MANUAL">Kích hoạt thủ công</option>
                <option value="RETRY">Thử lại mục lỗi</option>
                <option value="SCHEDULED">Theo lịch hệ thống</option>
              </select>
            </div>

            <div class="scan-field">
              <label class="scan-label" for="scan-filter-source">Nguồn dữ liệu</label>
              <input
                id="scan-filter-source"
                v-model="filters.source"
                type="text"
                class="scan-control"
                placeholder="Ví dụ: luatmoitruong.vn..."
                @keyup.enter="fetchRuns(1)"
              />
            </div>

            <div class="scan-field">
              <label class="scan-label" for="scan-filter-actor">Người kích hoạt</label>
              <input
                id="scan-filter-actor"
                v-model="filters.actor"
                type="text"
                class="scan-control"
                placeholder="Họ tên hoặc tên tài khoản..."
                @keyup.enter="fetchRuns(1)"
              />
            </div>

            <div class="scan-date-pair">
              <div class="scan-field">
                <label class="scan-label" for="scan-filter-from">Từ ngày</label>
                <input
                  id="scan-filter-from"
                  v-model="filters.fromDate"
                  type="date"
                  class="scan-control"
                  @change="fetchRuns(1)"
                />
              </div>
              <div class="scan-field">
                <label class="scan-label" for="scan-filter-to">Đến ngày</label>
                <input
                  id="scan-filter-to"
                  v-model="filters.toDate"
                  type="date"
                  class="scan-control"
                  @change="fetchRuns(1)"
                />
              </div>
            </div>
          </div>

          <div class="scan-filter-actions">
            <button type="button" class="btn-secondary scan-action-btn" @click="resetFilters">
              <i class="ti ti-x"></i>
              <span>Xóa lọc</span>
            </button>
            <button type="button" class="btn-primary scan-action-btn" @click="fetchRuns(1)">
              <i class="ti ti-filter"></i>
              <span>Lọc</span>
            </button>
          </div>
        </div>
      </section>

      <div v-if="errorMsg" class="form-error-summary scan-error-box">
        {{ errorMsg }}
      </div>

      <!-- D & E. Bảng lịch sử lần quét & Trạng thái chưa có dữ liệu -->
      <section class="scan-table-card" aria-label="Bảng lịch sử các lần quét">
        <div class="scan-table-card-head">
          <div class="scan-table-card-title">Lịch sử các phiên quét</div>
          <div v-if="!loading && pagination.total > 0" class="scan-table-card-meta">
            Hiển thị {{ runs.length }} / {{ pagination.total }} phiên quét
          </div>
        </div>

        <div v-if="loading" class="scan-state-box">
          <i class="ti ti-loader-2 scan-spin scan-state-icon"></i>
          <p class="scan-state-desc">Đang tải lịch sử các lần quét từ cơ sở dữ liệu...</p>
        </div>

        <div v-else-if="runs.length === 0" class="scan-empty-state">
          <div class="scan-empty-icon">
            <i class="ti ti-radar-2"></i>
          </div>
          <h3 class="scan-empty-title">Chưa có lịch sử lần quét</h3>
          <p class="scan-empty-desc">
            Các phiên quét dữ liệu pháp lý sẽ được ghi nhận và hiển thị tại đây.
          </p>
          <div class="scan-empty-actions">
            <button
              v-if="activeFilterCount > 0"
              type="button"
              class="btn-secondary scan-action-btn"
              @click="resetFilters"
            >
              <i class="ti ti-x"></i>
              <span>Xóa bộ lọc</span>
            </button>
            <button
              v-if="canTriggerScan"
              type="button"
              class="btn-primary scan-action-btn"
              :disabled="triggering || isRunningServer"
              @click="handleTriggerNewScan"
            >
              <i class="ti ti-player-play"></i>
              <span>Chạy phiên quét mới</span>
            </button>
          </div>
        </div>

        <div v-else class="scan-table-scroll">
          <table class="saas-table scan-history-table">
            <thead>
              <tr>
                <th>Mã lần quét</th>
                <th>Nguồn</th>
                <th>Trạng thái</th>
                <th>Bắt đầu</th>
                <th>Kết thúc</th>
                <th class="scan-col-num">Thời lượng</th>
                <th class="scan-col-num">Tổng</th>
                <th class="scan-col-num">Mới</th>
                <th class="scan-col-num">Không đổi</th>
                <th class="scan-col-num">Đổi thông tin</th>
                <th class="scan-col-num">Đổi nội dung</th>
                <th class="scan-col-num">Đổi hiệu lực</th>
                <th class="scan-col-num">Thành công / Lỗi</th>
                <th class="scan-col-actions">Thao tác</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in runs" :key="r.id">
                <td>
                  <div class="scan-code-cell">{{ r.ma_lan_quet }}</div>
                  <div class="scan-meta-sub">
                    {{ getCrawlerTriggerLabel(r.loai_kich_hoat) }}
                    <span v-if="r.nguoi_thuc_hien_ten"> · {{ r.nguoi_thuc_hien_ten }}</span>
                  </div>
                </td>
                <td class="scan-source-cell">{{ r.nguon_du_lieu }}</td>
                <td>
                  <span
                    class="chip-status"
                    :class="getCrawlerScanStatusMeta(r.trang_thai).chipClass"
                  >
                    {{ getCrawlerScanStatusMeta(r.trang_thai).label }}
                  </span>
                  <div v-if="Number(r.cho_duyet) > 0" class="scan-pending-note">
                    {{ r.cho_duyet }} chờ duyệt
                  </div>
                </td>
                <td class="scan-time-cell">{{ formatDateTime(r.bat_dau_luc) }}</td>
                <td class="scan-time-cell">{{ formatDateTime(r.ket_thuc_luc) }}</td>
                <td class="scan-col-num scan-time-cell">
                  {{ formatDuration(r.thoi_gian_chay_ms) }}
                </td>
                <td class="scan-col-num scan-num-strong">{{ r.tong_so }}</td>
                <td class="scan-col-num scan-num-info">{{ r.moi }}</td>
                <td class="scan-col-num scan-num-muted">{{ r.khong_doi }}</td>
                <td class="scan-col-num">{{ r.thay_doi_thong_tin }}</td>
                <td class="scan-col-num scan-num-warn">{{ r.thay_doi_noi_dung }}</td>
                <td class="scan-col-num scan-num-danger">{{ r.thay_doi_hieu_luc }}</td>
                <td class="scan-col-num scan-nowrap">
                  <span class="scan-num-success">{{ r.thanh_cong }}</span>
                  <span class="scan-num-sep"> / </span>
                  <span :class="Number(r.that_bai) > 0 ? 'scan-num-danger' : 'scan-num-muted'">
                    {{ r.that_bai }}
                  </span>
                </td>
                <td class="scan-col-actions">
                  <button
                    type="button"
                    class="btn-secondary btn-sm scan-detail-btn"
                    title="Xem chi tiết phiên quét"
                    @click="openRunDetail(r.id)"
                  >
                    <i class="ti ti-eye"></i>
                    <span>Chi tiết</span>
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Thanh phân trang -->
        <div v-if="pagination.totalPages > 1" class="scan-pagination">
          <span class="scan-pagination-info">
            Trang {{ pagination.page }} / {{ pagination.totalPages }} (Tổng
            {{ pagination.total }} phiên quét)
          </span>
          <div class="scan-pagination-btns">
            <button
              type="button"
              class="btn-secondary btn-sm"
              :disabled="pagination.page <= 1"
              @click="fetchRuns(pagination.page - 1)"
            >
              Trang trước
            </button>
            <button
              type="button"
              class="btn-secondary btn-sm"
              :disabled="pagination.page >= pagination.totalPages"
              @click="fetchRuns(pagination.page + 1)"
            >
              Trang sau
            </button>
          </div>
        </div>
      </section>
    </div>

    <!-- Hộp thoại chi tiết phiên quét -->
    <AdminScanRunDetailModal
      ref="detailModalRef"
      :visible="showRunDetailModal"
      :run-id="selectedRunId"
      @close="showRunDetailModal = false"
      @open-diff="openDiffFromDetail"
      @retried="handleRetried"
      @switch-run="handleSwitchRun"
    />

    <!-- Hộp thoại so sánh phiên bản & kiểm duyệt -->
    <AdminScanDiffModal
      :visible="showDiffModal"
      :run-id="diffRunId"
      :result-id="diffResultId"
      @close="showDiffModal = false"
      @reviewed="handleReviewed"
    />
  </div>
</template>

<style scoped>
.scan-module {
  display: flex;
  flex-direction: column;
  gap: 18px;
  min-width: 0;
  max-width: 100%;
}

/* A. Khu vực tiêu đề */
.scan-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.scan-header-copy {
  min-width: 0;
  flex: 1 1 320px;
}

.scan-title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  color: var(--text-heading);
  letter-spacing: -0.015em;
  line-height: 1.3;
}

.scan-title--embedded {
  font-size: 16.5px;
}

.scan-collapsible-body {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.scan-subtitle {
  margin: 4px 0 0;
  font-size: 13.5px;
  color: var(--text2);
  line-height: 1.5;
}

.scan-header-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.scan-action-btn {
  height: var(--control-h);
  padding: 0 16px;
  font-size: 13.5px;
}

.scan-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 0;
}

.form-status-banner--info {
  background: var(--info-bg);
  color: var(--info);
  border: 1px solid var(--info-border);
}

.scan-banner-close {
  background: none;
  border: none;
  cursor: pointer;
  color: inherit;
  font-size: 16px;
  font-weight: 700;
  line-height: 1;
  padding: 2px 4px;
}

.scan-error-box {
  margin: 0;
}

/* B. Khu vực thống kê: 3 cột x 2 hàng trên Desktop */
.scan-kpi-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
}

.scan-kpi-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 16px 18px;
  box-shadow: var(--shadow-xs);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  min-height: 112px;
  transition:
    border-color 0.16s ease,
    box-shadow 0.16s ease;
}

.scan-kpi-card:hover {
  border-color: var(--border-strong);
  box-shadow: var(--shadow);
}

.scan-kpi-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.scan-kpi-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--text2);
  line-height: 1.35;
}

.scan-kpi-icon {
  width: 34px;
  height: 34px;
  border-radius: var(--radius);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 17px;
  flex-shrink: 0;
}

.scan-kpi-icon--neutral {
  background: var(--surface2);
  color: var(--text2);
}

.scan-kpi-icon--accent {
  background: var(--accent2);
  color: var(--accent);
}

.scan-kpi-icon--success {
  background: var(--success-bg);
  color: var(--success);
}

.scan-kpi-icon--danger {
  background: var(--red-bg);
  color: var(--red);
}

.scan-kpi-icon--info {
  background: var(--info-bg);
  color: var(--info);
}

.scan-kpi-icon--warn {
  background: var(--warn-bg);
  color: #b45309;
}

.scan-kpi-value {
  margin-top: 8px;
  font-size: 26px;
  font-weight: 700;
  line-height: 1.15;
  letter-spacing: -0.02em;
  color: var(--text-heading);
  font-variant-numeric: tabular-nums;
}

.scan-kpi-value--success {
  color: var(--success);
}

.scan-kpi-value--danger {
  color: var(--red);
}

.scan-kpi-value--info {
  color: var(--info);
}

.scan-kpi-value--warn {
  color: #b45309;
}

.scan-kpi-sub {
  margin-top: 6px;
  font-size: 12px;
  color: var(--text3);
  line-height: 1.4;
}

/* C. Khu vực bộ lọc */
.scan-filter-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-xs);
  overflow: hidden;
}

.scan-filter-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 18px;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
}

.scan-filter-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
}

.scan-filter-title-wrap i {
  color: var(--accent);
  font-size: 16px;
}

.scan-filter-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  background: var(--accent2);
  color: var(--accent);
}

.scan-filter-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  background: transparent;
  border: none;
  color: var(--text2);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  padding: 4px 6px;
  border-radius: var(--radius-sm);
}

.scan-filter-toggle:hover {
  background: var(--surface2);
  color: var(--text);
}

.scan-filter-body {
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.scan-filter-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px 16px;
  align-items: end;
}

.scan-date-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  min-width: 0;
}

.scan-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.scan-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text2);
  line-height: 1.3;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.scan-control {
  width: 100%;
  min-width: 0;
  max-width: 100%;
  height: var(--control-h);
  padding: 0 12px;
  font-size: 13.5px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--text);
  box-sizing: border-box;
  margin: 0;
}

.scan-control:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent2);
}

.scan-filter-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}

/* D & E. Bảng lịch sử & Trạng thái rỗng */
.scan-table-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-xs);
  overflow: hidden;
}

.scan-table-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 13px 18px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}

.scan-table-card-title {
  font-size: 14.5px;
  font-weight: 700;
  color: var(--text-heading);
}

.scan-table-card-meta {
  font-size: 12.5px;
  color: var(--text3);
}

.scan-table-scroll {
  overflow-x: auto;
  max-height: 620px;
  overflow-y: auto;
}

.scan-history-table {
  min-width: 1180px;
}

.scan-history-table thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--surface2);
  color: var(--text2);
}

.scan-col-num {
  text-align: center !important;
  font-variant-numeric: tabular-nums;
}

.scan-col-actions {
  text-align: right !important;
  white-space: nowrap;
}

.scan-code-cell {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 13px;
  font-weight: 700;
  color: var(--text-heading);
  white-space: nowrap;
}

.scan-meta-sub {
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--text3);
  white-space: nowrap;
}

.scan-source-cell {
  font-size: 13px;
  color: var(--text2);
  white-space: nowrap;
}

.scan-time-cell {
  font-size: 12.5px;
  color: var(--text2);
  white-space: nowrap;
}

.scan-pending-note {
  margin-top: 4px;
  font-size: 11px;
  font-weight: 600;
  color: #b45309;
  white-space: nowrap;
}

.scan-num-strong {
  font-weight: 700;
  color: var(--text-heading);
}

.scan-num-info {
  font-weight: 600;
  color: var(--info);
}

.scan-num-warn {
  font-weight: 600;
  color: #b45309;
}

.scan-num-danger {
  font-weight: 700;
  color: var(--red);
}

.scan-num-success {
  font-weight: 600;
  color: var(--success);
}

.scan-num-muted {
  color: var(--text3);
}

.scan-num-sep {
  color: var(--text3);
}

.scan-nowrap {
  white-space: nowrap;
}

.scan-detail-btn {
  padding: 0 12px;
  height: 30px;
  font-size: 12.5px;
}

.scan-state-box {
  padding: 48px 20px;
  text-align: center;
  color: var(--text2);
}

.scan-state-icon {
  font-size: 24px;
  color: var(--accent);
}

.scan-state-desc {
  margin: 8px 0 0;
  font-size: 13.5px;
}

.scan-empty-state {
  padding: 52px 24px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}

.scan-empty-icon {
  width: 56px;
  height: 56px;
  border-radius: 50%;
  background: var(--accent2);
  color: var(--accent);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 26px;
  margin-bottom: 4px;
}

.scan-empty-title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--text-heading);
}

.scan-empty-desc {
  margin: 0;
  max-width: 420px;
  font-size: 13.5px;
  color: var(--text2);
  line-height: 1.5;
}

.scan-empty-actions {
  margin-top: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  flex-wrap: wrap;
}

.scan-pagination {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 18px;
  border-top: 1px solid var(--border);
  background: var(--bg);
}

.scan-pagination-info {
  font-size: 13px;
  color: var(--text2);
}

.scan-pagination-btns {
  display: flex;
  align-items: center;
  gap: 8px;
}

.scan-spin {
  animation: scan-rotate 1s linear infinite;
}

@keyframes scan-rotate {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

/* Responsive: Tablet (<= 1024px) */
@media (max-width: 1024px) {
  .scan-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .scan-filter-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 820px) {
  .scan-date-pair {
    grid-column: 1 / -1;
  }
}

/* Responsive: Mobile (<= 640px) */
@media (max-width: 640px) {
  .scan-header {
    flex-direction: column;
    align-items: stretch;
  }

  .scan-header-copy {
    flex: none;
    width: 100%;
  }

  .scan-header-actions {
    width: 100%;
  }

  .scan-header-actions .scan-action-btn {
    flex: 1 1 0;
  }

  .scan-kpi-grid {
    grid-template-columns: 1fr;
  }

  .scan-filter-grid {
    grid-template-columns: 1fr;
  }

  .scan-date-pair {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .scan-filter-actions {
    justify-content: stretch;
  }

  .scan-filter-actions .scan-action-btn {
    flex: 1 1 0;
  }
}
</style>
