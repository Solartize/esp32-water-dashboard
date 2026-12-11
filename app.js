/**
 * ============================================================================
 * WATER QUALITY MONITORING SYSTEM — ESP32 + BLYNK CLOUD (SCADA DASHBOARD)
 * ============================================================================
 * Cấu trúc file:
 *   1. Cấu hình Blynk (điền TOKEN tại đây) & cấu hình hệ thống
 *   2. Tiện ích chung + lưu trữ localStorage
 *   3. Trạng thái ứng dụng & tham chiếu DOM
 *   4. Nguồn dữ liệu: Blynk HTTP REST API & Mock Data
 *   5. Kiểm tra dữ liệu cảm biến (NaN, âm, ngoài dải đo)
 *   6. Phân loại ngưỡng & tính WQI
 *   7. Thống kê phiên đo (Min / Max / Avg)
 *   8. Quản lý biểu đồ Chart.js (Dual Y-Axis + vùng ngưỡng)
 *   9. Âm thanh cảnh báo (Web Audio API) & Nhật ký sự kiện
 *  10. Cập nhật DOM (thẻ KPI, header, bảng lịch sử)
 *  11. Xuất CSV
 *  12. Panel cấu hình ngưỡng
 *  13. Vòng lặp lấy mẫu, watchdog kết nối & khởi động
 * ============================================================================
 */
"use strict";

/* ============================================================================
 * 1. CẤU HÌNH BLYNK CLOUD — NGƯỜI DÙNG ĐIỀN THÔNG TIN TẠI ĐÂY
 * ========================================================================== */

/**
 * >>> DÁN MÃ BLYNK_AUTH_TOKEN CỦA BẠN VÀO DÒNG DƯỚI <<<
 * Lấy tại: blynk.cloud → Devices → chọn thiết bị ESP32 → tab "Device Info"
 * → sao chép giá trị BLYNK_AUTH_TOKEN và dán vào giữa hai dấu ngoặc kép.
 * Khi chưa điền, Dashboard tự khởi động ở chế độ Mock Data.
 */
const BLYNK_AUTH_TOKEN = "mPSfigBRoyEOkorDaPZQgJFPId0A5x1q";

/** Máy chủ Blynk (đổi thành "sgp1.blynk.cloud", "ny3.blynk.cloud"... nếu tài khoản thuộc server khu vực) */
const BLYNK_SERVER = "sgp1.blynk.cloud";

/** Chân ảo đã cấu hình trên ESP32 */
const PIN_TDS = "V0"; // TDS (ppm)
const PIN_TEMP = "V1"; // Nhiệt độ (°C)

/** Kiểm tra thêm ESP32 có đang online trên Blynk không (endpoint isHardwareConnected) */
const CHECK_HARDWARE_CONNECTED = false;

const TOKEN_PLACEHOLDER = "YOUR_BLYNK_AUTH_TOKEN_HERE";

/** Cấu hình hệ thống */
const CONFIG = Object.freeze({
  POLL_INTERVAL_MS: 2000, // Chu kỳ lấy mẫu
  FETCH_TIMEOUT_MS: 4000, // Hủy request nếu Blynk không phản hồi
  STALE_AFTER_MS: 6000, // Quá 6s không có dữ liệu mới → "Tín hiệu trễ"
  OFFLINE_AFTER_MS: 10000, // Quá 10s → Offline + ghi nhật ký
  MAX_CHART_POINTS: 20, // Số mốc thời gian trên biểu đồ
  MAX_TABLE_ROWS: 200, // Số dòng hiển thị trên bảng lịch sử (CSV vẫn xuất đủ)
  MAX_LOG_ROWS: 300, // Số dòng tối đa của nhật ký sự kiện
  TEMP_WARN_MARGIN: 1.5, // Cảnh báo "gần ngưỡng" khi nhiệt độ ≥ (tối đa − 1.5°C)
  TEMP_BAR_MIN: 10, // Giá trị đầu thanh mức nhiệt độ
  MOCK_FAULT_PROBABILITY: 0.02, // Xác suất Mock sinh lỗi cảm biến để test nhật ký
  SENSOR_RANGE: { TDS_MAX: 5000, TEMP_MIN: 0, TEMP_MAX: 85 },
  STORAGE_KEYS: { SETTINGS: "wqd.settings.v2", MODE: "wqd.mode.v2" },
});

/** Ngưỡng mặc định (người dùng chỉnh được trên web) */
const DEFAULT_SETTINGS = Object.freeze({
  tdsWarn: 300,
  tdsMax: 600,
  tempMax: 32,
  soundEnabled: false,
});

/** Nhãn & màu cho từng mức trạng thái */
const LEVEL_RANK = { safe: 0, warning: 1, danger: 2 };
const LEVEL_COLORS = { safe: "#22c55e", warning: "#f5b301", danger: "#ff4d4f" };
const SERIES_COLORS = { tds: "#38bdf8", temp: "#fb923c" };
const TDS_LABELS = { safe: "An toàn", warning: "Cảnh báo", danger: "Nguy hiểm" };
const TEMP_LABELS = { safe: "Bình thường", warning: "Gần ngưỡng", danger: "Vượt ngưỡng" };
const OVERALL_LABELS = { safe: "An toàn", warning: "Cảnh báo", danger: "Nguy hiểm" };
const LOG_LEVELS = {
  info: { label: "Info", state: "info" },
  warning: { label: "Cảnh báo", state: "warning" },
  danger: { label: "Nguy hiểm", state: "danger" },
  error: { label: "Lỗi", state: "fault" },
};
const GAUGE_CIRCUMFERENCE = 2 * Math.PI * 52; // r = 52 trong SVG

/* ============================================================================
 * 2. TIỆN ÍCH CHUNG & LƯU TRỮ
 * ========================================================================== */

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const round1 = (v) => Math.round(v * 10) / 10;
const lerp = (x, x0, x1, y0, y1) => y0 + (y1 - y0) * clamp((x - x0) / (x1 - x0), 0, 1);
const pad2 = (n) => String(n).padStart(2, "0");
const formatTime = (d) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
const formatDateTime = (d) =>
  `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${formatTime(d)}`;

function isTokenConfigured() {
  return Boolean(BLYNK_AUTH_TOKEN && BLYNK_AUTH_TOKEN.trim() && BLYNK_AUTH_TOKEN !== TOKEN_PLACEHOLDER);
}

/** Chuyển giá trị bất kỳ sang số; null/rỗng/undefined → NaN (tránh Number(null) = 0) */
function toNumber(value) {
  if (value === null || value === undefined) return NaN;
  if (typeof value === "string" && value.trim() === "") return NaN;
  return Number(Array.isArray(value) ? value[0] : value);
}

