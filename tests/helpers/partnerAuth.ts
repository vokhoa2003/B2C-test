import { APIRequestContext } from "@playwright/test";

/**
 * Đăng nhập như tms_user (src/lib/api/partner-settings.ts, service-auth.ts, app/api/flight-service-auth):
 *   1. POST /auth/user/login (clientId + email + password)          → token user
 *   2. POST /apps/settings/resolved { clientId, appType: "tms" }     → settings có tài khoản API của đối tác
 *   3. POST /auth/login (clientId + username + password từ settings) → token dịch vụ — token TMS dùng để search
 * Không log / không trả tài khoản trong settings.
 */

const CLIENT_ID_CLAIMS = ["clientId", "client_id", "companyCode", "company_code"] as const;
/** Chỗ tms_user tìm tài khoản API trong settings (extractPartnerFlightCredentials), theo thứ tự. */
const NESTED_KEYS = ["flight", "flightApi", "api", "apiAuth", "authen", "serviceAuth"] as const;

type Rec = Record<string, unknown>;
const asRecord = (v: unknown): Rec | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null);
const pick = (source: Rec | null, ...keys: string[]) => {
  for (const key of keys) {
    const v = source?.[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
};

/** extractClientIdFromJwt của tms_user (không xác thực chữ ký). */
export function jwtClientIdTms(token: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    for (const key of CLIENT_ID_CLAIMS) {
      if (typeof payload?.[key] === "string" && payload[key].trim()) return payload[key].trim();
    }
  } catch {
    // token không phải JWT
  }
  return undefined;
}

/** Bước 1: POST {url}/auth/user/login, form clientId + email + password (như trang đăng nhập). */
export async function loginUserApi(request: APIRequestContext, baseUrl: string, credentials: { clientId: string; email: string; password: string }): Promise<string> {
  const res = await request.post(`${baseUrl}/auth/user/login`, { form: credentials, headers: { accept: "application/json" } });
  const data = await res.json().catch(() => ({}));
  const accessToken = String(data?.accessToken ?? "").trim();
  if (!accessToken) throw new Error(`/auth/user/login (HTTP ${res.status()}): ${data?.message ?? JSON.stringify(data).slice(0, 200)}`);
  return accessToken;
}

/**
 * Bước 2 + 3: từ token user lấy token dịch vụ của đối tác. `clientIdHint` = clientId lúc đăng nhập (tms_user gửi
 * header X-TMS-Client-Id); không có thì lấy trong JWT.
 */
export async function resolvePartnerServiceToken(
  request: APIRequestContext,
  baseUrl: string,
  userToken: string,
  clientIdHint?: string,
  appType = "tms"
): Promise<{ token: string; clientId: string }> {
  const clientId = clientIdHint?.trim() || jwtClientIdTms(userToken);
  if (!clientId) throw new Error("không xác định được clientId từ đăng nhập / JWT");

  const settingsRes = await request.post(`${baseUrl}/apps/settings/resolved`, {
    data: { clientId, appType },
    headers: { Authorization: `Bearer ${userToken}`, accept: "application/json" },
  });
  const settingsJson = await settingsRes.json().catch(() => ({}));
  if (!settingsRes.ok() || typeof settingsJson?.errorCode === "number") {
    throw new Error(`/apps/settings/resolved (HTTP ${settingsRes.status()}): ${settingsJson?.message ?? "lỗi"}`);
  }
  const settings = asRecord(settingsJson?.settings) ?? {};
  const nested = NESTED_KEYS.map((k) => asRecord(settings[k])).find(Boolean) ?? settings;
  const serviceClientId = pick(nested, "clientId", "apiClientId", "partnerId") || clientId || String(settingsJson?.clientId ?? "").trim();
  const username = pick(nested, "username", "user", "apiUser", "apiUsername");
  const password = pick(nested, "password", "pass", "apiPass", "apiPassword");
  if (!serviceClientId || !username || !password) {
    throw new Error(`settings của ${clientId} (appType ${appType}) không có tài khoản API (settings.${NESTED_KEYS.join(" / settings.")})`);
  }

  const loginRes = await request.post(`${baseUrl}/auth/login`, {
    data: { clientId: serviceClientId, username, password },
    headers: { accept: "application/json" },
  });
  const loginJson = await loginRes.json().catch(() => ({}));
  const token = String(loginJson?.accessToken ?? "").trim();
  if (!loginRes.ok() || typeof loginJson?.errorCode === "number" || !token) {
    throw new Error(`/auth/login bằng tài khoản API trong settings của ${clientId} (HTTP ${loginRes.status()}): ${loginJson?.message ?? "không có accessToken"}`);
  }
  return { token, clientId: serviceClientId };
}
