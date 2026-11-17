/**
 * Xem các lần chạy special fare (.test-state/special-fare/) — chỉ đọc file trên máy, không gọi mạng.
 *
 *   yarn special-fare:reports                  # in danh sách (mới nhất = #1) + tạo trang tổng quan index.html
 *   yarn special-fare:reports --open           # mở trang tổng quan (lọc, bấm link từng báo cáo)
 *   yarn special-fare:reports latest           # mở báo cáo mới nhất (BE hoặc FE)
 *   yarn special-fare:reports 3                # mở báo cáo #3
 *   yarn special-fare:reports --find VJ127     # chỉ lần chạy có chặng / chuyến / ghi chú chứa từ khoá
 *   yarn special-fare:reports --limit 10       # chỉ in 10 lần gần nhất ra console
 *   yarn special-fare:clear                    # xoá toàn bộ lịch sử chạy (= --clear-history)
 *   yarn special-fare:reports --keep 5         # xoá lịch sử, giữ 5 lần mới nhất
 *
 * Xem tests/special-fare/README.md.
 */
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..", ".test-state", "special-fare");
const INDEX_FILE = path.join(ROOT, "index.html");

/** "2026-11-10T07-13-12-886Z" (giờ UTC) → Date */
const dirToDate = (name) => new Date(name.replace(/^fe-/, "").replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "T$1:$2:$3.$4Z"));
const rank = { FAIL: 3, WARN: 2, INFO: 1, PASS: 0 };

/** 1 case BE: số dòng merge, số FAIL/WARN, ghi chú nặng nhất. */
function apiCase(r) {
  const checks = r.result?.checks ?? [];
  const rules = r.result?.ruleStatuses ?? [];
  const fail = checks.filter((c) => c.status === "FAIL");
  const warn = checks.filter((c) => c.status === "WARN");
  const top = [...checks].sort((a, b) => rank[b.status] - rank[a.status])[0];
  const error = r.error || (r.status && (r.status < 200 || r.status >= 300) ? `HTTP ${r.status}` : null);
  return {
    id: r.case.id,
    sources: r.case.sources,
    merged: rules.filter((s) => s.merged).length,
    rules: rules.length,
    fareData: r.fareDataCount,
    fail: fail.length + (error ? 1 : 0),
    warn: warn.length,
    note: error || (top && top.status !== "PASS" ? `${top.item}${top.note ? ` — ${top.note}` : ""}` : ""),
  };
}

/** 1 case FE: số offer lệch, ghi chú. */
function feCase(r) {
  const bad = r.offers.filter((o) => o.checks.some((c) => c.status === "FAIL"));
  const firstFail = bad.flatMap((o) => o.checks.filter((c) => c.status === "FAIL").map((c) => `${o.fareType} ${o.flightKey}: ${c.item}`))[0];
  return {
    id: r.case.id,
    sources: r.case.sources,
    offers: r.offers.length,
    fail: bad.length + (r.error ? 1 : 0),
    warn: r.offers.filter((o) => o.checks.some((c) => c.status === "WARN")).length,
    note: r.error || firstFail || "",
  };
}

/** 1 lượt của result.json v2 (API ↔ DB + Meta + FE trong 1 lần chạy): đếm FAIL/WARN của cả 3 tab. */
function v2Case(r) {
  const worstOf = (checks) => (checks.some((c) => c.status === "FAIL") ? "FAIL" : checks.some((c) => c.status === "WARN") ? "WARN" : "PASS");
  const items = [
    ...(r.api.error ? [{ status: "FAIL", note: `API: ${r.api.error}` }] : r.api.rows.map((x) => ({ status: x.status, note: `API ${x.fareType} ${x.flightNumber}: ${x.note}` }))),
    ...(r.meta.error ? [{ status: "FAIL", note: `Meta: ${r.meta.error}` }] : (r.meta.rows ?? []).map((x) => ({ status: x.status, note: `Meta ${x.fareType} ${x.flightNumber}: ${x.note}` }))),
    ...(r.fe.error ? [{ status: "FAIL", note: `FE: ${r.fe.error}` }] : (r.fe.offers ?? []).map((o) => ({ status: worstOf(o.checks), note: `FE ${o.fareType} ${o.flightKey.split("|")[0]}: ${(o.checks.find((c) => c.status !== "PASS" && c.status !== "INFO") ?? {}).item ?? ""}` }))),
  ];
  const top = items.find((i) => i.status === "FAIL") ?? items.find((i) => i.status === "WARN");
  return {
    id: r.case.id,
    sources: r.case.sources,
    merged: r.api.rows.filter((x) => x.offer).length,
    rules: r.api.rows.length,
    fareData: r.api.fareDataCount,
    fail: items.filter((i) => i.status === "FAIL").length,
    warn: items.filter((i) => i.status === "WARN").length,
    note: top ? top.note : "",
  };
}

