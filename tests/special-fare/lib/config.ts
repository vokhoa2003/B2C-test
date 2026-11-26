import fs from "fs";
import path from "path";
import type { Pax } from "./rules";

/** Điều kiện mặc định của special fare — đọc tests/special-fare/special-fare.json (thiếu key thì lấy mặc định dưới đây). */
export type SpecialFareConfig = {
  clientId: string;
  paxVariants: Pax[];
  maxCases: number;
  searchTimeoutMs: number;
  skyjoy: {
    /** Tối đa số lượt search chỉ dành cho SkyJoy (chặng/ngày không có SERIES/CHARTER) trong 1 lần chạy. */
    maxSearches: number;
    /** Tối đa số chặng SkyJoy (riêng) mỗi ngày bay. */
    maxRoutesPerDay: number;
    /** Ngày bay đầu tiên = hôm nay + N (khi không truyền --date/--from/--to). */
    daysAhead: number;
    /** Số ngày bay liên tiếp kể từ ngày đầu (khi không truyền ngày). */
    maxDays: number;
    /** Chặng ưu tiên chọn trước (dạng HAN-SGN); sau đó tới các chặng còn lại theo thứ tự chữ cái. */
    preferRoutes: string[];
  };
  /** Giá DB của SERIES đã cộng markup; markupPerPax = phần markup / khách → giá gốc = total_price − markupPerPax. */
  series: { markupPerPax: number; markupStep: number };
  meta: { enabled: boolean };
  fe: { enabled: boolean; maxCases: number; perSource: number };
};

const DEFAULTS: SpecialFareConfig = {
  clientId: "TE",
  paxVariants: [{ adt: 1, chd: 0, inf: 0 }],
  maxCases: 60,
  searchTimeoutMs: 180_000,
  skyjoy: { maxSearches: 6, maxRoutesPerDay: 2, daysAhead: 1, maxDays: 3, preferRoutes: ["HAN-SGN", "SGN-HAN"] },
  series: { markupPerPax: 0, markupStep: 10_000 },
  meta: { enabled: true },
  fe: { enabled: true, maxCases: 6, perSource: 2 },
};

export const CONFIG_FILE = path.join(__dirname, "..", "special-fare.json");

export function loadSpecialFareConfig(): SpecialFareConfig {
  let raw: Partial<SpecialFareConfig> = {};
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
  } catch (e) {
    if (fs.existsSync(CONFIG_FILE)) console.warn(`[special-fare] Không đọc được ${CONFIG_FILE} — dùng mặc định: ${(e as Error).message}`);
  }
  return {
    ...DEFAULTS,
    ...raw,
    skyjoy: { ...DEFAULTS.skyjoy, ...(raw.skyjoy ?? {}) },
    series: { ...DEFAULTS.series, ...(raw.series ?? {}) },
    meta: { ...DEFAULTS.meta, ...(raw.meta ?? {}) },
    fe: { ...DEFAULTS.fe, ...(raw.fe ?? {}) },
  };
}