/** Tạo ô bảng an toàn (dùng textContent, không chèn HTML) */
function createCell(content, className) {
  const td = document.createElement("td");
  if (className) td.className = className;
  if (content instanceof Node) td.appendChild(content);
  else td.textContent = String(content);
  return td;
}

function createPill(text, state) {
  const span = document.createElement("span");
  span.className = "pill";
  span.dataset.state = state;
  span.textContent = text;
  return span;
}

/** Đọc/ghi localStorage có bắt lỗi (trình duyệt chặn storage, chế độ ẩn danh...) */
const Storage = {
  read(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  write(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      console.warn("[Storage] Không thể lưu:", err);
    }
  },
};

/* ============================================================================
 * 3. TRẠNG THÁI ỨNG DỤNG & DOM
 * ========================================================================== */

const createStat = () => ({ min: Infinity, max: -Infinity, sum: 0, count: 0 });

const state = {
  mode: null, // "live" | "mock"
  settings: { ...DEFAULT_SETTINGS },
  isFetching: false,
  lastDataAt: 0, // Timestamp dữ liệu mới nhất từ ESP32
  lastLatencyMs: null,
  connection: null, // "online" | "stale" | "offline"
  faults: new Map(), // Lỗi đang hoạt động (chống ghi trùng nhật ký)
  levels: { tds: null, temp: null }, // Mức hiện tại để phát hiện chuyển ngưỡng
  lastReading: null,
  chartPaused: false,
  chartBuffer: [],
  sessionStartedAt: null,
  stats: { tds: createStat(), temp: createStat() },
  history: [],
  recordSeq: 0,
  logCount: 0,
  alertCount: 0,
  audioCtx: null,
  mock: { tds: 240, trend: 1, temp: 26.8 },
};

const $ = (id) => document.getElementById(id);
const dom = {
  connStatus: $("connStatus"),
  connText: $("connText"),
  lastSeenText: $("lastSeenText"),
  pollIntervalText: $("pollIntervalText"),
  latencyText: $("latencyText"),
  clockText: $("clockText"),
  modeButtons: document.querySelectorAll(".mode-btn"),

  wqiCard: $("wqiCard"),
  wqiBadge: $("wqiBadge"),
  wqiValue: $("wqiValue"),
  wqiGaugeFill: $("wqiGaugeFill"),
  wqiSubIndex: $("wqiSubIndex"),

  tdsCard: $("tdsCard"),
  tdsBadge: $("tdsBadge"),
  tdsValue: $("tdsValue"),
  tdsBar: $("tdsBar"),
  tdsMarker: $("tdsMarker"),
  tdsWarnLabel: $("tdsWarnLabel"),
  tdsMaxLabel: $("tdsMaxLabel"),
  tdsStatMin: $("tdsStatMin"),
  tdsStatMax: $("tdsStatMax"),
  tdsStatAvg: $("tdsStatAvg"),
  tdsUpdated: $("tdsUpdated"),

  tempCard: $("tempCard"),
  tempBadge: $("tempBadge"),
  tempValue: $("tempValue"),
  tempBar: $("tempBar"),
  tempMarker: $("tempMarker"),
  tempScaleMinLabel: $("tempScaleMinLabel"),
  tempWarnLabel: $("tempWarnLabel"),
  tempMaxLabel: $("tempMaxLabel"),
  tempStatMin: $("tempStatMin"),
  tempStatMax: $("tempStatMax"),
  tempStatAvg: $("tempStatAvg"),
  tempUpdated: $("tempUpdated"),

  liveChart: $("liveChart"),
  chartWindowText: $("chartWindowText"),
  sessionStartText: $("sessionStartText"),
  sessionSamples: $("sessionSamples"),
  pauseChartBtn: $("pauseChartBtn"),
  pauseChartText: $("pauseChartText"),
  clearChartBtn: $("clearChartBtn"),
  chartPausedBadge: $("chartPausedBadge"),

  settingsForm: $("settingsForm"),
  inputTdsWarn: $("inputTdsWarn"),
  inputTdsMax: $("inputTdsMax"),
  inputTempMax: $("inputTempMax"),
  soundToggle: $("soundToggle"),
  testSoundBtn: $("testSoundBtn"),
  resetSettingsBtn: $("resetSettingsBtn"),
  settingsMsg: $("settingsMsg"),

  logBody: $("logBody"),
  logCount: $("logCount"),
  alertCount: $("alertCount"),
  clearLogBtn: $("clearLogBtn"),

  historyBody: $("historyBody"),
  historyCount: $("historyCount"),
  clearHistoryBtn: $("clearHistoryBtn"),
  exportCsvBtn: $("exportCsvBtn"),
};

/* ============================================================================
 * 4. NGUỒN DỮ LIỆU: BLYNK HTTP REST API & MOCK DATA
 * ========================================================================== */