function loadRuns() {
  if (!fs.existsSync(ROOT)) return [];
  return fs
    .readdirSync(ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^(fe-)?\d{4}-\d{2}-\d{2}T/.test(d.name))
    .map((d) => {
      const dir = path.join(ROOT, d.name);
      const read = (f) => {
        try {
          return fs.existsSync(path.join(dir, f)) ? JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8")) : null;
        } catch {
          return null;
        }
      };
      const fe = read("fe-result.json");
      const api = read("result.json");
      const v2 = api && !Array.isArray(api) && api.version === 2;
      const kind = fe ? "FE" : api ? "BE" : null;
      const file = path.join(dir, fe ? "fe-report.html" : "report.html");
      const cases = fe ? fe.map(feCase) : v2 ? api.cases.map(v2Case) : api ? api.map(apiCase) : [];
      return { name: d.name, dir, at: dirToDate(d.name), kind, meta: read("run.json"), report: kind && fs.existsSync(file) ? file : null, cases };
    })
    .filter((r) => r.kind) // bỏ thư mục dry-run / chạy dở không có kết quả
    .sort((a, b) => b.at - a.at)
    .map((run, i) => ({ ...run, index: i + 1 }));
}

const fmtTime = (d) => d.toLocaleString("vi-VN", { hour12: false, timeZone: "Asia/Ho_Chi_Minh" });
const sum = (list, key) => list.reduce((a, c) => a + (Number(c[key]) || 0), 0);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const searchable = (run) => [run.name, run.kind, run.meta?.command, ...run.cases.flatMap((c) => [c.id, c.sources.join(" "), c.note])].join(" ").toLowerCase();
const caseState = (c) => (c.fail ? "fail" : c.warn ? "warn" : "ok");
const runSummary = (run) =>
  run.kind === "FE"
    ? `${run.cases.length} case · ${sum(run.cases, "offers")} offer · ${sum(run.cases, "fail")} lệch`
    : `${run.cases.length} lượt search · ${sum(run.cases, "merged")}/${sum(run.cases, "rules")} chuyến có offer · ${sum(run.cases, "fail")} FAIL · ${sum(run.cases, "warn")} WARN`;

