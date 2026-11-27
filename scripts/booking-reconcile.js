/**
 * Đặt vé trên web rồi đối soát với PORTAL (API flatten) — tests/booking/flight-order*-reconcile.spec.ts.
 *
 *   yarn booking:order                 luồng 1: tạo order (không thanh toán) → đối soát
 *   yarn booking:paid                  luồng 2: tạo order + thanh toán OnePay (thẻ test) → đối soát
 *   ... --orders 3                     số order mỗi lần chạy (mặc định: maxOrdersPerRun trong JSON của spec)
 *   ... --headed                       mở trình duyệt để theo dõi
 *   ... --slow                         --headed + chạy chậm (mỗi thao tác chờ 300ms) cho dễ nhìn
 *   yarn booking:passport              nhập sai hạn hộ chiếu (E1–E5, khứ hồi quốc tế) → web có chặn không
 *   ... --scenario E1,E5               chỉ chạy các kịch bản này (booking:passport)
 *   ... --trip rt --route SGN-HAN --adt 3 --chd 1 --inf 1 --baggage random --seat all --addon random --checkin off
 *   yarn booking:multitab              nhiều tab / 1 trình duyệt (chung localStorage) → giá màn hình ↔ localStorage ↔ portal
 *   ... --tabs 5 --pay 2 --pay-tab 2,3 --tamper [N] --cross-reload 1
 *                                      (thanh toán 2 đơn ngẫu nhiên + tab 2, 3 luôn thanh toán; sửa giá localStorage N tab)
 *   yarn booking:reports               mở report đối soát mới nhất
 *
 * Điều kiện mặc định (chặng, số khách, dịch vụ, liên hệ, thẻ test): tests/booking/flight-order[-paid]-reconcile.json.
 * Web đặt vé: BOOKING_WEB_URL (không có thì META_COMPARE_WEB_URL, rồi BASE_URL) — phải cùng môi trường với SUPER_ADMIN_API_URL.
 */
const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..", ".test-state", "booking-reconcile");
const args = process.argv.slice(2);

// reports [order|paid|passport|multitab] [--open]: liệt kê 10 report mới nhất (lọc theo luồng nếu có); --open mở report mới nhất.
if (args[0] === "reports") {
  const only = args.slice(1).find((a) => !a.startsWith("--"));
  const runs = fs.existsSync(ROOT)
    ? fs.readdirSync(ROOT).filter((d) => (!only || d.endsWith(`-${only}`)) && fs.existsSync(path.join(ROOT, d, "report.html"))).sort()
    : [];
  if (!runs.length) {
    console.log(`Chưa có report ${only ?? "đối soát"} nào — chạy: yarn booking:${only ?? "order"}`);
    process.exit(0);
  }
  runs.slice(-10).forEach((r, i, all) => console.log(`${all.length - i}. ${path.join(ROOT, r, "report.html")}`));
  const file = path.join(ROOT, runs[runs.length - 1], "report.html");
  if (!args.includes("--open")) {
    console.log(`\nMới nhất: ${file}\nMở bằng: yarn booking:${only ? `${only}:` : ""}reports --open`);
    process.exit(0);
  }
  console.log(`\nMở: ${file}`);
  const cmd = process.platform === "win32" ? `start "" "${file}"` : process.platform === "darwin" ? `open "${file}"` : `xdg-open "${file}"`;
  spawn(cmd, { shell: true, stdio: "ignore", detached: true }).unref();
  process.exit(0);
}