/** fetch có giới hạn thời gian chờ */
async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { cache: "no-store", signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lấy V0 (TDS) và V1 (Nhiệt độ) từ Blynk Cloud trong 1 request:
 *   GET https://{BLYNK_SERVER}/external/api/get?token={TOKEN}&V0&V1  →  {"V0": 250, "V1": 27.5}
 * Kèm kiểm tra ESP32 online:
 *   GET https://{BLYNK_SERVER}/external/api/isHardwareConnected?token={TOKEN}  →  true | false
 */
async function fetchBlynkData() {
  if (!isTokenConfigured()) {
    throw new Error("Chưa cấu hình BLYNK_AUTH_TOKEN trong app.js");
  }

  const base = `https://${BLYNK_SERVER}/external/api`;
  const token = encodeURIComponent(BLYNK_AUTH_TOKEN.trim());
  const startedAt = performance.now();

  const requests = [fetchWithTimeout(`${base}/get?token=${token}&${PIN_TDS}&${PIN_TEMP}`, CONFIG.FETCH_TIMEOUT_MS)];
  if (CHECK_HARDWARE_CONNECTED) {
    requests.push(fetchWithTimeout(`${base}/isHardwareConnected?token=${token}`, CONFIG.FETCH_TIMEOUT_MS));
  }

  const [dataRes, hwRes] = await Promise.all(requests);
  const latencyMs = Math.round(performance.now() - startedAt);

  if (!dataRes.ok) {
    throw new Error(`Blynk API lỗi HTTP ${dataRes.status}${dataRes.status === 400 ? " (Token không hợp lệ?)" : ""}`);
  }
  if (hwRes && hwRes.ok) {
    const isConnected = (await hwRes.text()).trim();
    if (isConnected === "false") throw new Error("ESP32 đang offline trên Blynk Cloud");
  }

  const data = await dataRes.json();
  return { raw: { tds: data[PIN_TDS], temp: data[PIN_TEMP] }, latencyMs };
}

/**
 * Sinh dữ liệu giả lập mượt (random walk) đi qua đủ 3 vùng ngưỡng hiện tại.
 * Thỉnh thoảng sinh lỗi cảm biến (NaN, âm, -127°C) để kiểm thử Nhật ký sự kiện.
 */
function generateMockData() {
  const m = state.mock;
  const s = state.settings;
  const tdsLow = s.tdsWarn * 0.55;
  const tdsHigh = s.tdsMax * 1.15;
  const step = Math.max(4, (s.tdsMax - s.tdsWarn) / 12);

  if (m.tds > tdsHigh) m.trend = -1;
  else if (m.tds < tdsLow) m.trend = 1;
  else if (Math.random() < 0.1) m.trend *= -1;

  m.tds = clamp(m.tds + m.trend * step * (0.4 + Math.random()) + (Math.random() - 0.5) * step * 0.6, 0, s.tdsMax * 1.4);
  m.temp = clamp(m.temp + (Math.random() - 0.48) * 0.6, s.tempMax - 10, s.tempMax + 2);

  const raw = { tds: Math.round(m.tds), temp: round1(m.temp) };

  if (Math.random() < CONFIG.MOCK_FAULT_PROBABILITY) {
    const faults = [{ tds: NaN }, { tds: -15 }, { temp: -127 }];
    Object.assign(raw, faults[Math.floor(Math.random() * faults.length)]);
  }
  return { raw, latencyMs: null };
}

/* ============================================================================
 * 5. KIỂM TRA DỮ LIỆU CẢM BIẾN
 * ========================================================================== */

/** Trả về giá trị đã chuẩn hóa và thông báo lỗi riêng cho từng cảm biến */
function validateReading(raw) {
  const { TDS_MAX, TEMP_MIN, TEMP_MAX } = CONFIG.SENSOR_RANGE;
  const tds = toNumber(raw.tds);
  const temp = toNumber(raw.temp);
  const result = { tds: NaN, temp: NaN, tdsError: null, tempError: null };

  if (!Number.isFinite(tds)) result.tdsError = "Cảm biến TDS trả về giá trị không hợp lệ (NaN/rỗng)";
  else if (tds < 0) result.tdsError = `Cảm biến TDS trả về giá trị âm (${tds} ppm) – kiểm tra đầu dò`;
  else if (tds > TDS_MAX) result.tdsError = `TDS vượt dải đo cảm biến (${tds} > ${TDS_MAX} ppm)`;
  else result.tds = Math.round(tds);

  if (!Number.isFinite(temp)) result.tempError = "Cảm biến nhiệt độ trả về giá trị không hợp lệ (NaN/rỗng)";
  else if (temp === -127) result.tempError = "DS18B20 mất kết nối (trả về -127 °C) – kiểm tra dây tín hiệu";
  else if (temp < TEMP_MIN) result.tempError = `Nhiệt độ âm bất thường (${temp} °C) – kiểm tra cảm biến`;
  else if (temp >= TEMP_MAX) result.tempError = `Nhiệt độ ngoài dải đo (${temp} °C) – cảm biến có thể lỗi`;
  else result.temp = round1(temp);

  result.ok = !result.tdsError && !result.tempError;
  return result;
}

/* ============================================================================
 * 6. PHÂN LOẠI NGƯỠNG & TÍNH WQI
 * ========================================================================== */

function classifyTds(tds, s) {
  if (tds < s.tdsWarn) return "safe";
  if (tds <= s.tdsMax) return "warning";
  return "danger";
}

function classifyTemp(temp, s) {
  if (temp > s.tempMax) return "danger";
  if (temp >= s.tempMax - CONFIG.TEMP_WARN_MARGIN) return "warning";
  return "safe";
}

const worstLevel = (a, b) => (LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b);

/** Chỉ số phụ TDS (0–100): ≤ ½ ngưỡng cảnh báo = 100, giảm dần theo các ngưỡng */
function tdsSubIndex(tds, s) {
  const half = s.tdsWarn / 2;
  if (tds <= half) return 100;
  if (tds <= s.tdsWarn) return lerp(tds, half, s.tdsWarn, 100, 75);
  if (tds <= s.tdsMax) return lerp(tds, s.tdsWarn, s.tdsMax, 75, 45);
  return lerp(tds, s.tdsMax, s.tdsMax * 2, 45, 0);
}

/** Chỉ số phụ Nhiệt độ (0–100): vùng lý tưởng 20 °C → (tối đa − 4 °C, tối đa 28 °C) */
function tempSubIndex(temp, s) {
  const idealMin = 20;
  const idealMax = Math.max(idealMin, Math.min(28, s.tempMax - 4));
  if (temp < idealMin) return lerp(temp, idealMin - 15, idealMin, 0, 100);
  if (temp <= idealMax) return 100;
  if (temp <= s.tempMax) return lerp(temp, idealMax, s.tempMax, 100, 60);
  return lerp(temp, s.tempMax, s.tempMax + 8, 60, 0);
}

/**
 * WQI = 0.7 × Q_TDS + 0.3 × Q_Nhiệt độ
 * Quy tắc giới hạn trần: TDS nguy hiểm → WQI ≤ 39; nhiệt độ vượt ngưỡng → WQI ≤ 59
 */
function calculateWQI(tds, temp, s) {
  const qTds = tdsSubIndex(tds, s);
  const qTemp = tempSubIndex(temp, s);
  let wqi = 0.7 * qTds + 0.3 * qTemp;
  if (classifyTds(tds, s) === "danger") wqi = Math.min(wqi, 39);
  if (classifyTemp(temp, s) === "danger") wqi = Math.min(wqi, 59);
  return { value: Math.round(clamp(wqi, 0, 100)), qTds: Math.round(qTds), qTemp: Math.round(qTemp) };
}

function rateWQI(value) {
  if (value >= 80) return { label: "Tốt", state: "safe" };
  if (value >= 60) return { label: "Trung bình", state: "info" };
  if (value >= 40) return { label: "Ô nhiễm", state: "warning" };
  return { label: "Nguy hiểm", state: "danger" };
}

/** Gom toàn bộ đánh giá cho một mẫu đo */
function evaluateReading(tds, temp, s = state.settings) {
  const tdsLevel = classifyTds(tds, s);
  const tempLevel = classifyTemp(temp, s);
  const wqi = calculateWQI(tds, temp, s);
  return { tds, temp, tdsLevel, tempLevel, wqi, rating: rateWQI(wqi.value), overall: worstLevel(tdsLevel, tempLevel) };
}

/* ============================================================================
 * 7. THỐNG KÊ PHIÊN ĐO
 * ========================================================================== */

function addStat(stat, value) {
  stat.min = Math.min(stat.min, value);
  stat.max = Math.max(stat.max, value);
  stat.sum += value;
  stat.count += 1;
}

function resetSession() {
  state.stats = { tds: createStat(), temp: createStat() };
  state.chartBuffer = [];
  state.sessionStartedAt = new Date();
}

/* ============================================================================
 * 8. BIỂU ĐỒ CHART.JS — DUAL Y-AXIS + VÙNG NGƯỠNG
 * ========================================================================== */

let liveChart = null;

/** Plugin vẽ vùng màu ngưỡng TDS (trục trái) và vạch nhiệt độ tối đa (trục phải) */
const thresholdZonePlugin = {
  id: "thresholdZones",
  beforeDatasetsDraw(chart) {
    const { ctx, chartArea, scales } = chart;
    const yTds = scales.yTds;
    const yTemp = scales.yTemp;
    if (!chartArea || !yTds || !yTemp) return;

    const s = state.settings;
    const { left, right, top, bottom } = chartArea;
    const width = right - left;

    const band = (from, to, color) => {
      const y1 = clamp(yTds.getPixelForValue(to), top, bottom);
      const y2 = clamp(yTds.getPixelForValue(from), top, bottom);
      if (y2 - y1 > 0) {
        ctx.fillStyle = color;
        ctx.fillRect(left, y1, width, y2 - y1);
      }
    };

    const line = (y, color, text, alignRight) => {
      if (y < top || y > bottom) return;
      ctx.strokeStyle = color;
      ctx.setLineDash([5, 5]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      ctx.font = "600 10px 'JetBrains Mono', monospace";
      ctx.textAlign = alignRight ? "right" : "left";
      ctx.fillText(text, alignRight ? right - 6 : left + 6, y - 4);
    };

    ctx.save();
    band(yTds.min, s.tdsWarn, "rgba(34, 197, 94, 0.07)");
    band(s.tdsWarn, s.tdsMax, "rgba(245, 179, 1, 0.08)");
    band(s.tdsMax, yTds.max, "rgba(255, 77, 79, 0.08)");
    line(yTds.getPixelForValue(s.tdsWarn), "rgba(245, 179, 1, 0.75)", `TDS ${s.tdsWarn} ppm`, false);
    line(yTds.getPixelForValue(s.tdsMax), "rgba(255, 77, 79, 0.8)", `TDS max ${s.tdsMax} ppm`, false);
    line(yTemp.getPixelForValue(s.tempMax), "rgba(251, 146, 60, 0.85)", `T max ${s.tempMax} °C`, true);
    ctx.restore();
  },
};

/** Màu điểm dữ liệu: đổi sang vàng/đỏ khi giá trị vượt ngưỡng */
function pointColor(context, kind) {
  if (context.type !== "data" || typeof context.raw !== "number") return SERIES_COLORS[kind];
  const level = kind === "tds" ? classifyTds(context.raw, state.settings) : classifyTemp(context.raw, state.settings);
  return level === "safe" ? SERIES_COLORS[kind] : LEVEL_COLORS[level];
}

function tdsAreaFill(context) {
  const { ctx, chartArea } = context.chart;
  if (!chartArea) return "rgba(56, 189, 248, 0.12)";
  const g = ctx.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
  g.addColorStop(0, "rgba(56, 189, 248, 0.22)");
  g.addColorStop(1, "rgba(56, 189, 248, 0)");
  return g;
}

function initChart() {
  if (typeof Chart === "undefined") {
    logEvent("error", "Hệ thống", "Không tải được thư viện Chart.js (kiểm tra kết nối Internet/CDN)");
    return;
  }

  Chart.defaults.color = "#93a3b8";
  Chart.defaults.font.family = "'JetBrains Mono', ui-monospace, monospace";
  Chart.defaults.font.size = 11;

  const gridColor = "rgba(148, 163, 184, 0.08)";
  const commonDataset = {
    data: [],
    tension: 0.35,
    borderWidth: 2.25,
    pointRadius: 3,
    pointHoverRadius: 6,
    pointBorderColor: "#04070d",
    pointBorderWidth: 1.5,
  };

  liveChart = new Chart(dom.liveChart.getContext("2d"), {
    type: "line",
    data: {
      labels: [],
      datasets: [
        {
          ...commonDataset,
          label: "TDS",
          yAxisID: "yTds",
          borderColor: SERIES_COLORS.tds,
          backgroundColor: tdsAreaFill,
          fill: "origin",
          pointBackgroundColor: (c) => pointColor(c, "tds"),
        },
        {
          ...commonDataset,
          label: "Nhiệt độ",
          yAxisID: "yTemp",
          borderColor: SERIES_COLORS.temp,
          backgroundColor: SERIES_COLORS.temp,
          fill: false,
          pointStyle: "rectRot",
          pointRadius: 3.5,
          pointBackgroundColor: (c) => pointColor(c, "temp"),
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 300 },
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: "rgba(8, 14, 26, 0.95)",
          borderColor: "rgba(148, 163, 184, 0.25)",
          borderWidth: 1,
          padding: 10,
          titleColor: "#e6edf7",
          bodyColor: "#cbd5e1",
          callbacks: {
            label: (item) =>
              ` ${item.dataset.label}: ${item.formattedValue} ${item.dataset.yAxisID === "yTds" ? "ppm" : "°C"}`,
          },
        },
      },
      scales: {
        x: {
          grid: { color: gridColor },
          ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 6 },
        },
        yTds: {
          type: "linear",
          position: "left",
          min: 0,
          grid: { color: gridColor },
          title: { display: true, text: "TDS (ppm)", color: SERIES_COLORS.tds },
          ticks: { color: SERIES_COLORS.tds },
        },
        yTemp: {
          type: "linear",
          position: "right",
          grid: { drawOnChartArea: false },
          title: { display: true, text: "Nhiệt độ (°C)", color: SERIES_COLORS.temp },
          ticks: { color: SERIES_COLORS.temp },
        },
      },
    },
    plugins: [thresholdZonePlugin],
  });

  updateChartScales();
}

