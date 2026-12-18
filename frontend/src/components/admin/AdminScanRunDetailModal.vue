<script setup>
// Hộp thoại chi tiết một lần quét: tổng quan số liệu, phân nhóm 8 loại kết quả (đa cờ thay đổi), nhật ký bước và thử lại văn bản lỗi.
import { ref, computed, watch } from 'vue';
import {
  crawlerRunDetail,
  crawlerRunResults,
  crawlerRunLogs,
  crawlerRunRetry,
} from '../../utils/constants.js';
import { apiFetch } from '../../services/apiClient.js';
import {
  getCrawlerScanStatusMeta,
  getCrawlerTriggerLabel,
  getCrawlerResultTypeMeta,
  getCrawlerReviewStatusMeta,
  getScanLogLevelLabel,
  getScanLogStepLabel,
} from '../../utils/legalLabels.js';

const props = defineProps({
  visible: { type: Boolean, default: false },
  runId: { type: [Number, String], default: null },
});

const emit = defineEmits(['close', 'open-diff', 'retried', 'switch-run']);

const loadingRun = ref(false);
const loadingResults = ref(false);
const loadingLogs = ref(false);
const retrying = ref(false);
const errorMsg = ref('');
const actionBanner = ref(null);

const run = ref(null);
const results = ref([]);
const pagination = ref({ page: 1, limit: 15, total: 0, totalPages: 1 });
const activeGroup = ref('ALL');
const reviewFilter = ref('');
const searchQuery = ref('');
const logsData = ref({ steps: [], issueItems: [] });

const formatDateTime = (v) => {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString('vi-VN');
};

const formatDuration = (ms) => {
  const n = Number(ms || 0);
  if (n < 1000) return `${n} ms`;
  return `${(n / 1000).toFixed(2)} giây`;
};

const groupTabs = computed(() => {
  const r = run.value || {};
  return [
    { key: 'ALL', label: 'Tất cả', count: r.tong_so || 0 },
    { key: 'NEW', label: 'Văn bản mới', count: r.moi || 0 },
    { key: 'UNCHANGED', label: 'Không đổi', count: r.khong_doi || 0 },
    { key: 'METADATA_CHANGED', label: 'Đổi thông tin', count: r.thay_doi_thong_tin || 0 },
    { key: 'CONTENT_CHANGED', label: 'Đổi nội dung', count: r.thay_doi_noi_dung || 0 },
    { key: 'STATUS_CHANGED', label: 'Đổi hiệu lực', count: r.thay_doi_hieu_luc || 0 },
    { key: 'PENDING_REVIEW', label: 'Chờ kiểm duyệt', count: r.cho_duyet || 0 },
    { key: 'FAILED', label: 'Lỗi thu thập', count: r.that_bai || 0 },
    { key: 'SOURCE_MISSING', label: 'Mất trên nguồn', count: r.mat_nguon || 0 },
    { key: 'LOGS', label: 'Nhật ký tiến trình', count: null },
  ];
});

const loadRunHeader = async () => {
  if (!props.runId) return;
  loadingRun.value = true;
  errorMsg.value = '';
  try {
    const res = await apiFetch(crawlerRunDetail(props.runId));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      errorMsg.value = data.error || 'Không thể tải thông tin chi tiết lần quét.';
      run.value = null;
      return;
    }
    run.value = data.run || null;
  } catch {
    errorMsg.value = 'Mất kết nối máy chủ khi tải chi tiết lần quét.';
  } finally {
    loadingRun.value = false;
  }
};

