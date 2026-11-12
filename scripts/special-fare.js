/**
 * Special Flight Inventory — BE search đã merge dòng DB chưa (tests/special-fare).
 *
 *   yarn special-fare                                  (mọi source, case sinh từ DB)
 *   yarn special-fare --source SERIES,CHARTER          (chỉ source này)
 *   yarn special-fare --route HAN-SGN --date 2026-11-28
 *   yarn special-fare --from 2026-11-20 --to 2026-11-28   (khoảng ngày bay; = --date 2026-11-20..2026-11-28)
 *   yarn special-fare --trip roundtrip [--return-days 3]   (hành trình: oneway mặc định | roundtrip | both — khứ hồi không được có offer)
 *   yarn special-fare --adt 2 --chd 1 --inf 0          (ghi đè số khách)
 *   yarn special-fare --airline VJ --flight-type DOMESTIC   (lọc hãng / nội địa; nhiều hãng: --airline VJ,VN)
 *   yarn special-fare:vj  /  yarn special-fare:vj:fe   (tắt cho VJ nội địa — vẫn nhận thêm cờ khác)
 *   yarn special-fare:fe [cờ như trên]                (FE hiển thị khớp data BE — mở trang kết quả web)
 *   yarn special-fare --dry-run                        (chỉ in case sẽ chạy)
 *
 * Playwright không nhận cờ lạ → đổi thành biến môi trường SPECIAL_FARE_* rồi gọi playwright (chromium, 1 worker).
 */
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const FLAGS = {
  source: { env: "SPECIAL_FARE_SOURCES", check: (v) => v.split(",").every((s) => ["SKYJOY", "SERIES", "CHARTER"].includes(s.trim().toUpperCase())) },
  route: { env: "SPECIAL_FARE_ROUTE", check: (v) => /^[A-Z]{3}-[A-Z]{3}$/i.test(v) },
  date: { env: "SPECIAL_FARE_DATE", check: (v) => /^\d{4}-\d{2}-\d{2}(\.\.\d{4}-\d{2}-\d{2})?$/.test(v) },
  from: { env: "SPECIAL_FARE_DATE_FROM", check: (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) },
  to: { env: "SPECIAL_FARE_DATE_TO", check: (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) },
  airline: { env: "SPECIAL_FARE_AIRLINES", check: (v) => /^[A-Z0-9]{2}(,[A-Z0-9]{2})*$/i.test(v) },
  "flight-type": { env: "SPECIAL_FARE_FLIGHT_TYPE", check: (v) => /^(DOMESTIC|INTERNATIONAL)$/i.test(v) },
  trip: { env: "SPECIAL_FARE_TRIP", check: (v) => /^(oneway|roundtrip|both)$/i.test(v) },
  "return-days": { env: "SPECIAL_FARE_RETURN_DAYS", check: (v) => /^d{1,2}$/.test(v) },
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
  if (arg === "--fe") { env.SPECIAL_FARE_SPEC = "tests/special-fare/special-fare-fe.spec.ts"; continue; }
  if (arg === "--headed" || arg === "--debug") { extra.push(arg); continue; }
  const m = arg.match(/^--([\w-]+)(?:=(.*))?$/);
  const flag = m && FLAGS[m[1]];
  if (!flag) { console.error(`Cờ không hợp lệ: ${arg}`); process.exit(1); }
  const value = m[2] ?? args[++i] ?? "";
  if (!flag.check(value)) { console.error(`--${m[1]}=${value} không hợp lệ`); process.exit(1); }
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

const spec = env.SPECIAL_FARE_SPEC || "tests/special-fare/special-fare-api.spec.ts";
env.SPECIAL_FARE_RUN_DIR = path.join(__dirname, "..", ".test-state", "special-fare", new Date().toISOString().replace(/[:.]/g, "-"));
// Lệnh chạy lại (hiện ở yarn special-fare:reports).
fs.mkdirSync(env.SPECIAL_FARE_RUN_DIR, { recursive: true });
const command = `yarn special-fare ${args.filter((a) => a !== "--headed" && a !== "--debug").join(" ")}`.trim();
fs.writeFileSync(path.join(env.SPECIAL_FARE_RUN_DIR, "run.json"), JSON.stringify({ command, spec, startedAt: new Date().toISOString() }, null, 1));

const result = spawnSync("yarn", ["playwright", "test", spec, "--project=chromium", "--workers=1", "--retries=0", "--reporter=list", ...extra], { stdio: "inherit", env, shell: true });
if (env.SPECIAL_FARE_DRY_RUN) fs.rmSync(env.SPECIAL_FARE_RUN_DIR, { recursive: true, force: true });
for (const name of ["report.html", "fe-report.html"]) {
  const report = path.join(env.SPECIAL_FARE_RUN_DIR, name);
  if (fs.existsSync(report)) console.log(`\nMở báo cáo: ${report}  (hoặc yarn special-fare:reports latest)`);
}
process.exit(result.status ?? 1);