/** Cập nhật dải trục tung theo ngưỡng đang cấu hình */
function updateChartScales() {
  if (!liveChart) return;
  const s = state.settings;
  liveChart.options.scales.yTds.suggestedMax = Math.ceil((s.tdsMax * 1.3) / 50) * 50;
  liveChart.options.scales.yTemp.suggestedMin = Math.floor(s.tempMax - 14);
  liveChart.options.scales.yTemp.suggestedMax = Math.ceil(s.tempMax + 4);
  liveChart.update("none");
}

/** Vẽ lại biểu đồ từ bộ đệm (bỏ qua khi đang tạm dừng) */
function renderChart() {
  if (!liveChart || state.chartPaused) return;
  const buffer = state.chartBuffer;
  liveChart.data.labels = buffer.map((p) => p.label);
  liveChart.data.datasets[0].data = buffer.map((p) => p.tds);
  liveChart.data.datasets[1].data = buffer.map((p) => p.temp);
  liveChart.update();
}

function toggleChartPause() {
  state.chartPaused = !state.chartPaused;
  const paused = state.chartPaused;
  dom.pauseChartBtn.setAttribute("aria-pressed", String(paused));
  dom.pauseChartText.textContent = paused ? "Tiếp tục" : "Tạm dừng";
  dom.pauseChartBtn.querySelector(".icon-pause").hidden = paused;
  dom.pauseChartBtn.querySelector(".icon-play").hidden = !paused;
  dom.chartPausedBadge.hidden = !paused;
  if (!paused) renderChart();
}

