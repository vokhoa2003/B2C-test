/**
 * Special Flight Inventory (ISSK / ISSV / ISCH) — tests/special-fare/special-fare.spec.ts.
 * Mỗi lượt search: API ↔ DB (theo số hiệu chuyến), Meta ↔ API, FE hiển thị → 1 report.html 3 tab.
 * Điều kiện mặc định (giới hạn SkyJoy, bật/tắt meta & FE, số khách…): tests/special-fare/special-fare.json.
 *
 *   yarn special-fare                                  (mọi loại vé: SKYJOY, SERIES, CHARTER)
 *   yarn special-fare --source SERIES,CHARTER          (chỉ loại vé này)
 *   yarn special-fare --route HAN-SGN --date 2026-11-28   (ngày nhận cả today / tomorrow / +N)
 *   yarn special-fare --from 2026-11-20 --to 2026-11-28   (khoảng ngày bay; = --date 2026-11-20..2026-11-28)
 *   yarn special-fare --trip roundtrip [--return-days 3]   (oneway mặc định | roundtrip | both — khứ hồi không được có offer)
 *   yarn special-fare --adt 2 --chd 1 --inf 0          (ghi đè số khách)
 *   yarn special-fare --airline VJ --flight-type DOMESTIC
 *   yarn special-fare --no-meta / --no-fe              (bỏ tab Meta / FE)
 *   yarn special-fare:api                              (= --no-fe: API ↔ DB + Meta, nhanh)
 *   yarn special-fare:vj / yarn special-fare:vj:api    (VJ nội địa)
 *   yarn special-fare --dry-run                        (chỉ in lượt sẽ chạy)
 *
 * Playwright không nhận cờ lạ → đổi thành biến môi trường SPECIAL_FARE_* rồi gọi playwright (chromium, 1 worker).
 */
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_OR_RANGE = /^\d{4}-\d{2}-\d{2}(\.\.\d{4}-\d{2}-\d{2})?$/;

/** today / tomorrow / +N → YYYY-MM-DD (giờ máy); giá trị khác giữ nguyên. Áp cho từng đầu của A..B. */
function relativeDate(value) {
  return value
    .split("..")
    .map((part) => {
      const v = part.toLowerCase();
      const offset = v === "today" ? 0 : v === "tomorrow" ? 1 : /^\+\d+$/.test(v) ? Number(v.slice(1)) : null;
      if (offset === null) return part;
      const d = new Date();
      d.setDate(d.getDate() + offset);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    })
    .join("..");
}

const FLAGS = {
  source: { env: "SPECIAL_FARE_SOURCES", check: (v) => v.split(",").every((s) => ["SKYJOY", "SERIES", "CHARTER"].includes(s.trim().toUpperCase())) },
  route: { env: "SPECIAL_FARE_ROUTE", check: (v) => /^[A-Z]{3}-[A-Z]{3}$/i.test(v) },
  date: { env: "SPECIAL_FARE_DATE", map: relativeDate, check: (v) => DATE_OR_RANGE.test(v) },
  from: { env: "SPECIAL_FARE_DATE_FROM", map: relativeDate, check: (v) => DATE.test(v) },
  to: { env: "SPECIAL_FARE_DATE_TO", map: relativeDate, check: (v) => DATE.test(v) },
  airline: { env: "SPECIAL_FARE_AIRLINES", check: (v) => /^[A-Z0-9]{2}(,[A-Z0-9]{2})*$/i.test(v) },
  "flight-type": { env: "SPECIAL_FARE_FLIGHT_TYPE", check: (v) => /^(DOMESTIC|INTERNATIONAL)$/i.test(v) },
  trip: { env: "SPECIAL_FARE_TRIP", check: (v) => /^(oneway|roundtrip|both)$/i.test(v) },
  "return-days": { env: "SPECIAL_FARE_RETURN_DAYS", check: (v) => /^\d{1,2}$/.test(v) },
  adt: { env: "SPECIAL_FARE_ADT", check: (v) => /^[0-9]$/.test(v) },
  chd: { env: "SPECIAL_FARE_CHD", check: (v) => /^[0-9]$/.test(v) },
  inf: { env: "SPECIAL_FARE_INF", check: (v) => /^[0-9]$/.test(v) },
};
const env = { ...process.env };
const args = process.argv.slice(2);
const extra = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--dry-run") { env.SPECIAL_FARE_DRY_RUN = "1"; continue; }
  if (arg === "--no-fe") { env.SPECIAL_FARE_NO_FE = "1"; continue; }
  if (arg === "--no-meta") { env.SPECIAL_FARE_NO_META = "1"; continue; }
  if (arg === "--fe") continue; // cờ cũ: FE giờ chạy mặc định (tắt bằng --no-fe)
  if (arg === "--headed" || arg === "--debug") { extra.push(arg); continue; }
  const m = arg.match(/^--([\w-]+)(?:=(.*))?$/);
  const flag = m && FLAGS[m[1]];
  if (!flag) { console.error(`Cờ không hợp lệ: ${arg}`); process.exit(1); }
  const raw = m[2] ?? args[++i] ?? "";
  const value = flag.map ? flag.map(raw) : raw;
  if (!flag.check(value)) { console.error(`--${m[1]}=${raw} không hợp lệ`); process.exit(1); }
  env[flag.env] = value.toUpperCase();
}

