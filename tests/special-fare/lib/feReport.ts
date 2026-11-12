import fs from "fs";
import path from "path";
import type { SpecialCase } from "./cases";
import type { Check } from "./expectations";
import type { FeOfferResult } from "./feCheck";

export type FeCaseResult = { case: SpecialCase; url: string; error?: string; offers: FeOfferResult[]; beChecks: Check[] };

const esc = (v: unknown) => String(typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v)).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const money = (v: number | null | undefined) => (v === null || v === undefined ? "—" : Math.round(v).toLocaleString("vi-VN"));

const STYLE = `
:root{--bg:#fff;--fg:#1d2433;--muted:#667085;--line:#e4e7ec;--pass:#067647;--fail:#b42318;--warn:#b54708;--info:#475467;--card:#f8f9fb}
@media (prefers-color-scheme:dark){:root{--bg:#12151c;--fg:#e6e8ee;--muted:#98a2b3;--line:#2b303b;--pass:#47cd89;--fail:#f97066;--warn:#fdb022;--info:#98a2b3;--card:#1a1e27}}
body{background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif;margin:0;padding:16px}
h1{font-size:20px;margin:0 0 4px}.muted{color:var(--muted)}
table{border-collapse:collapse;width:100%;margin:6px 0 12px}th,td{border-bottom:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top}
th{font-weight:600;color:var(--muted);font-size:12px}.wrap{overflow-x:auto}
.PASS{color:var(--pass)}.FAIL{color:var(--fail);font-weight:600}.WARN{color:var(--warn)}.INFO{color:var(--info)}
details{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 12px;margin:10px 0}summary{cursor:pointer;font-weight:600}
img{max-width:100%;border:1px solid var(--line);border-radius:6px;margin:4px 0}ul{margin:4px 0;padding-left:18px}`;

export function writeFeReport(dir: string, results: FeCaseResult[]): string {
  fs.writeFileSync(path.join(dir, "fe-result.json"), JSON.stringify(results.map((r) => ({ ...r, offers: r.offers.map(({ card, ...o }) => ({ ...o, card: card && { priceMain: card.priceMain, voucherBadge: card.voucherBadge, legs: card.legs } })) })), null, 1));
  const offers = results.flatMap((r) => r.offers);
  const failOffers = offers.filter((o) => o.checks.some((c) => c.status === "FAIL")).length;

  const sections = results.map((r) => {
    const fail = !!r.error || r.offers.some((o) => o.checks.some((c) => c.status === "FAIL"));
    const head = `<span class="${fail ? "FAIL" : "PASS"}">${fail ? "LỆCH" : "KHỚP"}</span> ${esc(r.case.id)} <span class="muted">[${esc(r.case.sources.join(", "))}] · ${r.offers.length} offer đặc biệt</span>`;
    if (r.error) return `<details open><summary>${head}</summary><p class="FAIL">${esc(r.error)}</p><p><a href="${esc(r.url)}">${esc(r.url)}</a></p></details>`;
    const rows = r.offers
      .map((o) => {
        const st = o.checks.some((c) => c.status === "FAIL") ? "FAIL" : "PASS";
        const checks = o.checks.map((c) => `<li class="${c.status}">${c.status} ${esc(c.item)}${c.expected !== undefined ? ` · cần <b>${esc(c.expected)}</b>` : ""}${c.actual !== undefined ? ` · FE <b>${esc(c.actual)}</b>` : ""}${c.note ? ` <span class="muted">(${esc(c.note)})</span>` : ""}</li>`).join("");
        const drawer = (o.drawer ?? []).map((f) => `${esc(f.className)}: ${money(f.price)}`).join("<br>");
        const img = o.screenshot ? `<br><img src="${esc(o.screenshot.replace(/\\/g, "/"))}" alt="card" loading="lazy">` : "";
        return `<tr><td class="${st}">${o.fareType}</td><td>${esc(o.flightKey)} ${esc(o.depTime)}</td><td>${money(o.beTotal)}</td><td>${money(o.fees)}${o.excludeFees ? ' <span class="muted">(excludeFees → bỏ)</span>' : ""}</td><td><b>${money(o.expectedPerPax)}</b></td><td>${money(o.card?.priceMain)}${o.card?.voucherBadge ? ` <span class="WARN">voucher ${money(o.card.voucherBadge)}</span>` : ""}</td><td>${drawer || "—"}</td><td><ul>${checks}</ul>${img}</td></tr>`;
      })
      .join("");
    const beFail = r.beChecks.filter((c) => c.status === "FAIL");
    return `<details ${fail ? "open" : ""}><summary>${head}</summary><p class="muted"><a href="${esc(r.url)}">${esc(r.url)}</a>${beFail.length ? ` · <span class="FAIL">BE merge lệch DB: ${beFail.length}</span>` : ""}</p>
<div class="wrap"><table><tr><th>Loại</th><th>Chuyến</th><th>BE totalAmount</th><th>Markup fees</th><th>FE cần hiện / khách</th><th>Card / khách</th><th>Drawer</th><th>Kiểm tra</th></tr>${rows || '<tr><td colspan="8" class="muted">Response FE không có offer đặc biệt (xem report BE merge)</td></tr>'}</table></div></details>`;
  });

  const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Special fare FE</title><style>${STYLE}</style></head><body>
<h1>Special Flight Inventory — FE hiển thị so với BE</h1>
<p class="muted">${new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })} · ${results.length} case · ${offers.length} offer · <span class="${failOffers ? "FAIL" : "PASS"}">${failOffers} offer lệch</span></p>
<p class="muted">ISSK ghi đè hạng Eco vendor (giá = totalAmount + markup <code>fareData.fees</code>) · ISSV/ISCH thêm hạng "Ưu đãi độc quyền" cạnh hạng vendor (giá = totalAmount, không markup) — doc §2, §11.6.</p>
${sections.join("\n")}
</body></html>`;
  const file = path.join(dir, "fe-report.html");
  fs.writeFileSync(file, html);
  return file;
}