function clearChartSession() {
  resetSession();
  renderChart();
  if (liveChart && state.chartPaused) {
    // Khi đang tạm dừng vẫn xóa hình đang hiển thị
    liveChart.data.labels = [];
    liveChart.data.datasets.forEach((d) => (d.data = []));
    liveChart.update();
  }
  renderStats();
  logEvent("info", "Hệ thống", "Đã xóa biểu đồ và thống kê phiên đo, bắt đầu phiên mới");
}

/* ============================================================================
 * 9. ÂM THANH CẢNH BÁO & NHẬT KÝ SỰ KIỆN
 * ========================================================================== */

function getAudioContext() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!state.audioCtx) state.audioCtx = new AudioCtx();
  if (state.audioCtx.state === "suspended") state.audioCtx.resume();
  return state.audioCtx;
}

/** Tiếng bíp: cảnh báo = 1 tiếng trầm, nguy hiểm = 3 tiếng cao */
function playAlarm(level, { force = false } = {}) {
  if (!force && !state.settings.soundEnabled) return;
  const ctx = getAudioContext();
  if (!ctx) return;

  const pattern = level === "danger" ? { freq: 1046, count: 3 } : { freq: 740, count: 1 };
  for (let i = 0; i < pattern.count; i++) {
    const start = ctx.currentTime + i * 0.22;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "square";
    osc.frequency.setValueAtTime(pattern.freq, start);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.12, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.16);
    osc.connect(gain).connect(ctx.destination);
    osc.start(start);
    osc.stop(start + 0.18);
  }
}

/** Ghi một dòng vào Nhật ký sự kiện */
function logEvent(level, source, message) {
  const meta = LOG_LEVELS[level] || LOG_LEVELS.info;
  state.logCount += 1;
  if (level !== "info") state.alertCount += 1;

  const empty = dom.logBody.querySelector(".empty-row");
  if (empty) empty.remove();

  const tr = document.createElement("tr");
  tr.className = "row-new";
  tr.append(
    createCell(formatDateTime(new Date()), "num"),
    createCell(createPill(meta.label, meta.state)),
    createCell(source),
    createCell(message)
  );
  dom.logBody.prepend(tr);
  while (dom.logBody.children.length > CONFIG.MAX_LOG_ROWS) dom.logBody.lastElementChild.remove();

  dom.logCount.textContent = state.logCount;
  dom.alertCount.textContent = state.alertCount;
}

function clearLog() {
  state.logCount = 0;
  state.alertCount = 0;
  dom.logBody.innerHTML = '<tr class="empty-row"><td colspan="4">Nhật ký đã được xóa.</td></tr>';
  dom.logCount.textContent = "0";
  dom.alertCount.textContent = "0";
}

/** Ghi lỗi một lần cho mỗi sự cố (không lặp lại mỗi 2 giây) */
function raiseFault(key, level, source, message) {
  if (state.faults.get(key) === message) return;
  state.faults.set(key, message);
  logEvent(level, source, message);
}

/** Đóng sự cố và ghi nhật ký khôi phục */
function clearFault(key, source, recoveryMessage) {
  if (!state.faults.has(key)) return;
  state.faults.delete(key);
  if (recoveryMessage) logEvent("info", source, recoveryMessage);
}

/** Phát hiện chuyển mức ngưỡng → ghi nhật ký + phát âm thanh khi mức tăng */
function handleLevelChange(key, level, source, messages) {
  const prev = state.levels[key];
  if (prev === level) return;
  state.levels[key] = level;

  if (level === "safe") {
    if (prev) logEvent("info", source, messages.safe);
    return;
  }
  logEvent(level, source, messages[level]);
  if (LEVEL_RANK[level] > (prev ? LEVEL_RANK[prev] : 0)) playAlarm(level);
}

function checkThresholdTransitions(ev) {
  const s = state.settings;
  handleLevelChange("tds", ev.tdsLevel, "TDS", {
    safe: `TDS trở về mức an toàn: ${ev.tds} ppm`,
    warning: `TDS ở mức cảnh báo: ${ev.tds} ppm (≥ ${s.tdsWarn} ppm)`,
    danger: `TDS vượt ngưỡng tối đa: ${ev.tds} ppm (> ${s.tdsMax} ppm)`,
  });
  handleLevelChange("temp", ev.tempLevel, "Nhiệt độ", {
    safe: `Nhiệt độ trở về bình thường: ${ev.temp.toFixed(1)} °C`,
    warning: `Nhiệt độ gần ngưỡng tối đa: ${ev.temp.toFixed(1)} °C (ngưỡng ${s.tempMax} °C)`,
    danger: `Nhiệt độ vượt ngưỡng tối đa: ${ev.temp.toFixed(1)} °C (> ${s.tempMax} °C)`,
  });
}

/* ============================================================================
 * 10. CẬP NHẬT DOM
 * ========================================================================== */

function setPill(el, stateName, text) {
  el.dataset.state = stateName;
  el.textContent = text;
}

/** Đặt vị trí con trỏ trên thanh mức theo phần trăm của dải */
function setMarker(marker, value, min, max) {
  marker.style.left = `${clamp(((value - min) / (max - min)) * 100, 0, 100)}%`;
  marker.classList.add("visible");
}

const tdsScaleMax = () => state.settings.tdsMax * 1.5;
const tempScaleMax = () => state.settings.tempMax + 8;

