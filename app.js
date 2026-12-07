/**
 * ============================================================================
 * WATER QUALITY MONITORING SYSTEM — ESP32 + BLYNK CLOUD DASHBOARD
 * ============================================================================
 * File xử lý logic chính:
 *  1. Kết nối lấy dữ liệu từ Blynk Cloud HTTP REST API (V0: TDS, V1: Nhiệt độ)
 *  2. Chế độ Giả lập (Mock Data) sinh số liệu mượt mà mỗi 2 giây để test UI
 *  3. Cập nhật 2 Card chỉ số Real-time & logic cảnh báo ngưỡng TDS
 *  4. Vẽ và cập nhật 2 biểu đồ đường (Chart.js) tối đa 20 mốc thời gian
 *  5. Lưu bảng lịch sử đo & xuất toàn bộ dữ liệu ra file CSV (hỗ trợ tiếng Việt)
 * ============================================================================
 */

// ============================================================================
// 1. CẤU HÌNH BLYNK CLOUD (NGƯỜI DÙNG ĐIỀN THÔNG TIN TẠI ĐÂY)
// ============================================================================

/**
 * >>> ĐIỀN MÃ BLYNK AUTH TOKEN CỦA BẠN VÀO DÒNG DƯỚI ĐÂY <<<
 * Cách lấy Token: Mở Blynk Console (blynk.cloud) -> Chọn thiết bị ESP32 ->
 * Tab "Device Info" -> Sao chép mục "BLYNK_AUTH_TOKEN" và dán vào trong dấu ngoặc kép.
 */
const BLYNK_AUTH_TOKEN = "mPSfigBRoyEOkorDaPZQgJFPId0A5x1q";

/**
 * Địa chỉ máy chủ Blynk Cloud (mặc định là "blynk.cloud").
 * Nếu khu vực của bạn dùng server riêng (ví dụ Đông Nam Á: "sgp1.blynk.cloud"),
 * bạn có thể đổi tên miền ở dòng dưới.
 */
const BLYNK_SERVER = "blynk.cloud";

/** Chân ảo (Virtual Pin) tương ứng đã cấu hình trên mạch ESP32 & Blynk */
const PIN_TDS = "V0"; // Chân ảo V0: Chỉ số TDS (ppm)
const PIN_TEMP = "V1"; // Chân ảo V1: Nhiệt độ nước (°C)

/** Chu kỳ tự động cập nhật dữ liệu (2000ms = 2 giây) */
const UPDATE_INTERVAL_MS = 2000;

/** Số mốc thời gian tối đa hiển thị trên mỗi biểu đồ */
const MAX_CHART_POINTS = 20;

/** Số dòng tối đa hiển thị trên bảng giao diện để giữ web luôn mượt (file CSV vẫn xuất đủ 100%) */
const MAX_TABLE_DISPLAY_ROWS = 200;

// ============================================================================
// 2. TRẠNG THÁI ỨNG DỤNG & THAM CHIẾU DOM
// ============================================================================

const dom = {
  connectionBadge: document.getElementById("connectionBadge"),
  connectionText: document.getElementById("connectionText"),
  mockModeToggle: document.getElementById("mockModeToggle"),

  tdsCard: document.getElementById("tdsCard"),
  tdsValue: document.getElementById("tdsValue"),
  tdsStatusBadge: document.getElementById("tdsStatusBadge"),
  tdsUpdatedAt: document.getElementById("tdsUpdatedAt"),

  tempValue: document.getElementById("tempValue"),
  tempStatusBadge: document.getElementById("tempStatusBadge"),
  tempUpdatedAt: document.getElementById("tempUpdatedAt"),

  historyTableBody: document.getElementById("historyTableBody"),
  historyCount: document.getElementById("historyCount"),
  exportCsvBtn: document.getElementById("exportCsvBtn"),
  clearHistoryBtn: document.getElementById("clearHistoryBtn"),

  tdsChartCanvas: document.getElementById("tdsChart"),
  tempChartCanvas: document.getElementById("tempChart"),
};

/** Lưu toàn bộ lịch sử đo để hiển thị và xuất CSV */
let historyRecords = [];