const loadResults = async (targetPage = 1) => {
  if (!props.runId || activeGroup.value === 'LOGS') return;
  loadingResults.value = true;
  try {
    const params = new URLSearchParams({
      page: String(targetPage),
      limit: String(pagination.value.limit || 15),
      group: activeGroup.value,
    });
    if (reviewFilter.value) params.set('reviewStatus', reviewFilter.value);
    if (searchQuery.value.trim()) params.set('search', searchQuery.value.trim());

    const res = await apiFetch(`${crawlerRunResults(props.runId)}?${params.toString()}`);
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      results.value = Array.isArray(data.results) ? data.results : [];
      pagination.value = data.pagination || { page: 1, limit: 15, total: 0, totalPages: 1 };
    }
  } catch {
    errorMsg.value = 'Không thể tải danh sách kết quả văn bản của lần quét.';
  } finally {
    loadingResults.value = false;
  }
};

const loadLogs = async () => {
  if (!props.runId) return;
  loadingLogs.value = true;
  try {
    const res = await apiFetch(crawlerRunLogs(props.runId));
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      logsData.value = {
        steps: Array.isArray(data.steps) ? data.steps : [],
        issueItems: Array.isArray(data.issueItems) ? data.issueItems : [],
      };
    }
  } finally {
    loadingLogs.value = false;
  }
};

const refreshAll = async () => {
  await loadRunHeader();
  if (activeGroup.value === 'LOGS') {
    await loadLogs();
  } else {
    await loadResults(pagination.value.page || 1);
  }
};

defineExpose({ refreshAll });

watch(
  () => [props.visible, props.runId],
  ([vis]) => {
    if (vis && props.runId) {
      activeGroup.value = 'ALL';
      reviewFilter.value = '';
      searchQuery.value = '';
      actionBanner.value = null;
      loadRunHeader();
      loadResults(1);
    }
  },
  { immediate: true }
);

const selectGroup = (groupKey) => {
  activeGroup.value = groupKey;
  if (groupKey === 'LOGS') {
    loadLogs();
  } else {
    loadResults(1);
  }
};

const handleRetryFailed = async () => {
  if (!run.value || retrying.value || Number(run.value.that_bai || 0) <= 0) return;
  retrying.value = true;
  actionBanner.value = null;
  try {
    const res = await apiFetch(crawlerRunRetry(run.value.id), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      actionBanner.value = {
        type: 'error',
        text: data.error || 'Không thể thực hiện thử lại các văn bản lỗi.',
      };
      return;
    }
    actionBanner.value = {
      type: 'success',
      text: data.message || 'Đã tạo phiên quét thử lại độc lập.',
      newRunId: data.scanRunId || null,
      newScanCode: data.scanCode || null,
    };
    await loadRunHeader();
    emit('retried', data);
  } catch {
    actionBanner.value = {
      type: 'error',
      text: 'Lỗi kết nối máy chủ khi gửi yêu cầu thử lại.',
    };
  } finally {
    retrying.value = false;
  }
};
</script>