function writeIndex(runs) {
  const rows = runs
    .map((run) => {
      const head =
        run.kind === "FE"
          ? '<th>Case</th><th>Source</th><th class="n">Offer</th><th class="n">Lệch</th><th>Ghi chú</th>'
          : '<th>Case</th><th>Source</th><th class="n">fareData</th><th class="n">Merge</th><th class="n">FAIL</th><th class="n">WARN</th><th>Ghi chú</th>';
      const body = run.cases
        .map((c) =>
          run.kind === "FE"
            ? `<tr class="${caseState(c)}"><td>${esc(c.id)}</td><td>${esc(c.sources.join(", "))}</td><td class="n">${c.offers}</td><td class="n">${c.fail}</td><td>${esc(c.note)}</td></tr>`
            : `<tr class="${caseState(c)}"><td>${esc(c.id)}</td><td>${esc(c.sources.join(", "))}</td><td class="n">${c.fareData ?? "—"}</td><td class="n">${c.merged}/${c.rules}</td><td class="n">${c.fail}</td><td class="n">${c.warn}</td><td>${esc(c.note)}</td></tr>`
        )
        .join("");
      const link = run.report ? `<a href="${esc(path.relative(ROOT, run.report).replace(/\\/g, "/"))}">Mở báo cáo</a>` : '<span class="muted">không có report</span>';
      const cmd = run.meta?.command ? `<div class="rerun"><span class="muted">↻</span> <code>${esc(run.meta.command)}</code> <button type="button" class="copy">Copy</button></div>` : "";
      const bad = sum(run.cases, "fail");
      return `<section class="run" data-kind="${run.kind}" data-search="${esc(searchable(run))}"><h2>#${run.index} · ${esc(fmtTime(run.at))} <span class="tag ${run.kind}">${run.kind}</span> <span class="tag ${bad ? "bad" : "good"}">${bad ? "có lệch" : "khớp"}</span> <small>${esc(runSummary(run))}</small> ${link}</h2>${cmd}<details${bad ? " open" : ""}><summary class="muted">${run.cases.length} case</summary><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></details></section>`;
    })
    .join("");
  const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Special fare — tổng quan</title><style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2430;--muted:#6b7380;--line:#e3e6eb;--accent:#1f6feb;--warn:#fff4e5;--fail:#fdecec;--good:#067647;--bad:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#111418;--card:#1a1f26;--fg:#e6e9ee;--muted:#9aa3ae;--line:#2c333d;--accent:#58a6ff;--warn:#2b2112;--fail:#2d1517;--good:#47cd89;--bad:#f97066}}
*{box-sizing:border-box}body{margin:0;padding:16px;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:0 0 6px}h2 small,.muted{color:var(--muted);font-weight:normal}a{color:var(--accent)}
.bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:10px 0}
input,select{padding:6px 10px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg);font:inherit}input{flex:1;min-width:200px;max-width:420px}
.run{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 16px;margin:12px 0;overflow-x:auto}
summary{cursor:pointer;font-size:13px;margin:4px 0}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid var(--line);padding:4px 8px;text-align:left;vertical-align:top}.n{text-align:right;white-space:nowrap}
tr.warn{background:var(--warn)}tr.fail{background:var(--fail)}
.tag{font-size:11px;font-weight:600;border:1px solid var(--line);border-radius:4px;padding:0 5px}.tag.good{color:var(--good)}.tag.bad{color:var(--bad)}
.rerun{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:12px;margin-bottom:4px}
.rerun code{background:var(--bg);border:1px solid var(--line);border-radius:4px;padding:1px 6px;overflow-wrap:anywhere;user-select:all}
.copy{font:inherit;font-size:12px;padding:1px 10px;border:1px solid var(--line);border-radius:4px;background:var(--card);color:var(--accent);cursor:pointer}
</style></head><body><h1>Special fare — tổng quan các lần chạy</h1><div class="muted">${runs.length} lần chạy · BE = search đã merge dòng DB chưa · FE = trang kết quả hiển thị khớp BE chưa · hàng vàng = WARN, hàng đỏ = FAIL / lỗi</div>
<div class="bar"><input id="q" placeholder="Lọc theo chặng, chuyến, ngày, ghi chú…"><select id="k"><option value="">BE + FE</option><option value="BE">Chỉ BE</option><option value="FE">Chỉ FE</option></select></div>
<div id="runs">${rows || '<p class="muted">Chưa có lần chạy nào — chạy yarn special-fare</p>'}</div>
<script>document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest(".copy");if(!b)return;var c=b.parentNode.querySelector("code");function done(){b.textContent="Đã copy";setTimeout(function(){b.textContent="Copy"},1500)}function fallback(){var r=document.createRange();r.selectNodeContents(c);var s=getSelection();s.removeAllRanges();s.addRange(r);try{document.execCommand("copy");done()}catch(_){b.textContent="Ctrl+C"}}if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(c.textContent).then(done,fallback)}else fallback()})</script>
<script>(function(){var q=document.getElementById("q"),k=document.getElementById("k");function f(){var v=q.value.toLowerCase(),kv=k.value;document.querySelectorAll(".run").forEach(function(s){s.style.display=s.dataset.search.indexOf(v)>=0&&(!kv||s.dataset.kind===kv)?"":"none"})}q.addEventListener("input",f);k.addEventListener("change",f)})()</script></body></html>`;
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(INDEX_FILE, html, "utf-8");
}

function openFile(file) {
  const cmd = process.platform === "win32" ? `start "" "${file}"` : process.platform === "darwin" ? `open "${file}"` : `xdg-open "${file}"`;
  spawn(cmd, { shell: true, stdio: "ignore", detached: true }).unref();
}

const args = process.argv.slice(2);
let find = "";
let limit = Infinity;
let target = null;
let openIndex = false;
let clear = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--open") openIndex = true;
  else if (a === "--find") find = (args[++i] ?? "").toLowerCase();
  else if (a === "--limit") limit = Number(args[++i]) || Infinity;
  else if (a === "--clear-history") clear = { keep: 0 };
  else if (a === "--keep") clear = { keep: Math.max(0, Number(args[++i]) || 0) };
  else if (a === "latest" || /^\d+$/.test(a)) target = a;
  else {
    console.error(`Tham số không hợp lệ: ${a}\nDùng: [--open] [latest | số] [--find từ-khoá] [--limit N] [--clear-history | --keep N]`);
    process.exit(1);
  }
}

// Xoá lịch sử: mọi thư mục lần chạy (kể cả thư mục rỗng / chạy dở), --keep N giữ N lần mới nhất có báo cáo.
if (clear) {
  const dirs = fs.existsSync(ROOT) ? fs.readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory() && /^(fe-)?\d{4}-\d{2}-\d{2}T/.test(d.name)).map((d) => d.name) : [];
  const keep = new Set(loadRuns().slice(0, clear.keep).map((r) => r.name));
  const remove = dirs.filter((d) => !keep.has(d));
  for (const d of remove) fs.rmSync(path.join(ROOT, d), { recursive: true, force: true });
  console.log(remove.length ? `Đã xoá ${remove.length} lần chạy${keep.size ? `, giữ ${keep.size} lần mới nhất` : ""} (${ROOT}).` : "Chưa có lịch sử nào để xoá.");
  if (!keep.size) fs.rmSync(INDEX_FILE, { force: true });
  else writeIndex(loadRuns());
  process.exit(0);
}

const allRuns = loadRuns();
writeIndex(allRuns);

if (target) {
  const run = target === "latest" ? allRuns[0] : allRuns.find((r) => r.index === Number(target));
  if (!run?.report) {
    console.error(run ? `Lần chạy #${run.index} không có báo cáo (${run.dir})` : `Không có lần chạy #${target} (đang có ${allRuns.length})`);
    process.exit(1);
  }
  console.log(`Mở #${run.index} ${run.kind} (${fmtTime(run.at)}): ${run.report}`);
  openFile(run.report);
  process.exit(0);
}

const runs = allRuns.filter((r) => !find || searchable(r).includes(find));
if (!runs.length) console.log(allRuns.length ? `Không có lần chạy nào khớp "${find}".` : "Chưa có lần chạy nào — chạy: yarn special-fare");
for (const run of runs.slice(0, limit)) {
  console.log(`#${run.index}  ${fmtTime(run.at)}  ${run.kind}  ${runSummary(run)}`);
  if (run.meta?.command) console.log(`     ↻ ${run.meta.command}`);
  console.log(`     ${run.report ?? "(không có báo cáo)"}`);
  for (const c of run.cases.filter((c) => c.fail || c.warn)) {
    console.log(`     ${c.fail ? "✗" : "⚠"} ${c.id.padEnd(28)} ${c.note}`);
  }
}
console.log(`\nTrang tổng quan: ${INDEX_FILE}${openIndex ? "" : "  (mở: yarn special-fare:reports --open)"}`);
if (openIndex) openFile(INDEX_FILE);