/** Trạng thái chế độ giả lập (tự động bật nếu chưa điền Token Blynk) */
let isMockMode = BLYNK_AUTH_TOKEN === "YOUR_BLYNK_AUTH_TOKEN_HERE" || !BLYNK_AUTH_TOKEN.trim();

/** Cờ tránh gọi trùng lặp API nếu mạng phản hồi chậm hơn 2 giây */
let isFetching = false;

/** Biến lưu trạng thái sinh số liệu giả lập mượt mà (Random Walk) */
const mockState = {
  tds: 245,
  tdsTrend: 1, // Hướng biến thiên (+1 tăng, -1 giảm) để đi qua đủ 3 ngưỡng cảnh báo
  temp: 26.8,
};

/** Đối tượng biểu đồ Chart.js */
let tdsChart = null;
let tempChart = null;

// ============================================================================
// 3. KHỞI TẠO BIỂU ĐỒ CHART.JS
// ============================================================================

/**
 * Tạo màu nền gradient dọc mềm mại cho biểu đồ đường
 */
function createAreaGradient(ctx, colorTop, colorBottom) {
  const gradient = ctx.createLinearGradient(0, 0, 0, 260);
  gradient.addColorStop(0, colorTop);
  gradient.addColorStop(1, colorBottom);
  return gradient;
}

/**
 * Tạo cấu hình chung cho 2 biểu đồ Dark Mode
 */