/** Cập nhật nhãn ngưỡng & vùng màu thanh mức khi đổi cấu hình */
function renderThresholdUI() {
  const s = state.settings;
  const tdsMaxScale = tdsScaleMax();
  dom.tdsWarnLabel.textContent = s.tdsWarn;
  dom.tdsMaxLabel.textContent = s.tdsMax;
  dom.tdsBar.style.setProperty("--warn-at", `${(s.tdsWarn / tdsMaxScale) * 100}%`);
  dom.tdsBar.style.setProperty("--danger-at", `${(s.tdsMax / tdsMaxScale) * 100}%`);

  const tMin = CONFIG.TEMP_BAR_MIN;
  const tSpan = tempScaleMax() - tMin;
  const tempWarn = round1(s.tempMax - CONFIG.TEMP_WARN_MARGIN);
  dom.tempScaleMinLabel.textContent = tMin;
  dom.tempWarnLabel.textContent = tempWarn;
  dom.tempMaxLabel.textContent = s.tempMax;
  dom.tempBar.style.setProperty("--warn-at", `${clamp(((tempWarn - tMin) / tSpan) * 100, 0, 100)}%`);
  dom.tempBar.style.setProperty("--danger-at", `${clamp(((s.tempMax - tMin) / tSpan) * 100, 0, 100)}%`);
}

/** Cập nhật 3 thẻ KPI từ kết quả đánh giá */
function renderReading(ev, timeText) {
  // TDS
  dom.tdsCard.dataset.state = ev.tdsLevel;
  dom.tdsValue.textContent = ev.tds;
  setPill(dom.tdsBadge, ev.tdsLevel, TDS_LABELS[ev.tdsLevel]);
  setMarker(dom.tdsMarker, ev.tds, 0, tdsScaleMax());

  // Nhiệt độ
  dom.tempCard.dataset.state = ev.tempLevel;
  dom.tempValue.textContent = ev.temp.toFixed(1);
  setPill(dom.tempBadge, ev.tempLevel, TEMP_LABELS[ev.tempLevel]);
  setMarker(dom.tempMarker, ev.temp, CONFIG.TEMP_BAR_MIN, tempScaleMax());

  // WQI
  dom.wqiCard.dataset.state = ev.rating.state;
  dom.wqiValue.textContent = ev.wqi.value;
  setPill(dom.wqiBadge, ev.rating.state, ev.rating.label);
  dom.wqiGaugeFill.style.strokeDashoffset = String(GAUGE_CIRCUMFERENCE * (1 - ev.wqi.value / 100));
  dom.wqiSubIndex.innerHTML = `Q<sub>TDS</sub> ${ev.wqi.qTds} · Q<sub>T</sub> ${ev.wqi.qTemp}`;

  if (timeText) {
    dom.tdsUpdated.textContent = timeText;
    dom.tempUpdated.textContent = timeText;
  }
}

/** Hiển thị trạng thái lỗi cảm biến trên thẻ tương ứng */
function renderSensorFault(kind) {
  const card = kind === "tds" ? dom.tdsCard : dom.tempCard;
  card.dataset.state = "fault";
  (kind === "tds" ? dom.tdsValue : dom.tempValue).textContent = "ERR";
  setPill(kind === "tds" ? dom.tdsBadge : dom.tempBadge, "fault", "Lỗi cảm biến");
}

/** Min / Max / Avg của phiên đo hiện tại */
function renderStats() {
  const fill = (stat, digits, minEl, maxEl, avgEl) => {
    const has = stat.count > 0;
    minEl.textContent = has ? stat.min.toFixed(digits) : "--";
    maxEl.textContent = has ? stat.max.toFixed(digits) : "--";
    avgEl.textContent = has ? (stat.sum / stat.count).toFixed(digits) : "--";
  };
  fill(state.stats.tds, 0, dom.tdsStatMin, dom.tdsStatMax, dom.tdsStatAvg);
  fill(state.stats.temp, 1, dom.tempStatMin, dom.tempStatMax, dom.tempStatAvg);
  dom.sessionSamples.textContent = state.stats.tds.count;
  dom.sessionStartText.textContent = state.sessionStartedAt ? formatTime(state.sessionStartedAt) : "--:--:--";
}

/** Thêm bản ghi vào lịch sử và chèn dòng mới lên đầu bảng */
function addHistoryRecord(ev, now) {
  const record = {
    seq: ++state.recordSeq,
    time: formatDateTime(now),
    source: state.mode === "live" ? "Live Blynk" : "Mock Data",
    tds: ev.tds,
    tdsLabel: TDS_LABELS[ev.tdsLevel],
    temp: ev.temp,
    tempLabel: TEMP_LABELS[ev.tempLevel],
    wqi: ev.wqi.value,
    wqiLabel: ev.rating.label,
    wqiState: ev.rating.state,
    overall: ev.overall,
    overallLabel: OVERALL_LABELS[ev.overall],
  };
  state.history.push(record);

  const empty = dom.historyBody.querySelector(".empty-row");
  if (empty) empty.remove();

  const tr = document.createElement("tr");
  tr.className = "row-new";
  tr.append(
    createCell(record.seq, "num"),
    createCell(record.time, "num"),
    createCell(record.source),
    createCell(record.tds, "num"),
    createCell(record.temp.toFixed(1), "num"),
    createCell(record.wqi, "num"),
    createCell(createPill(record.wqiLabel, record.wqiState)),
    createCell(createPill(record.overallLabel, record.overall))
  );
  dom.historyBody.prepend(tr);
  while (dom.historyBody.children.length > CONFIG.MAX_TABLE_ROWS) dom.historyBody.lastElementChild.remove();
  dom.historyCount.textContent = state.history.length;
}

function clearHistory() {
  if (state.history.length && !confirm("Xóa toàn bộ lịch sử đo? Dữ liệu chưa xuất CSV sẽ bị mất.")) return;
  state.history = [];
  state.recordSeq = 0;
  dom.historyCount.textContent = "0";
  dom.historyBody.innerHTML = '<tr class="empty-row"><td colspan="8">Đã xóa lịch sử. Đang chờ dữ liệu đo mới...</td></tr>';
  logEvent("info", "Hệ thống", "Đã xóa bảng lịch sử đo");
}