// Khoảng ngày: --date A..B = --from A --to B; thiếu 1 đầu → 1 ngày.
if (env.SPECIAL_FARE_DATE?.includes("..")) {
  [env.SPECIAL_FARE_DATE_FROM, env.SPECIAL_FARE_DATE_TO] = env.SPECIAL_FARE_DATE.split("..");
  delete env.SPECIAL_FARE_DATE;
}
if (env.SPECIAL_FARE_DATE_FROM || env.SPECIAL_FARE_DATE_TO) {
  if (env.SPECIAL_FARE_DATE) { console.error("Dùng --date HOẶC --from/--to, không dùng cùng lúc"); process.exit(1); }
  env.SPECIAL_FARE_DATE_FROM ||= env.SPECIAL_FARE_DATE_TO;
  env.SPECIAL_FARE_DATE_TO ||= env.SPECIAL_FARE_DATE_FROM;
  if (env.SPECIAL_FARE_DATE_FROM > env.SPECIAL_FARE_DATE_TO) { console.error(`--from ${env.SPECIAL_FARE_DATE_FROM} sau --to ${env.SPECIAL_FARE_DATE_TO}`); process.exit(1); }
}

const spec = "tests/special-fare/special-fare.spec.ts";
env.SPECIAL_FARE_RUN_DIR = path.join(__dirname, "..", ".test-state", "special-fare", new Date().toISOString().replace(/[:.]/g, "-"));
fs.mkdirSync(env.SPECIAL_FARE_RUN_DIR, { recursive: true });
// Lệnh chạy lại (hiện ở report và yarn special-fare:reports).
const command = `yarn special-fare ${args.filter((a) => a !== "--headed" && a !== "--debug").join(" ")}`.trim();
env.SPECIAL_FARE_COMMAND = command;
fs.writeFileSync(path.join(env.SPECIAL_FARE_RUN_DIR, "run.json"), JSON.stringify({ command, spec, startedAt: new Date().toISOString() }, null, 1));

// Mỗi lần chạy 1 thư mục output riêng → chạy song song nhiều tab terminal không xoá ảnh/video của nhau.
const outputDir = path.join("test-results", `special-fare-${path.basename(env.SPECIAL_FARE_RUN_DIR)}`);
const result = spawnSync("yarn", ["playwright", "test", spec, "--project=chromium", "--workers=1", "--retries=0", "--reporter=list", `--output=${outputDir}`, ...extra], { stdio: "inherit", env, shell: true });
if (env.SPECIAL_FARE_DRY_RUN) fs.rmSync(env.SPECIAL_FARE_RUN_DIR, { recursive: true, force: true });
const report = path.join(env.SPECIAL_FARE_RUN_DIR, "report.html");
if (fs.existsSync(report)) console.log(`\nMở báo cáo: ${report}  (hoặc yarn special-fare:open)`);
process.exit(result.status ?? 1);
