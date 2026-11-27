import type { PassengerInput, PassengerType } from "../pages/flight/PassengerFormPage";

/**
 * Kế hoạch mua dịch vụ (hành lý / ghế) theo TỪNG KHÁCH × TỪNG CHẶNG.
 *   - all    : mọi khách được mua (người lớn + trẻ em) × mọi chặng (mặc định);
 *   - random : mỗi cặp khách × chặng tung đồng xu (luôn ≥ 1 cặp) — VD khứ hồi 5 khách: A chiều đi, B chiều đi,
 *              C chiều về, B chiều về, E cả 2 chiều;
 *   - none   : không mua.
 * Em bé (INFANT) không được mua hành lý / ghế (FE uat: isPassengerEligibleForAddons) → luôn bị loại.
 */

export type ServiceMode = "all" | "random" | "none";
export const SERVICE_MODES: ServiceMode[] = ["all", "random", "none"];
export type LegIndex = 0 | 1;
export type PlanEntry = { paxIndex: number; name: string; type: PassengerType; leg: LegIndex };

export const legLabel = (leg: LegIndex) => (leg === 0 ? "chiều đi" : "chiều về");
export const paxFullName = (p: PassengerInput) => `${p.lastName} ${p.firstName}`.trim().toUpperCase();

export function buildServicePlan(passengers: { type: PassengerType; input: PassengerInput }[], legCount: 1 | 2, mode: ServiceMode): PlanEntry[] {
  const all: PlanEntry[] = [];
  passengers.forEach((p, paxIndex) => {
    if (p.type === "INFANT") return;
    for (let leg = 0; leg < legCount; leg++) all.push({ paxIndex, name: paxFullName(p.input), type: p.type, leg: leg as LegIndex });
  });
  if (mode === "none" || !all.length) return [];
  if (mode === "all") return all;
  const picked = all.filter(() => Math.random() < 0.5);
  return picked.length ? picked : [all[Math.floor(Math.random() * all.length)]];
}

/** "VU TUAN ANH 2 chiều · BUI GIA HUY chiều đi · …" */
export function describePlan(plan: PlanEntry[], legCount: 1 | 2): string {
  if (!plan.length) return "không mua";
  const byPax = new Map<string, LegIndex[]>();
  for (const e of plan) byPax.set(e.name, [...(byPax.get(e.name) ?? []), e.leg]);
  return [...byPax].map(([name, legs]) => `${name} ${legCount === 2 && legs.length === 2 ? "2 chiều" : legs.map(legLabel).join(" + ")}`).join(" · ");
}
