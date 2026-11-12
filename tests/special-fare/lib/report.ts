import fs from "fs";
import path from "path";
import type { SpecialConfig, SpecialRule } from "../../helpers/specialInventoryAdmin";
import type { Check } from "./expectations";

const esc = (v: unknown) => String(typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v)).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const money = (v: number | null | undefined) => (v === null || v === undefined ? "—" : Number(v).toLocaleString("vi-VN"));

const STYLE = `
:root{--bg:#fff;--fg:#1d2433;--muted:#667085;--line:#e4e7ec;--pass:#067647;--fail:#b42318;--warn:#b54708;--info:#475467;--card:#f8f9fb}
@media (prefers-color-scheme:dark){:root{--bg:#12151c;--fg:#e6e8ee;--muted:#98a2b3;--line:#2b303b;--pass:#47cd89;--fail:#f97066;--warn:#fdb022;--info:#98a2b3;--card:#1a1e27}}
body{background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif;margin:0;padding:16px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:24px 0 8px}.muted{color:var(--muted)}
table{border-collapse:collapse;width:100%;margin:6px 0 12px}th,td{border-bottom:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top}
th{font-weight:600;color:var(--muted);font-size:12px}.wrap{overflow-x:auto}
.PASS{color:var(--pass)}.FAIL{color:var(--fail);font-weight:600}.WARN{color:var(--warn)}.INFO{color:var(--info)}
details{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 12px;margin:10px 0}summary{cursor:pointer;font-weight:600}
.pill{display:inline-block;padding:0 8px;border-radius:10px;border:1px solid var(--line);margin-right:6px;font-size:12px}
code{font-size:12px}`;

export function writeApiReport(
  dir: string,
  data: { rules: SpecialRule[]; config: SpecialConfig; results: { case: any; status: number; ms: number; error?: string; fareDataCount: number; result?: { checks: Check[]; ruleStatuses: { rule: SpecialRule; merged: boolean; reason: string }[]; offers: any[] } }[] }
): string {
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(data.results.map((r) => ({ ...r, result: r.result && { checks: r.result.checks, ruleStatuses: r.result.ruleStatuses.map((s) => ({ ruleId: s.rule.id, merged: s.merged, reason: s.reason })) } })), null, 1));
  const all = data.results.flatMap((r) => r.result?.checks ?? []);
  const n = (s: string) => all.filter((c) => c.status === s).length;
  const statuses = data.results.flatMap((r) => r.result?.ruleStatuses ?? []);

  const sections = data.results.map((r) => {
    const checks = r.result?.checks ?? [];
    const fail = checks.some((c) => c.status === "FAIL") || !!r.error;
    const warn = checks.some((c) => c.status === "WARN");
    const head = `<span class="${fail ? "FAIL" : warn ? "WARN" : "PASS"}">${fail ? "FAIL" : warn ? "CHƯA MERGE" : "OK"}</span> ${esc(r.case.id)} <span class="muted">[${esc(r.case.sources.join(", "))}] · ${r.fareDataCount} fareData · ${r.result?.offers.length ?? 0} offer đặc biệt · ${r.ms} ms</span>`;
    if (r.error) return `<details open><summary>${head}</summary><p class="FAIL">HTTP ${r.status}: ${esc(r.error)}</p></details>`;
    const ruleRows = (r.result?.ruleStatuses ?? [])
      .map(({ rule: x, merged, reason }) => `<tr><td>${esc(x.sourceId)}</td><td>${esc(x.flightNumber ?? "*")} ${esc(x.departureTime?.slice(0, 5) ?? "")}</td><td>${esc(x.departureStartDate ?? "…")}~${esc(x.departureEndDate ?? "…")}</td><td>${esc(x.status)}</td><td>${money(x.totalPrice)}</td><td>${money(x.discountAmount)}</td><td>${x.availableSlots ?? "∞"}/${x.totalSlots ?? "—"}</td><td class="${merged ? "PASS" : "WARN"}">${merged ? "đã merge" : "không"}</td><td>${esc(reason)}</td><td><code>${esc(x.id)}</code></td></tr>`)
      .join("");
    const checkRows = checks
      .filter((c) => c.status !== "INFO" || true)
      .sort((a, b) => ["FAIL", "WARN", "PASS", "INFO"].indexOf(a.status) - ["FAIL", "WARN", "PASS", "INFO"].indexOf(b.status))
      .map((c) => `<tr><td class="${c.status}">${c.status}</td><td>${esc(c.source)}</td><td>${esc(c.flight ?? "")}</td><td>${esc(c.item)}</td><td>${esc(c.expected)}</td><td>${esc(c.actual)}</td><td>${esc(c.note ?? "")}</td></tr>`)
      .join("");
    return `<details ${fail || warn ? "open" : ""}><summary>${head}</summary>
<h3>Dòng DB của chặng / ngày bay</h3><div class="wrap"><table><tr><th>Source</th><th>Chuyến</th><th>Ngày bay</th><th>Status</th><th>total_price</th><th>discount</th><th>Suất</th><th>Search</th><th>Lý do</th><th>id</th></tr>${ruleRows}</table></div>
<h3>Kiểm tra</h3><div class="wrap"><table><tr><th></th><th>Source</th><th>Chuyến</th><th>Nội dung</th><th>Cần (DB)</th><th>Search trả</th><th>Ghi chú</th></tr>${checkRows}</table></div></details>`;
  });

  const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Special fare merge</title><style>${STYLE}</style></head><body>
<h1>Special Flight Inventory — BE search merge DB</h1>
<p class="muted">${new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })} · ${data.rules.length} dòng DB · ${data.results.length} lượt search</p>
<p><span class="pill">dòng đã merge ${statuses.filter((s) => s.merged).length}/${statuses.length}</span><span class="pill PASS">PASS ${n("PASS")}</span><span class="pill FAIL">FAIL ${n("FAIL")}</span><span class="pill WARN">CHƯA MERGE ${n("WARN")}</span><span class="pill INFO">INFO ${n("INFO")}</span></p>
<p class="muted">Config: <code>${esc(data.config)}</code></p>
${sections.join("\n")}
</body></html>`;
  const file = path.join(dir, "report.html");
  fs.writeFileSync(file, html);
  return file;
}