const flow = ["paid", "passport", "multitab"].includes(args[0]) ? args[0] : "order";
const spec = { paid: "tests/booking/flight-order-paid-reconcile.spec.ts", passport: "tests/booking/flight-passport-expiry.spec.ts", multitab: "tests/booking/flight-multitab.spec.ts", order: "tests/booking/flight-order-reconcile.spec.ts" }[flow];
const env = { ...process.env };
const extra = [];
// Cờ có giá trị: --x value | --x=value | --x:value  → biến môi trường BOOKING_*.
const VALUE_FLAGS = {
  orders: { env: "BOOKING_ORDERS", check: (v) => /^\d+$/.test(v) },
  trip: { env: "BOOKING_TRIP", check: (v) => /^(oneway|ow|roundtrip|rt)$/i.test(v), map: (v) => (/^r/i.test(v) ? "roundtrip" : "oneway") },
  route: { env: "BOOKING_ROUTE", check: (v) => /^[A-Z]{3}-[A-Z]{3}$/i.test(v) },
  adt: { env: "BOOKING_ADT", check: (v) => /^[1-9]$/.test(v) },
  chd: { env: "BOOKING_CHD", check: (v) => /^[0-8]$/.test(v) },
  inf: { env: "BOOKING_INF", check: (v) => /^[0-8]$/.test(v) },
  baggage: { env: "BOOKING_BAGGAGE", check: (v) => /^(all|random|none)$/i.test(v) },
  seat: { env: "BOOKING_SEAT", check: (v) => /^(all|random|none)$/i.test(v) },
  addon: { env: "BOOKING_ADDON", check: (v) => /^(all|random|none)$/i.test(v) },
  checkin: { env: "BOOKING_CHECKIN", check: (v) => /^(on|off)$/i.test(v) },
  "return-days": { env: "BOOKING_RETURN_DAYS", check: (v) => /^\d+(-\d+)?$/.test(v) },
  tabs: { env: "BOOKING_TABS", check: (v) => /^([1-9]|1\d|20)$/.test(v) },
  pay: { env: "BOOKING_PAY", check: (v) => /^\d+$/.test(v) },
  "pay-tab": { env: "BOOKING_PAY_TABS", check: (v) => /^\d+(,\d+)*$/.test(v) },
  "cross-reload": { env: "BOOKING_CROSS_RELOAD", check: (v) => /^\d+$/.test(v) },
  scenario: { env: "BOOKING_SCENARIOS", check: (v) => /^E\d(,E\d)*$/i.test(v) },
};
for (let i = 1; i < args.length; i++) {
  const a = args[i];
  if (a === "--headed") extra.push("--headed");
  // --tamper (1 tab) | --tamper N | --tamper=N : cố ý sửa giá vé trong localStorage (multitab).
  else if (/^--tamper(?:[=:]\d+)?$/.test(a)) env.BOOKING_TAMPER = a.split(/[=:]/)[1] || (/^\d+$/.test(args[i + 1] ?? "") ? args[++i] : "1");
  else if (a === "--slow") {
    extra.push("--headed");
    env.PW_SLOW_MO = "300";
  } else {
    const m = a.match(/^--([\w-]+)(?:[=:](.*))?$/);
    const flag = m && VALUE_FLAGS[m[1]];
    if (!flag) {
      console.error(
        `Cờ không hợp lệ: ${a}\nDùng: yarn booking:${flow} [--orders N] [--trip oneway|roundtrip] [--route SGN-HAN] [--adt N --chd N --inf N]\n` +
          `       [--baggage all|random|none] [--seat all|random|none] [--addon all|random|none] [--checkin on|off] [--return-days N|N-M] [--headed] [--slow]\n` +
          `       multitab: [--tabs N] [--pay N] [--pay-tab 2,3] [--tamper [N]] [--cross-reload N]`
      );
      process.exit(1);
    }
    const value = m[2] ?? args[++i] ?? "";
    if (!flag.check(value)) {
      console.error(`--${m[1]}=${value} không hợp lệ`);
      process.exit(1);
    }
    env[flag.env] = flag.map ? flag.map(value) : value.toUpperCase() === value ? value : value.toLowerCase();
    if (m[1] === "route" || m[1] === "scenario") env[flag.env] = value.toUpperCase();
  }
}
env.BOOKING_RECONCILE_RUN_DIR = path.join(ROOT, `${new Date().toISOString().replace(/[:.]/g, "-")}-${flow}`);
const outputDir = path.join("test-results", `booking-${path.basename(env.BOOKING_RECONCILE_RUN_DIR)}`);
const result = spawnSync("yarn", ["playwright", "test", spec, "--project=chromium", "--workers=1", "--retries=0", "--reporter=list", `--output=${outputDir}`, ...extra], { stdio: "inherit", env, shell: true });
const report = path.join(env.BOOKING_RECONCILE_RUN_DIR, "report.html");
if (fs.existsSync(report)) console.log(`\nBáo cáo đối soát: ${report}  (hoặc yarn booking:reports)`);
process.exit(result.status ?? 1);