/** Cập nhật header: trạng thái ESP32 theo timestamp dữ liệu mới nhất */
function updateConnectionStatus() {
  const age = state.lastDataAt ? Date.now() - state.lastDataAt : Infinity;
  const status = age <= CONFIG.STALE_AFTER_MS ? "online" : age <= CONFIG.OFFLINE_AFTER_MS ? "stale" : "offline";

  if (status !== state.connection) {
    if (status === "offline" && Number.isFinite(age)) {
      raiseFault(
        "conn",
        "error",
        "Kết nối",
        `Mất kết nối ESP32 quá ${CONFIG.OFFLINE_AFTER_MS / 1000} giây (dữ liệu cuối lúc ${formatTime(new Date(state.lastDataAt))})`
      );
    }
    if (status === "online") clearFault("conn", "Kết nối", "Kết nối ESP32 đã khôi phục, dữ liệu cập nhật trở lại");
    state.connection = status;
  }

  const isMock = state.mode === "mock";
  dom.connStatus.dataset.conn = status;
  dom.connText.textContent =
    status === "online" ? (isMock ? "Online · Mock" : "Online") : status === "stale" ? "Tín hiệu trễ" : "Offline";
  dom.lastSeenText.textContent = Number.isFinite(age)
    ? `Dữ liệu mới nhất: ${Math.floor(age / 1000)}s trước`
    : "Chưa có dữ liệu";
  dom.latencyText.textContent = isMock ? "Mô phỏng" : state.lastLatencyMs !== null ? `${state.lastLatencyMs} ms` : "--";
}

/* ============================================================================
 * 11. XUẤT FILE CSV (kèm trạng thái & WQI)
 * ========================================================================== */