function buildChartConfig({ label, unit, borderColor, gradientTop, gradientBottom, suggestedMin, suggestedMax }) {
  return {
    type: "line",
    data: {
      labels: [],
      datasets: [
        {
          label: `${label} (${unit})`,
          data: [],
          borderColor,
          backgroundColor: (context) => {
            const { chart } = context;
            const { ctx } = chart;
            return createAreaGradient(ctx, gradientTop, gradientBottom);
          },
          borderWidth: 2.5,
          fill: true,
          tension: 0.35,
          pointRadius: 3.5,
          pointHoverRadius: 6,
          pointBackgroundColor: borderColor,
          pointBorderColor: "#090d16",
          pointBorderWidth: 1.5,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: {
        duration: 350,
      },
      interaction: {
        mode: "index",
        intersect: false,
      },
      plugins: {
        legend: {
          display: false,
        },
        tooltip: {
          backgroundColor: "rgba(15, 23, 42, 0.95)",
          titleColor: "#f8fafc",
          bodyColor: "#cbd5e1",
          borderColor: "rgba(148, 163, 184, 0.25)",
          borderWidth: 1,
          padding: 10,
          displayColors: true,
          callbacks: {
            label: (ctx) => ` ${label}: ${ctx.parsed.y} ${unit}`,
          },
        },
      },
      scales: {
        x: {
          grid: {
            color: "rgba(148, 163, 184, 0.08)",
          },
          ticks: {
            color: "#94a3b8",
            font: {
              family: "'JetBrains Mono', monospace",
              size: 11,
            },
            maxRotation: 0,
            autoSkip: true,
            maxTicksLimit: 7,
          },
        },
        y: {
          suggestedMin,
          suggestedMax,
          grid: {
            color: "rgba(148, 163, 184, 0.1)",
          },
          ticks: {
            color: "#94a3b8",
            font: {
              family: "'JetBrains Mono', monospace",
              size: 11,
            },
            callback: (val) => `${val} ${unit}`,
          },
        },
      },
    },
  };
}

/**
 * Khởi tạo 2 biểu đồ TDS và Nhiệt độ
 */
function initCharts() {
  tdsChart = new Chart(
    dom.tdsChartCanvas.getContext("2d"),
    buildChartConfig({
      label: "TDS",
      unit: "ppm",
      borderColor: "#38bdf8",
      gradientTop: "rgba(56, 189, 248, 0.30)",
      gradientBottom: "rgba(56, 189, 248, 0.0)",
      suggestedMin: 0,
      suggestedMax: 750,
    })
  );

  tempChart = new Chart(
    dom.tempChartCanvas.getContext("2d"),
    buildChartConfig({
      label: "Nhiệt độ",
      unit: "°C",
      borderColor: "#fb923c",
      gradientTop: "rgba(251, 146, 60, 0.28)",
      gradientBottom: "rgba(251, 146, 60, 0.0)",
      suggestedMin: 18,
      suggestedMax: 36,
    })
  );
}

/**
 * Đẩy 1 điểm dữ liệu mới vào biểu đồ, tự động giữ tối đa 20 mốc thời gian gần nhất
 */
function pushChartPoint(chart, timeLabel, value) {
  chart.data.labels.push(timeLabel);
  chart.data.datasets[0].data.push(value);

  if (chart.data.labels.length > MAX_CHART_POINTS) {
    chart.data.labels.shift();
    chart.data.datasets[0].data.shift();
  }

  chart.update();
}

// ============================================================================
// 4. LẤY DỮ LIỆU TỪ BLYNK CLOUD API & CHẾ ĐỘ GIẢ LẬP (MOCK DATA)
// ============================================================================

/**
 * Gọi Blynk Cloud HTTP REST API để lấy đồng thời chân ảo V0 (TDS) và V1 (Nhiệt độ).
 * Tài liệu Blynk HTTP API:
 *   GET https://blynk.cloud/external/api/get?token={BLYNK_AUTH_TOKEN}&V0&V1
 * Kết quả trả về dạng JSON: { "V0": 250, "V1": 27.5 }
 */
async function fetchBlynkData() {
  if (!BLYNK_AUTH_TOKEN || BLYNK_AUTH_TOKEN === "YOUR_BLYNK_AUTH_TOKEN_HERE") {
    throw new Error("Chưa cấu hình BLYNK_AUTH_TOKEN trong file app.js");
  }

  const apiUrl = `https://${BLYNK_SERVER}/external/api/get?token=${encodeURIComponent(
    BLYNK_AUTH_TOKEN
  )}&${PIN_TDS}&${PIN_TEMP}`;

  const response = await fetch(apiUrl, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Lỗi Blynk API (HTTP ${response.status})`);
  }

  const data = await response.json();

  const tds = Number(data[PIN_TDS]);
  const temp = Number(data[PIN_TEMP]);

  if (Number.isNaN(tds) || Number.isNaN(temp)) {
    throw new Error("Dữ liệu trả về từ Blynk không hợp lệ");
  }

  return {
    tds: Math.round(tds * 10) / 10,
    temp: Math.round(temp * 10) / 10,
  };
}

/**
 * Sinh dữ liệu giả lập mượt mà (Random Walk có kiểm soát)
 * để dễ dàng kiểm thử cả 3 trạng thái: An toàn (<300), Cảnh báo (300-600), Nguy hiểm (>600)
 */
function generateMockData() {
  // Đổi chiều xu hướng khi chạm ngưỡng cao/thấp hoặc ngẫu nhiên nhẹ
  if (mockState.tds > 680) {
    mockState.tdsTrend = -1;
  } else if (mockState.tds < 170) {
    mockState.tdsTrend = 1;
  } else if (Math.random() < 0.12) {
    mockState.tdsTrend *= -1;
  }

  const tdsDelta = mockState.tdsTrend * (12 + Math.random() * 34) + (Math.random() - 0.5) * 16;
  mockState.tds = Math.max(80, Math.min(760, mockState.tds + tdsDelta));

  const tempDelta = (Math.random() - 0.48) * 0.7;
  mockState.temp = Math.max(21.0, Math.min(34.5, mockState.temp + tempDelta));

  return {
    tds: Math.round(mockState.tds),
    temp: Math.round(mockState.temp * 10) / 10,
  };
}

// ============================================================================
// 5. LOGIC CẢNH BÁO & CẬP NHẬT GIAO DIỆN
// ============================================================================

/**
 * Đánh giá trạng thái chất lượng nước dựa theo chỉ số TDS:
 *  - TDS < 300       -> An toàn (xanh lá)
 *  - 300 <= TDS <= 600 -> Cảnh báo (vàng)
 *  - TDS > 600       -> Nguy hiểm (đỏ, nhấp nháy nhẹ)
 */
function evaluateTdsStatus(tds) {
  if (tds < 300) {
    return {
      label: "An toàn",
      cardClass: "state-safe",
      pillClass: "pill-safe",
    };
  }
  if (tds <= 600) {
    return {
      label: "Cảnh báo",
      cardClass: "state-warning",
      pillClass: "pill-warning",
    };
  }
  return {
    label: "Nguy hiểm",
    cardClass: "state-danger",
    pillClass: "pill-danger",
  };
}

/**
 * Đánh giá trạng thái tham khảo cho nhiệt độ nước
 */
function evaluateTempStatus(temp) {
  if (temp < 20) return { label: "Nước lạnh", pillClass: "pill-info" };
  if (temp <= 32) return { label: "Ổn định", pillClass: "pill-safe" };
  return { label: "Nhiệt độ cao", pillClass: "pill-warning" };
}

/**
 * Cập nhật đèn báo trạng thái kết nối ở Header
 */
function setConnectionStatus(mode) {
  dom.connectionBadge.classList.remove("status-online", "status-offline", "status-mock");

  if (mode === "online") {
    dom.connectionBadge.classList.add("status-online");
    dom.connectionText.textContent = "Online";
  } else if (mode === "mock") {
    dom.connectionBadge.classList.add("status-mock");
    dom.connectionText.textContent = "Online (Giả lập)";
  } else {
    dom.connectionBadge.classList.add("status-offline");
    dom.connectionText.textContent = "Offline";
  }
}

/**
 * Định dạng thời gian hiện tại (HH:MM:SS và YYYY-MM-DD HH:MM:SS)
 */
function formatTimestamps(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const timeStr = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  const dateStr = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return {
    shortTime: timeStr,
    fullDateTime: `${dateStr} ${timeStr}`,
  };
}

/**
 * Cập nhật toàn bộ giao diện khi có mẫu dữ liệu mới (Card, Biểu đồ, Bảng lịch sử)
 */
function handleNewReading(tds, temp) {
  const { shortTime, fullDateTime } = formatTimestamps(new Date());
  const tdsStatus = evaluateTdsStatus(tds);
  const tempStatus = evaluateTempStatus(temp);

  // 1. Cập nhật Card TDS & hiệu ứng viền cảnh báo
  dom.tdsValue.textContent = tds.toFixed(0);
  dom.tdsUpdatedAt.textContent = `Cập nhật: ${shortTime}`;

  dom.tdsCard.classList.remove("state-safe", "state-warning", "state-danger");
  dom.tdsCard.classList.add(tdsStatus.cardClass);

  dom.tdsStatusBadge.textContent = tdsStatus.label;
  dom.tdsStatusBadge.className = `alert-pill ${tdsStatus.pillClass}`;

  // 2. Cập nhật Card Nhiệt độ
  dom.tempValue.textContent = temp.toFixed(1);
  dom.tempUpdatedAt.textContent = `Cập nhật: ${shortTime}`;
  dom.tempStatusBadge.textContent = tempStatus.label;
  dom.tempStatusBadge.className = `alert-pill ${tempStatus.pillClass}`;

  // 3. Cập nhật 2 biểu đồ Live Chart
  pushChartPoint(tdsChart, shortTime, tds);
  pushChartPoint(tempChart, shortTime, temp);

  // 4. Lưu vào lịch sử & cập nhật bảng
  const record = {
    id: historyRecords.length + 1,
    timestamp: fullDateTime,
    tds: Number(tds.toFixed(1)),
    temp: Number(temp.toFixed(1)),
    status: tdsStatus.label,
    pillClass: tdsStatus.pillClass,
  };
  historyRecords.push(record);
  prependHistoryRow(record);
  dom.historyCount.textContent = String(historyRecords.length);
}

/**
 * Chèn dòng lịch sử mới nhất lên đầu bảng
 */
function prependHistoryRow(record) {
  const emptyRow = dom.historyTableBody.querySelector(".empty-row");
  if (emptyRow) {
    emptyRow.remove();
  }

  const tr = document.createElement("tr");
  tr.innerHTML = `
    <td class="mono">${record.id}</td>
    <td class="mono">${record.timestamp}</td>
    <td class="mono">${record.tds}</td>
    <td class="mono">${record.temp.toFixed(1)}</td>
    <td><span class="alert-pill ${record.pillClass}">${record.status}</span></td>
  `;

  dom.historyTableBody.prepend(tr);

  // Giới hạn số dòng DOM để giữ hiệu năng mượt khi chạy lâu
  while (dom.historyTableBody.children.length > MAX_TABLE_DISPLAY_ROWS) {
    dom.historyTableBody.lastElementChild.remove();
  }
}

// ============================================================================
// 6. VÒNG LẶP CẬP NHẬT DỮ LIỆU MỖI 2 GIÂY
// ============================================================================

async function pollData() {
  if (isFetching) return;
  isFetching = true;

  try {
    if (isMockMode) {
      const mockReading = generateMockData();
      setConnectionStatus("mock");
      handleNewReading(mockReading.tds, mockReading.temp);
    } else {
      const blynkReading = await fetchBlynkData();
      setConnectionStatus("online");
      handleNewReading(blynkReading.tds, blynkReading.temp);
    }
  } catch (error) {
    console.warn("[Water Dashboard]", error.message);
    setConnectionStatus("offline");
  } finally {
    isFetching = false;
  }
}

// ============================================================================
// 7. XUẤT FILE CSV & XÓA LỊCH SỬ
// ============================================================================

/**
 * Xuất toàn bộ lịch sử đo ra file CSV (có UTF-8 BOM để mở bằng Excel không bị lỗi font tiếng Việt)
 */
function exportHistoryToCsv() {
  if (historyRecords.length === 0) {
    alert("Chưa có dữ liệu lịch sử để xuất file CSV!");
    return;
  }

  const headers = ["STT", "Thời gian", "TDS (ppm)", "Nhiệt độ (°C)", "Trạng thái"];
  const csvRows = [headers.join(",")];

  for (const row of historyRecords) {
    const escapedStatus = `"${String(row.status).replace(/"/g, '""')}"`;
    csvRows.push([row.id, `"${row.timestamp}"`, row.tds, row.temp.toFixed(1), escapedStatus].join(","));
  }

  // Thêm ký tự BOM (\uFEFF) giúp Excel nhận diện chuẩn UTF-8 tiếng Việt
  const csvContent = "\uFEFF" + csvRows.join("\r\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);

  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const fileName = `water-quality-history-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(
    now.getDate()
  )}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.csv`;

  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Xóa toàn bộ lịch sử đo hiện tại trên bảng
 */
function clearHistory() {
  historyRecords = [];
  dom.historyCount.textContent = "0";
  dom.historyTableBody.innerHTML = `
    <tr class="empty-row">
      <td colspan="5">Đã xóa lịch sử. Đang chờ dữ liệu đo mới...</td>
    </tr>
  `;
}

// ============================================================================
// 8. KHỞI CHẠY ỨNG DỤNG & GẮN SỰ KIỆN
// ============================================================================

function initApp() {
  // Khởi tạo biểu đồ
  initCharts();

  // Đồng bộ trạng thái nút gạt Chế độ Giả lập
  dom.mockModeToggle.checked = isMockMode;

  // Lắng nghe sự kiện bật/tắt Chế độ Giả lập (Mock Data)
  dom.mockModeToggle.addEventListener("change", (event) => {
    isMockMode = event.target.checked;
    pollData(); // Cập nhật ngay lập tức khi chuyển chế độ
  });

  // Lắng nghe nút Xuất file CSV và Xóa lịch sử
  dom.exportCsvBtn.addEventListener("click", exportHistoryToCsv);
  dom.clearHistoryBtn.addEventListener("click", clearHistory);

  // Gọi lấy dữ liệu lần đầu tiên ngay khi tải trang, sau đó lặp lại mỗi 2 giây
  pollData();
  setInterval(pollData, UPDATE_INTERVAL_MS);
}

// Chạy ứng dụng sau khi DOM đã sẵn sàng
document.addEventListener("DOMContentLoaded", initApp);
