<script setup>
// Hộp thoại so sánh phiên bản trước/sau (song song & hợp nhất) và kiểm duyệt thay đổi pháp lý theo Phương án C.
import { ref, computed, watch } from 'vue';
import { crawlerRunResultDetail, crawlerRunResultReview } from '../../utils/constants.js';
import { apiFetch, invalidateApiCache } from '../../services/apiClient.js';
import {
  getCrawlerResultTypeMeta,
  getCrawlerReviewStatusMeta,
  getDiffChangeTypeMeta,
  getLawTypeLabelVi,
} from '../../utils/legalLabels.js';

const props = defineProps({
  visible: { type: Boolean, default: false },
  runId: { type: [Number, String], default: null },
  resultId: { type: [Number, String], default: null },
});

const emit = defineEmits(['close', 'reviewed']);

const loading = ref(false);
const errorMsg = ref('');
const detail = ref(null);
const diffMode = ref('side');
const onlyChanged = ref(false);
const reviewNote = ref('');
const reviewError = ref('');
const submitting = ref(false);

const fetchDetail = async () => {
  if (!props.visible || !props.runId || !props.resultId) return;
  loading.value = true;
  errorMsg.value = '';
  reviewError.value = '';
  reviewNote.value = '';
  try {
    const res = await apiFetch(crawlerRunResultDetail(props.runId, props.resultId));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      errorMsg.value = data.error || 'Không thể tải chi tiết phiên bản văn bản.';
      detail.value = null;
      return;
    }
    detail.value = data.result || null;
  } catch {
    errorMsg.value = 'Mất kết nối máy chủ khi tải dữ liệu so sánh phiên bản.';
    detail.value = null;
  } finally {
    loading.value = false;
  }
};

watch(
  () => [props.visible, props.runId, props.resultId],
  ([vis]) => {
    if (vis) fetchDetail();
  },
  { immediate: true }
);

const metadataRows = computed(() => {
  const rows = detail.value?.diff?.metadataDiff || [];
  if (!onlyChanged.value) return rows;
  return rows.filter((r) => r.changeType !== 'UNCHANGED');
});

const clauseRows = computed(() => {
  const rows = detail.value?.diff?.clausesDiff || [];
  if (!onlyChanged.value) return rows;
  return rows.filter((r) => r.changeType !== 'UNCHANGED');
});

const formatFieldValue = (field, val) => {
  if (val === null || val === undefined || val === '') return '—';
  if (field === 'type') return getLawTypeLabelVi(val);
  if (field === 'status') {
    const lower = String(val).toLowerCase();
    if (lower === 'het_hieu_luc' || lower === 'expired') return 'Hết hiệu lực';
    if (lower === 'con_hieu_luc' || lower === 'active') return 'Còn hiệu lực';
  }
  return String(val);
};

const shortHash = (h) => (h ? `${String(h).slice(0, 12)}…` : '—');

const formatDateTime = (v) => {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString('vi-VN');
};