function csvCell(value) {
  const s = String(value ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function exportHistoryCsv() {
  if (!state.history.length) {
    alert("Chưa có dữ liệu lịch sử để xuất file CSV!");
    return;
  }

  const headers = [
    "STT", "Thời gian", "Nguồn dữ liệu", "TDS (ppm)", "Trạng thái TDS",
    "Nhiệt độ (°C)", "Trạng thái nhiệt độ", "WQI (0-100)", "Đánh giá WQI", "Trạng thái tổng",
  ];
  const rows = state.history.map((r) => [
    r.seq, r.time, r.source, r.tds, r.tdsLabel, r.temp.toFixed(1), r.tempLabel, r.wqi, r.wqiLabel, r.overallLabel,
  ]);

  // BOM UTF-8 giúp Excel hiển thị đúng tiếng Việt
  const csv = "\uFEFF" + [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8;" }));
  const now = new Date();
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(
    now.getMinutes()
  )}${pad2(now.getSeconds())}`;

  const link = document.createElement("a");
  link.href = url;
  link.download = `water-quality-history-${stamp}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ============================================================================
 * 12. PANEL CẤU HÌNH NGƯỠNG (localStorage)
 * ========================================================================== */

/** Trả về chuỗi lỗi nếu cấu hình không hợp lệ, null nếu hợp lệ */
function validateSettings(s) {
  if (![s.tdsWarn, s.tdsMax, s.tempMax].every(Number.isFinite)) return "Vui lòng nhập đầy đủ các giá trị số.";
  if (s.tdsWarn < 1) return "Ngưỡng cảnh báo TDS phải ≥ 1 ppm.";
  if (s.tdsMax <= s.tdsWarn) return "Ngưỡng TDS tối đa phải lớn hơn ngưỡng cảnh báo.";
  if (s.tdsMax > CONFIG.SENSOR_RANGE.TDS_MAX) return `Ngưỡng TDS tối đa không vượt quá ${CONFIG.SENSOR_RANGE.TDS_MAX} ppm.`;
  if (s.tempMax < 1 || s.tempMax > 80) return "Nhiệt độ tối đa phải trong khoảng 1 – 80 °C.";
  return null;
}

function loadSettings() {
  const saved = Storage.read(CONFIG.STORAGE_KEYS.SETTINGS, null);
  if (!saved || typeof saved !== "object") return { ...DEFAULT_SETTINGS };
  const merged = {
    tdsWarn: Number(saved.tdsWarn),
    tdsMax: Number(saved.tdsMax),
    tempMax: Number(saved.tempMax),
    soundEnabled: Boolean(saved.soundEnabled),
  };
  return validateSettings(merged) ? { ...DEFAULT_SETTINGS } : merged;
}

function fillSettingsForm() {
  const s = state.settings;
  dom.inputTdsWarn.value = s.tdsWarn;
  dom.inputTdsMax.value = s.tdsMax;
  dom.inputTempMax.value = s.tempMax;
  dom.soundToggle.checked = s.soundEnabled;
  [dom.inputTdsWarn, dom.inputTdsMax, dom.inputTempMax].forEach((el) => el.removeAttribute("aria-invalid"));
}

let settingsMsgTimer = null;
function showSettingsMsg(text, type) {
  dom.settingsMsg.textContent = text;
  dom.settingsMsg.className = `form-msg ${type}`;
  clearTimeout(settingsMsgTimer);
  if (type === "success") settingsMsgTimer = setTimeout(() => (dom.settingsMsg.textContent = ""), 3000);
}

/** Áp dụng ngưỡng mới: lưu, cập nhật biểu đồ & đánh giá lại mẫu gần nhất */
function applySettings(next, message) {
  state.settings = next;
  Storage.write(CONFIG.STORAGE_KEYS.SETTINGS, next);
  fillSettingsForm();
  renderThresholdUI();
  updateChartScales();

  if (state.lastReading) {
    const ev = evaluateReading(state.lastReading.tds, state.lastReading.temp);
    renderReading(ev);
    checkThresholdTransitions(ev);
  }

  logEvent(
    "info",
    "Cấu hình",
    `Ngưỡng mới: TDS cảnh báo ${next.tdsWarn} ppm, TDS tối đa ${next.tdsMax} ppm, nhiệt độ tối đa ${next.tempMax} °C`
  );
  showSettingsMsg(message, "success");
}

function handleSettingsSubmit(event) {
  event.preventDefault();
  const candidate = {
    ...state.settings,
    tdsWarn: Math.round(Number(dom.inputTdsWarn.value)),
    tdsMax: Math.round(Number(dom.inputTdsMax.value)),
    tempMax: round1(Number(dom.inputTempMax.value)),
  };
  // Input rỗng → Number("") = 0, coi là thiếu dữ liệu
  if (!dom.inputTdsWarn.value || !dom.inputTdsMax.value || !dom.inputTempMax.value) candidate.tdsWarn = NaN;

  const error = validateSettings(candidate);
  [dom.inputTdsWarn, dom.inputTdsMax, dom.inputTempMax].forEach((el) =>
    el.setAttribute("aria-invalid", String(Boolean(error)))
  );
  if (error) {
    showSettingsMsg(error, "error");
    return;
  }
  applySettings(candidate, "✓ Đã lưu ngưỡng cảnh báo mới");
}

function handleResetSettings() {
  applySettings({ ...DEFAULT_SETTINGS, soundEnabled: state.settings.soundEnabled }, "✓ Đã khôi phục ngưỡng mặc định");
}

function handleSoundToggle() {
  state.settings = { ...state.settings, soundEnabled: dom.soundToggle.checked };
  Storage.write(CONFIG.STORAGE_KEYS.SETTINGS, state.settings);
  if (state.settings.soundEnabled) playAlarm("warning", { force: true }); // Mở khóa AudioContext bằng thao tác người dùng
  logEvent("info", "Cấu hình", state.settings.soundEnabled ? "Đã bật âm thanh cảnh báo" : "Đã tắt âm thanh cảnh báo");
}

/* ============================================================================
 * 13. VÒNG LẶP LẤY MẪU, WATCHDOG & KHỞI ĐỘNG
 * ========================================================================== */

/** Xử lý một mẫu hợp lệ: thống kê, biểu đồ, thẻ KPI, lịch sử, cảnh báo */
function processReading(tds, temp, now) {
  const ev = evaluateReading(tds, temp);
  state.lastReading = { tds, temp };

  addStat(state.stats.tds, tds);
  addStat(state.stats.temp, temp);

  state.chartBuffer.push({ label: formatTime(now), tds, temp });
  if (state.chartBuffer.length > CONFIG.MAX_CHART_POINTS) state.chartBuffer.shift();

  renderChart();
  renderReading(ev, formatTime(now));
  renderStats();
  addHistoryRecord(ev, now);
  checkThresholdTransitions(ev);
}

/** Lấy một mẫu từ nguồn hiện tại (Blynk hoặc Mock) */
async function pollData() {
  if (state.isFetching) return;
  state.isFetching = true;
  const modeAtStart = state.mode;

  try {
    const { raw, latencyMs } = modeAtStart === "live" ? await fetchBlynkData() : generateMockData();
    if (modeAtStart !== state.mode) return; // Bỏ kết quả nếu người dùng đã đổi chế độ giữa chừng

    clearFault("api", "Kết nối", "Đã kết nối lại Blynk Cloud thành công");
    const now = new Date();
    state.lastDataAt = now.getTime(); // ESP32 vẫn gửi dữ liệu (kể cả khi cảm biến lỗi)
    state.lastLatencyMs = latencyMs;

    const v = validateReading(raw);
    if (v.tdsError) {
      raiseFault("sensor:tds", "error", "Cảm biến TDS", v.tdsError);
      renderSensorFault("tds");
    } else {
      clearFault("sensor:tds", "Cảm biến TDS", "Cảm biến TDS hoạt động bình thường trở lại");
    }
    if (v.tempError) {
      raiseFault("sensor:temp", "error", "Cảm biến nhiệt", v.tempError);
      renderSensorFault("temp");
    } else {
      clearFault("sensor:temp", "Cảm biến nhiệt", "Cảm biến nhiệt độ hoạt động bình thường trở lại");
    }

    if (v.ok) processReading(v.tds, v.temp, now);
  } catch (err) {
    if (modeAtStart === state.mode) {
      const message = err.name === "AbortError" ? `Blynk không phản hồi sau ${CONFIG.FETCH_TIMEOUT_MS / 1000}s` : err.message;
      raiseFault("api", "error", "Kết nối", message);
    }
    console.warn("[Water Dashboard]", err);
  } finally {
    state.isFetching = false;
    updateConnectionStatus();
  }
}

/** Chuyển chế độ Live Blynk / Mock Data */
function setMode(mode, { silent = false } = {}) {
  if (mode !== "live" && mode !== "mock") mode = "mock";
  const changed = state.mode !== mode;
  state.mode = mode;
  Storage.write(CONFIG.STORAGE_KEYS.MODE, mode);

  dom.modeButtons.forEach((btn) => {
    const active = btn.dataset.mode === mode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  if (!changed) return;

  // Reset trạng thái kết nối: chế độ mới phải tự chứng minh có dữ liệu
  state.lastDataAt = 0;
  state.lastLatencyMs = null;
  state.faults.clear();

  if (!silent) {
    logEvent(
      "info",
      "Hệ thống",
      mode === "live"
        ? `Chuyển sang Live Blynk (${BLYNK_SERVER}, ${PIN_TDS}: TDS, ${PIN_TEMP}: Nhiệt độ)`
        : "Chuyển sang Mock Data (dữ liệu giả lập)"
    );
  }
  updateConnectionStatus();
  pollData();
}

/** Tick mỗi giây: đồng hồ hệ thống + watchdog kết nối */
function tick() {
  dom.clockText.textContent = formatTime(new Date());
  updateConnectionStatus();
}

function bindEvents() {
  dom.modeButtons.forEach((btn) => btn.addEventListener("click", () => setMode(btn.dataset.mode)));
  dom.pauseChartBtn.addEventListener("click", toggleChartPause);
  dom.clearChartBtn.addEventListener("click", clearChartSession);
  dom.settingsForm.addEventListener("submit", handleSettingsSubmit);
  dom.resetSettingsBtn.addEventListener("click", handleResetSettings);
  dom.soundToggle.addEventListener("change", handleSoundToggle);
  dom.testSoundBtn.addEventListener("click", () => playAlarm("danger", { force: true }));
  dom.clearLogBtn.addEventListener("click", clearLog);
  dom.clearHistoryBtn.addEventListener("click", clearHistory);
  dom.exportCsvBtn.addEventListener("click", exportHistoryCsv);
}

function initApp() {
  state.settings = loadSettings();
  resetSession();

  dom.pollIntervalText.textContent = `${(CONFIG.POLL_INTERVAL_MS / 1000).toFixed(1)} s`;
  dom.chartWindowText.textContent = CONFIG.MAX_CHART_POINTS;
  fillSettingsForm();
  renderThresholdUI();
  renderStats();
  initChart();
  bindEvents();

  // Chế độ khởi động: lấy từ localStorage; nếu chưa có thì Live khi đã điền Token, ngược lại Mock
  const savedMode = Storage.read(CONFIG.STORAGE_KEYS.MODE, null);
  const initialMode = savedMode || (isTokenConfigured() ? "live" : "mock");
  logEvent(
    "info",
    "Hệ thống",
    `Khởi động Dashboard · chế độ ${initialMode === "live" ? "Live Blynk" : "Mock Data"} · chu kỳ ${CONFIG.POLL_INTERVAL_MS / 1000}s`
  );
  if (!isTokenConfigured()) {
    logEvent("warning", "Cấu hình", "Chưa điền BLYNK_AUTH_TOKEN trong app.js – chế độ Live Blynk sẽ không có dữ liệu");
  }

  setMode(initialMode, { silent: true });
  tick();
  setInterval(pollData, CONFIG.POLL_INTERVAL_MS);
  setInterval(tick, 1000);
}

document.addEventListener("DOMContentLoaded", initApp);
