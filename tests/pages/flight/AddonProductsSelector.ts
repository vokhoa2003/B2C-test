import { Locator, Page } from "@playwright/test";
import type { ServiceMode } from "../../helpers/servicePlan";

/**
 * Mục "Các dịch vụ mua kèm (Add-on)" trên trang hành khách — FE uat `AddonProducts.tsx` + `AddonSelectModal.tsx`:
 *   - card `.passenger-addon-item` (tên `.passenger-addon-item__title`, loại `.passenger-addon-item__type`, nút
 *     `.passenger-addon-item__select` "Chọn dịch vụ" / "Thay đổi"); mặc định chỉ hiện 3 card, còn lại sau
 *     "Xem thêm dịch vụ khác" (`.passenger-addon-more`);
 *   - popup `.passenger-addon-modal`: mỗi gói `.passenger-addon-modal__package` (tên `strong`, "giá /đơn vị · Tối đa N"),
 *     stepper `.passenger-addon-modal__stepper` [−, số lượng, +], "Tạm tính" `.passenger-addon-modal__subtotal strong`,
 *     "Xác nhận" `.passenger-addon-modal__confirm`.
 * Catalog lấy từ POST /addon-products/public/available { appliesTo: FLIGHT } (Fast Track, Phòng chờ, Đưa đón, Check-in
 * online, Bảo hiểm…). Giá gửi lên create-order trong `services[]` (code "ADDON") và cộng vào serviceAmount.
 */

export type AddonPick = { product: string; type: string; packageName: string; unitPrice: number; unit: string; quantity: number; max: number; amount: number };
/** Kế hoạch cố định (dùng lại cho tab "giống 100%"): sản phẩm + gói + số lượng. */
export type AddonPlanItem = { product: string; packageName: string; quantity: number };
export type AddonResult = { available: string[]; picks: AddonPick[]; /** Σ "Tạm tính" trên các popup. */ modalSubtotal: number; errors: string[] };

const num = (t: string) => Number(t.replace(/[^\d]/g, "")) || 0;
const clean = (t: string | null) => (t ?? "").replace(/\s+/g, " ").trim();

export class AddonProductsSelector {
  readonly section: Locator;
  constructor(private page: Page) {
    this.section = page.locator(".passenger-addon-section");
  }

  private get modal() {
    return this.page.locator(".passenger-addon-modal").filter({ has: this.page.locator(".passenger-addon-modal__packages") }).last();
  }

  /** Có mục add-on không (catalog trống / API lỗi thì FE không render). */
  async isAvailable(timeout = 8000) {
    return this.section.first().waitFor({ state: "visible", timeout }).then(() => true, () => false);
  }

  private async expandAll() {
    const more = this.section.locator(".passenger-addon-more");
    if ((await more.count()) && (await more.getAttribute("aria-expanded")) !== "true") {
      await more.click();
      await this.page.waitForTimeout(300);
    }
  }

  async listProducts(): Promise<string[]> {
    await this.expandAll();
    return (await this.section.locator(".passenger-addon-item__title").allTextContents()).map((t) => clean(t));
  }

  /**
   * Chọn add-on: mode "all" = mọi sản phẩm × mọi gói, số lượng tối đa (xe: 1); "random" = ≥ 1 sản phẩm ngẫu nhiên,
   * mỗi sản phẩm ≥ 1 gói ngẫu nhiên, số lượng ngẫu nhiên 1..tối đa; "none" = không mua. `plan` (nếu có) = chọn đúng như kế hoạch.
   */
  async select(mode: ServiceMode, plan?: AddonPlanItem[]): Promise<AddonResult> {
    const result: AddonResult = { available: [], picks: [], modalSubtotal: 0, errors: [] };
    if (mode === "none" && !plan?.length) return result;
    if (!(await this.isAvailable())) {
      result.errors.push("trang không có mục add-on");
      return result;
    }
    await this.section.first().scrollIntoViewIfNeeded();
    result.available = await this.listProducts();
    let chosen = plan ? [...new Set(plan.map((p) => p.product))] : mode === "all" ? result.available : result.available.filter(() => Math.random() < 0.5);
    if (!plan && mode === "random" && !chosen.length && result.available.length) chosen = [result.available[Math.floor(Math.random() * result.available.length)]];
    for (const product of chosen) {
      try {
        result.picks.push(...(await this.pickProduct(product, mode, plan?.filter((p) => p.product === product))));
        result.modalSubtotal += this.lastSubtotal;
      } catch (e) {
        result.errors.push(`${product}: ${(e as Error).message.split("\n")[0]}`);
        await this.modal.locator(".passenger-addon-modal__cancel").click().catch(() => {});
      }
    }
    return result;
  }