const submitReview = async (actionType) => {
  if (!detail.value || submitting.value) return;
  reviewError.value = '';
  if (actionType === 'REJECT' && !reviewNote.value.trim()) {
    reviewError.value = 'Vui lòng nhập lý do từ chối trước khi xác nhận.';
    return;
  }
  submitting.value = true;
  try {
    const res = await apiFetch(crawlerRunResultReview(props.runId, props.resultId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: actionType,
        note: reviewNote.value.trim(),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      reviewError.value = data.error || 'Không thể thực hiện kiểm duyệt đề xuất.';
      return;
    }
    invalidateApiCache(['laws', 'thong-bao', 'admin']);
    await fetchDetail();
    emit('reviewed', {
      action: actionType,
      message: data.message || 'Đã cập nhật trạng thái kiểm duyệt.',
      result: data.result,
    });
  } catch {
    reviewError.value = 'Lỗi kết nối máy chủ khi gửi quyết định kiểm duyệt.';
  } finally {
    submitting.value = false;
  }
};
</script>

<template>
  <div v-if="visible" class="modal-overlay" style="z-index: 1250" @click.self="emit('close')">
    <div
      class="modal-card fade-up"
      style="width: min(1140px, 96vw); max-height: 92vh; display: flex; flex-direction: column"
    >
      <!-- Thanh tiêu đề -->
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
            <h3 style="font-size: 16.5px; font-weight: 700; color: var(--text); margin: 0">
              So sánh phiên bản &amp; Kiểm duyệt văn bản
            </h3>
            <span
              v-if="detail"
              class="chip-status"
              :class="getCrawlerResultTypeMeta(detail.loai_ket_qua).chipClass"
            >
              {{ getCrawlerResultTypeMeta(detail.loai_ket_qua).label }}
            </span>
            <span
              v-if="detail"
              class="chip-status"
              :class="getCrawlerReviewStatusMeta(detail.trang_thai_duyet).chipClass"
            >
              {{ getCrawlerReviewStatusMeta(detail.trang_thai_duyet).label }}
            </span>
          </div>
          <div v-if="detail" style="font-size: 13px; color: var(--text2); margin-top: 4px">
            <strong>{{ detail.so_hieu || 'Chưa rõ số hiệu' }}</strong> —
            {{ detail.tieu_de || detail.url_nguon }}
          </div>
        </div>
        <button type="button" class="drawer-close-btn" @click="emit('close')">
          <i class="ti ti-x"></i>
        </button>
      </div>

      <!-- Nội dung cuộn -->
      <div style="overflow-y: auto; flex: 1; padding: 14px 2px">
        <div
          v-if="loading"
          style="padding: 40px 16px; text-align: center; color: var(--text2); font-size: 13.5px"
        >
          <i class="ti ti-loader-2" style="font-size: 20px; margin-right: 6px"></i>
          Đang tải dữ liệu đối chiếu phiên bản...
        </div>

        <div v-else-if="errorMsg" class="form-error-summary" style="margin: 12px 0; padding: 14px">
          {{ errorMsg }}
        </div>

        <template v-else-if="detail">
          <!-- Khung thông tin truy xuất nguồn -->
          <div
            style="
              padding: 12px 14px;
              background: var(--bg);
              border: 1px solid var(--border);
              border-radius: var(--radius);
              margin-bottom: 14px;
              font-size: 12.5px;
              display: grid;
              grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
              gap: 8px 16px;
            "
          >
            <div>
              <span style="color: var(--text3)">Phiên quét:</span>
              <strong style="margin-left: 6px">{{ detail.ma_lan_quet }}</strong>
            </div>
            <div>
              <span style="color: var(--text3)">Thời điểm quét:</span>
              <span style="margin-left: 6px">{{ formatDateTime(detail.thoi_gian_quet) }}</span>
            </div>
            <div>
              <span style="color: var(--text3)">Mã băm trước / sau:</span>
              <code style="margin-left: 6px; font-size: 11.5px">
                {{ shortHash(detail.hash_cu) }} → {{ shortHash(detail.hash_moi) }}
              </code>
            </div>
            <div>
              <span style="color: var(--text3)">Nguồn gốc:</span>
              <a
                :href="detail.url_nguon"
                target="_blank"
                rel="noopener noreferrer"
                style="margin-left: 6px; color: var(--accent); text-decoration: underline"
              >
                Mở trang văn bản nguồn
              </a>
            </div>
          </div>

          <div
            v-if="detail.tom_tat_thay_doi"
            style="
              padding: 10px 14px;
              background: var(--info-bg);
              border: 1px solid var(--info-border);
              color: var(--text);
              border-radius: var(--radius);
              font-size: 13px;
              margin-bottom: 14px;
            "
          >
            <strong>Tóm tắt phát hiện:</strong> {{ detail.tom_tat_thay_doi }}
          </div>

          <div
            v-if="detail.loi"
            class="form-error-summary"
            style="margin-bottom: 14px; font-size: 13px"
          >
            <strong>Chi tiết lỗi thu thập:</strong> {{ detail.loi }}
          </div>

          <!-- Thanh công cụ chế độ hiển thị Diff -->
          <div
            v-if="metadataRows.length > 0 || clauseRows.length > 0 || onlyChanged"
            style="
              display: flex;
              justify-content: space-between;
              align-items: center;
              flex-wrap: wrap;
              gap: 10px;
              margin-bottom: 12px;
            "
          >
            <div style="display: flex; align-items: center; gap: 6px">
              <button
                type="button"
                class="btn-sm"
                :class="diffMode === 'side' ? 'btn-primary' : 'btn-secondary'"
                @click="diffMode = 'side'"
              >
                So sánh song song
              </button>
              <button
                type="button"
                class="btn-sm"
                :class="diffMode === 'unified' ? 'btn-primary' : 'btn-secondary'"
                @click="diffMode = 'unified'"
              >
                So sánh hợp nhất
              </button>
            </div>

            <div style="display: flex; align-items: center; gap: 14px; font-size: 12.5px">
              <span v-if="detail.diff?.summary" style="color: var(--text2)">
                Thông tin đổi: <strong>{{ detail.diff.summary.metadataChangedCount }}</strong> ·
                Điều khoản thêm:
                <strong style="color: var(--success)">{{
                  detail.diff.summary.clausesAddedCount
                }}</strong>
                · Sửa:
                <strong style="color: #b45309">{{
                  detail.diff.summary.clausesModifiedCount
                }}</strong>
                · Lược bỏ:
                <strong style="color: var(--red)">{{
                  detail.diff.summary.clausesRemovedCount
                }}</strong>
              </span>
              <label style="display: inline-flex; align-items: center; gap: 6px; cursor: pointer">
                <input v-model="onlyChanged" type="checkbox" />
                <span>Chỉ hiện mục có thay đổi</span>
              </label>
            </div>
          </div>

          <!-- 1. Bảng so sánh thông tin định danh & hiệu lực -->
          <div v-if="metadataRows.length > 0" style="margin-bottom: 18px">
            <h4 style="font-size: 14px; font-weight: 600; margin: 0 0 8px 0; color: var(--text)">
              1. Đối chiếu thông tin văn bản &amp; tình trạng hiệu lực
            </h4>
            <div style="overflow-x: auto">
              <table class="saas-table" style="min-width: 640px">
                <thead>
                  <tr>
                    <th style="width: 180px">Trường thông tin</th>
                    <th>Phiên bản đang lưu</th>
                    <th>Phiên bản mới thu thập</th>
                    <th style="width: 120px">Biến động</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="m in metadataRows" :key="m.field">
                    <td style="font-weight: 600">
                      {{ m.label }}
                      <span
                        v-if="m.isLegal"
                        style="
                          display: block;
                          font-size: 11px;
                          font-weight: 400;
                          color: var(--text3);
                        "
                      >
                        Trường pháp lý
                      </span>
                    </td>
                    <td
                      :style="{
                        background:
                          m.changeType === 'MODIFIED' || m.changeType === 'REMOVED'
                            ? '#FEF2F2'
                            : 'transparent',
                        color: 'var(--text2)',
                      }"
                    >
                      {{ formatFieldValue(m.field, m.before) }}
                    </td>
                    <td
                      :style="{
                        background:
                          m.changeType === 'MODIFIED' || m.changeType === 'ADDED'
                            ? '#ECFDF5'
                            : 'transparent',
                        fontWeight: m.changeType !== 'UNCHANGED' ? '600' : '400',
                      }"
                    >
                      {{ formatFieldValue(m.field, m.after) }}
                    </td>
                    <td>
                      <span
                        class="chip-status"
                        :class="getDiffChangeTypeMeta(m.changeType).chipClass"
                      >
                        {{ getDiffChangeTypeMeta(m.changeType).label }}
                      </span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <!-- 2. So sánh điều khoản & phụ lục -->
          <div v-if="clauseRows.length > 0" style="margin-bottom: 16px">
            <h4 style="font-size: 14px; font-weight: 600; margin: 0 0 8px 0; color: var(--text)">
              2. Đối chiếu nội dung điều khoản &amp; phụ lục ({{ clauseRows.length }} mục)
            </h4>

            <div
              v-for="(cl, idx) in clauseRows"
              :key="`${cl.key}-${idx}`"
              style="
                border: 1px solid var(--border);
                border-radius: var(--radius);
                margin-bottom: 10px;
                overflow: hidden;
              "
            >
              <div
                style="
                  padding: 8px 12px;
                  background: var(--bg);
                  border-bottom: 1px solid var(--border);
                  display: flex;
                  justify-content: space-between;
                  align-items: center;
                  gap: 8px;
                "
              >
                <strong style="font-size: 13px; color: var(--text)">
                  {{ cl.titleAfter || cl.titleBefore }}
                </strong>
                <span class="chip-status" :class="getDiffChangeTypeMeta(cl.changeType).chipClass">
                  {{ getDiffChangeTypeMeta(cl.changeType).label }}
                </span>
              </div>

              <!-- Chế độ song song -->
              <div
                v-if="diffMode === 'side'"
                style="display: grid; grid-template-columns: 1fr 1fr; font-size: 12.5px"
              >
                <div
                  style="
                    padding: 10px 12px;
                    border-right: 1px solid var(--border);
                    white-space: pre-wrap;
                    line-height: 1.55;
                  "
                  :style="{
                    background:
                      cl.changeType === 'REMOVED'
                        ? '#FEF2F2'
                        : cl.changeType === 'MODIFIED'
                          ? '#FFFBEB'
                          : '#FFFFFF',
                  }"
                >
                  <div style="font-size: 11px; color: var(--text3); margin-bottom: 4px">
                    Bản trước khi quét
                  </div>
                  {{ cl.contentBefore || '(Chưa có điều khoản này)' }}
                </div>
                <div
                  style="padding: 10px 12px; white-space: pre-wrap; line-height: 1.55"
                  :style="{
                    background:
                      cl.changeType === 'ADDED' || cl.changeType === 'MODIFIED'
                        ? '#ECFDF5'
                        : '#FFFFFF',
                  }"
                >
                  <div style="font-size: 11px; color: var(--text3); margin-bottom: 4px">
                    Bản mới thu thập
                  </div>
                  {{ cl.contentAfter || '(Đã lược bỏ ở bản mới)' }}
                </div>
              </div>

              <!-- Chế độ hợp nhất từng dòng -->
              <div v-else style="padding: 10px 12px; font-size: 12.5px; line-height: 1.55">
                <template v-if="cl.lineDiff && cl.lineDiff.length > 0">
                  <div
                    v-for="(ln, lIdx) in cl.lineDiff"
                    :key="lIdx"
                    style="padding: 2px 6px; border-radius: 4px; white-space: pre-wrap"
                    :style="{
                      background:
                        ln.type === 'added'
                          ? '#DCFCE7'
                          : ln.type === 'removed'
                            ? '#FEE2E2'
                            : 'transparent',
                      color:
                        ln.type === 'added'
                          ? '#166534'
                          : ln.type === 'removed'
                            ? '#991B1B'
                            : 'var(--text)',
                    }"
                  >
                    <strong>{{
                      ln.type === 'added' ? '+ ' : ln.type === 'removed' ? '− ' : '  '
                    }}</strong>{{ ln.text }}
                  </div>
                </template>
                <div v-else style="white-space: pre-wrap; color: var(--text2)">
                  {{ cl.contentAfter || cl.contentBefore }}
                </div>
              </div>
            </div>
          </div>

          <div
            v-if="metadataRows.length === 0 && clauseRows.length === 0 && !detail.loi"
            style="
              padding: 24px;
              text-align: center;
              color: var(--text3);
              background: var(--bg);
              border-radius: var(--radius);
            "
          >
            Không có sự khác biệt nội dung pháp lý cần hiển thị ở chế độ lọc hiện tại.
          </div>

          <!-- 3. Khung quyết định kiểm duyệt (Phương án C) -->
          <div
            v-if="detail.trang_thai_duyet === 'PENDING_REVIEW'"
            style="
              margin-top: 16px;
              padding: 14px 16px;
              background: #fffbeb;
              border: 1px solid #fde68a;
              border-radius: var(--radius);
            "
          >
            <div style="font-size: 14px; font-weight: 700; color: #92400e; margin-bottom: 6px">
              Thẩm định &amp; Kiểm duyệt thay đổi pháp lý
            </div>
            <p style="font-size: 12.5px; color: #78350f; margin: 0 0 10px 0">
              Theo nguyên tắc bảo toàn dữ liệu pháp lý, thay đổi trên chỉ được áp dụng vào cơ sở dữ
              liệu văn bản chính thức sau khi Quản trị viên phê duyệt. Nếu từ chối, bắt buộc ghi rõ
              lý do.
            </p>
            <textarea
              v-model="reviewNote"
              rows="2"
              placeholder="Nhập ghi chú phê duyệt hoặc lý do từ chối..."
              style="width: 100%; margin-bottom: 10px; font-size: 13px"
            ></textarea>
            <div v-if="reviewError" class="form-error-summary" style="margin-bottom: 10px">
              {{ reviewError }}
            </div>
            <div style="display: flex; justify-content: flex-end; gap: 10px; flex-wrap: wrap">
              <button
                type="button"
                class="btn-secondary"
                style="border-color: var(--danger-border); color: var(--red)"
                :disabled="submitting"
                @click="submitReview('REJECT')"
              >
                <i class="ti ti-circle-x"></i>
                <span>{{ submitting ? 'Đang xử lý...' : 'Từ chối đề xuất' }}</span>
              </button>
              <button
                type="button"
                class="btn-primary"
                :disabled="submitting"
                @click="submitReview('APPROVE')"
              >
                <i class="ti ti-circle-check"></i>
                <span>{{
                  submitting ? 'Đang cập nhật...' : 'Phê duyệt & Áp dụng chính thức'
                }}</span>
              </button>
            </div>
          </div>

          <!-- Thông tin đã kiểm duyệt -->
          <div
            v-else-if="
              detail.trang_thai_duyet === 'APPROVED' || detail.trang_thai_duyet === 'REJECTED'
            "
            style="
              margin-top: 14px;
              padding: 12px 14px;
              background: var(--bg);
              border: 1px solid var(--border);
              border-radius: var(--radius);
              font-size: 12.5px;
            "
          >
            <strong>Kết quả kiểm duyệt:</strong>
            {{ getCrawlerReviewStatusMeta(detail.trang_thai_duyet).label }}
            <span v-if="detail.nguoi_duyet_ten"> bởi {{ detail.nguoi_duyet_ten }}</span>
            <span v-if="detail.duyet_luc"> lúc {{ formatDateTime(detail.duyet_luc) }}</span
            >.
            <div v-if="detail.ghi_chu_duyet" style="margin-top: 4px; color: var(--text2)">
              Ghi chú: {{ detail.ghi_chu_duyet }}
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