<template>
  <div v-if="visible" class="modal-overlay" style="z-index: 1200" @click.self="emit('close')">
    <div
      class="modal-card fade-up"
      style="width: min(1220px, 96vw); max-height: 92vh; display: flex; flex-direction: column"
    >
      <!-- Tiêu đề -->
      <div
        style="
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          gap: 12px;
          padding-bottom: 12px;
          border-bottom: 1px solid var(--border);
        "
      >
        <div>
          <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap">
            <h3 style="font-size: 17px; font-weight: 700; color: var(--text); margin: 0">
              Chi tiết phiên quét {{ run?.ma_lan_quet || '' }}
            </h3>
            <span
              v-if="run"
              class="chip-status"
              :class="getCrawlerScanStatusMeta(run.trang_thai).chipClass"
            >
              {{ getCrawlerScanStatusMeta(run.trang_thai).label }}
            </span>
            <span v-if="run" class="chip-status muted">
              {{ getCrawlerTriggerLabel(run.loai_kich_hoat) }}
            </span>
          </div>
          <div v-if="run" style="font-size: 12.5px; color: var(--text2); margin-top: 4px">
            Nguồn: <strong>{{ run.nguon_du_lieu }}</strong> · Thực hiện bởi:
            <strong>{{ run.nguoi_thuc_hien_ten || 'Hệ thống' }}</strong> · Bắt đầu:
            {{ formatDateTime(run.bat_dau_luc) }} · Thời lượng:
            {{ formatDuration(run.thoi_gian_chay_ms) }}
            <span v-if="run.lan_quet_goc_id">
              · Thử lại từ phiên
              <button
                type="button"
                style="
                  background: none;
                  border: none;
                  color: var(--accent);
                  text-decoration: underline;
                  cursor: pointer;
                  padding: 0;
                  font-weight: 600;
                "
                @click="emit('switch-run', run.lan_quet_goc_id)"
              >
                {{ run.ma_lan_quet_goc || `#${run.lan_quet_goc_id}` }}
              </button>
            </span>
          </div>
        </div>

        <div style="display: flex; align-items: center; gap: 8px">
          <button
            v-if="run && Number(run.that_bai) > 0 && run.trang_thai !== 'RUNNING'"
            type="button"
            class="btn-primary btn-sm"
            :disabled="retrying"
            @click="handleRetryFailed"
          >
            <i class="ti ti-rotate-clockwise"></i>
            <span>{{ retrying ? 'Đang thử lại...' : `Thử lại ${run.that_bai} văn bản lỗi` }}</span>
          </button>
          <button type="button" class="drawer-close-btn" @click="emit('close')">
            <i class="ti ti-x"></i>
          </button>
        </div>
      </div>

      <!-- Nội dung cuộn -->
      <div style="overflow-y: auto; flex: 1; padding: 14px 2px">
        <div
          v-if="actionBanner"
          class="form-status-banner"
          :class="
            actionBanner.type === 'error'
              ? 'form-status-banner--error'
              : 'form-status-banner--success'
          "
          style="margin-bottom: 12px"
        >
          <span>
            {{ actionBanner.text }}
            <button
              v-if="actionBanner.newRunId"
              type="button"
              style="
                margin-left: 8px;
                background: none;
                border: none;
                color: inherit;
                text-decoration: underline;
                font-weight: 700;
                cursor: pointer;
              "
              @click="emit('switch-run', actionBanner.newRunId)"
            >
              Mở phiên {{ actionBanner.newScanCode || 'mới' }}
            </button>
          </span>
        </div>

        <div v-if="errorMsg" class="form-error-summary" style="margin-bottom: 12px">
          {{ errorMsg }}
        </div>

        <div
          v-if="run?.loi_tong_quat"
          class="form-error-summary"
          style="margin-bottom: 12px; font-size: 13px"
        >
          <strong>Lỗi tổng quát của phiên quét:</strong> {{ run.loi_tong_quat }}
        </div>

        <!-- Danh sách phiên đã thử lại từ phiên này -->
        <div
          v-if="run?.cac_lan_thu_lai && run.cac_lan_thu_lai.length > 0"
          style="
            padding: 8px 12px;
            background: var(--bg);
            border: 1px solid var(--border);
            border-radius: var(--radius);
            margin-bottom: 12px;
            font-size: 12.5px;
          "
        >
          <strong>Lịch sử các phiên đã thử lại từ lần quét này:</strong>
          <button
            v-for="rt in run.cac_lan_thu_lai"
            :key="rt.id"
            type="button"
            class="btn-secondary btn-sm"
            style="margin-left: 8px; padding: 2px 8px; font-size: 12px"
            @click="emit('switch-run', rt.id)"
          >
            {{ rt.ma_lan_quet }} ({{ getCrawlerScanStatusMeta(rt.trang_thai).label }})
          </button>
        </div>

        <!-- Thanh thẻ lọc 8 nhóm kết quả + Nhật ký -->
        <div
          style="
            display: flex;
            flex-wrap: wrap;
            gap: 6px;
            margin-bottom: 14px;
            padding-bottom: 10px;
            border-bottom: 1px solid var(--border);
          "
        >
          <button
            v-for="tab in groupTabs"
            :key="tab.key"
            type="button"
            class="btn-sm"
            :class="activeGroup === tab.key ? 'btn-primary' : 'btn-secondary'"
            @click="selectGroup(tab.key)"
          >
            <span>{{ tab.label }}</span>
            <span v-if="tab.count !== null" style="margin-left: 4px; opacity: 0.85">
              ({{ tab.count }})
            </span>
          </button>
        </div>

        <!-- Khung Nhật ký tiến trình -->
        <template v-if="activeGroup === 'LOGS'">
          <div v-if="loadingLogs" style="padding: 28px; text-align: center; color: var(--text2)">
            Đang tải nhật ký bước quét...
          </div>
          <div v-else>
            <h4 style="font-size: 14px; font-weight: 600; margin: 0 0 8px 0">
              Nhật ký thực thi từng bước ({{ logsData.steps.length }})
            </h4>
            <div style="overflow-x: auto; margin-bottom: 16px">
              <table class="saas-table">
                <thead>
                  <tr>
                    <th style="width: 170px">Thời điểm</th>
                    <th style="width: 110px">Mức độ</th>
                    <th style="width: 210px">Công đoạn</th>
                    <th>Thông điệp ghi nhận</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="logsData.steps.length === 0">
                    <td colspan="4" style="text-align: center; padding: 24px; color: var(--text3)">
                      Chưa có nhật ký bước nào cho phiên quét này.
                    </td>
                  </tr>
                  <tr v-for="(st, idx) in logsData.steps" :key="idx">
                    <td style="font-size: 12.5px; color: var(--text2)">
                      {{ formatDateTime(st.thoi_gian) }}
                    </td>
                    <td>
                      <span
                        class="chip-status"
                        :class="
                          st.muc_do === 'ERROR' ? 'danger' : st.muc_do === 'WARN' ? 'warn' : 'info'
                        "
                      >
                        {{ getScanLogLevelLabel(st.muc_do) }}
                      </span>
                    </td>
                    <td style="font-weight: 600">{{ getScanLogStepLabel(st.buoc) }}</td>
                    <td>{{ st.thong_diep }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </template>

        <!-- Khung Danh sách văn bản theo nhóm -->
        <template v-else>
          <div
            style="
              display: flex;
              flex-wrap: wrap;
              gap: 10px;
              align-items: center;
              margin-bottom: 12px;
            "
          >
            <input
              v-model="searchQuery"
              type="text"
              placeholder="Tìm theo số hiệu, tên văn bản hoặc đường dẫn nguồn..."
              style="flex: 1; min-width: 240px"
              @keyup.enter="loadResults(1)"
            />
            <select v-model="reviewFilter" style="width: 190px" @change="loadResults(1)">
              <option value="">Mọi trạng thái duyệt</option>
              <option value="PENDING_REVIEW">Chờ kiểm duyệt</option>
              <option value="APPROVED">Đã phê duyệt</option>
              <option value="REJECTED">Đã từ chối</option>
              <option value="NOT_REQUIRED">Không cần duyệt</option>
            </select>
            <button type="button" class="btn-secondary btn-sm" @click="loadResults(1)">
              <i class="ti ti-search"></i>
              <span>Lọc kết quả</span>
            </button>
          </div>

          <div
            v-if="loadingResults || loadingRun"
            style="padding: 36px; text-align: center; color: var(--text2)"
          >
            Đang tải danh sách văn bản...
          </div>

          <div v-else style="overflow-x: auto">
            <table class="saas-table" style="min-width: 880px">
              <thead>
                <tr>
                  <th style="width: 135px">Số hiệu</th>
                  <th>Tên văn bản &amp; Tóm tắt biến động</th>
                  <th style="width: 165px">Phân loại kết quả</th>
                  <th style="width: 140px">Trạng thái duyệt</th>
                  <th style="width: 155px">Thao tác</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="results.length === 0">
                  <td colspan="5" style="text-align: center; padding: 32px; color: var(--text3)">
                    Không có văn bản nào thuộc nhóm lọc này.
                  </td>
                </tr>
                <tr v-for="item in results" :key="item.id">
                  <td>
                    <strong>{{ item.so_hieu || '—' }}</strong>
                  </td>
                  <td>
                    <div style="font-weight: 600; color: var(--text)">
                      {{ item.tieu_de || item.url_nguon }}
                    </div>
                    <div
                      v-if="item.tom_tat_thay_doi"
                      style="font-size: 12px; color: var(--text2); margin-top: 2px"
                    >
                      {{ item.tom_tat_thay_doi }}
                    </div>
                    <div
                      v-if="item.loi"
                      style="font-size: 12px; color: var(--red); margin-top: 2px"
                    >
                      Lỗi: {{ item.loi }}
                    </div>
                    <div
                      v-if="
                        item.co_thay_doi_thong_tin ||
                        item.co_thay_doi_noi_dung ||
                        item.co_thay_doi_hieu_luc
                      "
                      style="display: flex; gap: 4px; flex-wrap: wrap; margin-top: 4px"
                    >
                      <span
                        v-if="item.co_thay_doi_thong_tin"
                        class="chip-status info"
                        style="font-size: 11px"
                      >
                        Đổi thông tin
                      </span>
                      <span
                        v-if="item.co_thay_doi_noi_dung"
                        class="chip-status warn"
                        style="font-size: 11px"
                      >
                        Đổi nội dung
                      </span>
                      <span
                        v-if="item.co_thay_doi_hieu_luc"
                        class="chip-status danger"
                        style="font-size: 11px"
                      >
                        Đổi hiệu lực
                      </span>
                    </div>
                  </td>
                  <td>
                    <span
                      class="chip-status"
                      :class="getCrawlerResultTypeMeta(item.loai_ket_qua).chipClass"
                    >
                      {{ getCrawlerResultTypeMeta(item.loai_ket_qua).label }}
                    </span>
                  </td>
                  <td>
                    <span
                      class="chip-status"
                      :class="getCrawlerReviewStatusMeta(item.trang_thai_duyet).chipClass"
                    >
                      {{ getCrawlerReviewStatusMeta(item.trang_thai_duyet).label }}
                    </span>
                  </td>
                  <td>
                    <button
                      type="button"
                      class="btn-sm"
                      :class="
                        item.trang_thai_duyet === 'PENDING_REVIEW' ? 'btn-primary' : 'btn-secondary'
                      "
                      @click="emit('open-diff', { runId: props.runId, resultId: item.id })"
                    >
                      <i class="ti ti-git-compare"></i>
                      <span>{{
                        item.trang_thai_duyet === 'PENDING_REVIEW'
                          ? 'So sánh & Duyệt'
                          : 'Xem chi tiết'
                      }}</span>
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- Phân trang kết quả -->
          <div
            v-if="pagination.totalPages > 1"
            style="
              display: flex;
              justify-content: space-between;
              align-items: center;
              margin-top: 12px;
              font-size: 12.5px;
            "
          >
            <span style="color: var(--text2)">
              Trang {{ pagination.page }} / {{ pagination.totalPages }} (Tổng
              {{ pagination.total }} văn bản)
            </span>
            <div style="display: flex; gap: 6px">
              <button
                type="button"
                class="btn-secondary btn-sm"
                :disabled="pagination.page <= 1"
                @click="loadResults(pagination.page - 1)"
              >
                Trang trước
              </button>
              <button
                type="button"
                class="btn-secondary btn-sm"
                :disabled="pagination.page >= pagination.totalPages"
                @click="loadResults(pagination.page + 1)"
              >
                Trang sau
              </button>
            </div>
          </div>
        </template>
      </div>

      <!-- Chân hộp thoại -->
      <div
        style="
          display: flex;
          justify-content: flex-end;
          padding-top: 12px;
          border-top: 1px solid var(--border);
        "
      >
        <button type="button" class="btn-secondary" @click="emit('close')">Đóng</button>
      </div>
    </div>
  </div>
</template>