  private lastSubtotal = 0;

  private async pickProduct(product: string, mode: ServiceMode, plan?: AddonPlanItem[]): Promise<AddonPick[]> {
    await this.expandAll();
    const card = this.section.locator(".passenger-addon-item").filter({ has: this.page.locator(".passenger-addon-item__title", { hasText: product }) }).first();
    const type = clean(await card.locator(".passenger-addon-item__type").textContent().catch(() => ""));
    await card.locator(".passenger-addon-item__select").click();
    const modal = this.modal;
    await modal.waitFor({ state: "visible", timeout: 10_000 });
    const rows = modal.locator(".passenger-addon-modal__package");
    const n = await rows.count();
    const infos: { name: string; unitPrice: number; unit: string; max: number; current: number }[] = [];
    for (let i = 0; i < n; i++) {
      const row = rows.nth(i);
      const name = clean(await row.locator("strong").first().textContent());
      const meta = clean(await row.locator(".passenger-addon-modal__package-info span").first().textContent());
      const [pricePart, maxPart = ""] = meta.split("·");
      infos.push({
        name,
        unitPrice: num(pricePart.replace(/\/.*$/, "")),
        unit: (pricePart.match(/\/[^\d]+$/)?.[0] ?? "").trim(),
        max: num(maxPart),
        current: num(clean(await row.locator(".passenger-addon-modal__stepper span").textContent())),
      });
    }
    // Số lượng muốn chọn cho từng gói.
    const want = infos.map((p) => {
      if (plan) return Math.min(plan.find((x) => x.packageName === p.name)?.quantity ?? 0, p.max);
      if (mode === "all") return /xe/.test(p.unit) ? Math.min(1, p.max) : p.max;
      return 0;
    });
    if (!plan && mode === "random") {
      const pickIdx = infos.map((_, i) => i).filter(() => Math.random() < 0.5);
      const idx = pickIdx.length ? pickIdx : [Math.floor(Math.random() * infos.length)];
      for (const i of idx) want[i] = 1 + Math.floor(Math.random() * Math.max(1, infos[i].max));
    }
    for (let i = 0; i < n; i++) {
      const stepper = rows.nth(i).locator(".passenger-addon-modal__stepper button");
      let cur = infos[i].current;
      for (let guard = 0; cur !== want[i] && guard < 20; guard++) {
        const btn = stepper.nth(cur < want[i] ? 1 : 0);
        if (await btn.isDisabled()) break;
        await btn.click();
        cur += cur < want[i] ? 1 : -1;
      }
      infos[i].current = num(clean(await rows.nth(i).locator(".passenger-addon-modal__stepper span").textContent()));
    }
    this.lastSubtotal = num(clean(await modal.locator(".passenger-addon-modal__subtotal strong").textContent().catch(() => "")));
    await modal.locator(".passenger-addon-modal__confirm").click();
    await modal.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {
      throw new Error("popup không đóng sau Xác nhận (chưa chọn gói nào?)");
    });
    return infos
      .filter((p) => p.current > 0)
      .map((p) => ({ product, type, packageName: p.name, unitPrice: p.unitPrice, unit: p.unit, quantity: p.current, max: p.max, amount: p.unitPrice * p.current }));
  }
}

export const describeAddons = (r: AddonResult | undefined) =>
  !r || !r.picks.length ? "không" : r.picks.map((p) => `${p.product} · ${p.packageName} × ${p.quantity} = ${p.amount.toLocaleString("vi-VN")}`).join("; ");
