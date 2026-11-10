# Giá khách sạn — web vs TMS (chỉ hiển thị)

Tool search khách sạn qua API rồi **tính lại giá đúng như 2 FE đang hiển thị**, in ra từng bước:
giá gốc API → markup theo policy → giá khách thấy. **Không so sánh web với TMS** vì 2 hệ cố ý tính khác nhau.

```bash
yarn hotel:price                                     # 3 điều kiện ngẫu nhiên, 20 KS mỗi điều kiện
yarn hotel:price --hotels 30 --count 5               # 5 điều kiện, 30 KS (giới hạn 1–30)
yarn hotel:price --case H-03,H-09                    # chỉ case trong hotel-price.json
yarn hotel:price --region intl                       # chỉ case quốc tế (dom / intl)
yarn hotel:price --loc "Đà Nẵng" --in +14 --nights 3 --rooms 2 --adt 4
yarn hotel:price --loc "Nha Trang" --chd 2 --ages 5,9
yarn hotel:price --hotel "Grand Plaza" --case H-01 --in 2026-11-14   # 1 khách sạn theo tên
yarn hotel:price --no-detail                         # chỉ list, không mở detail từng KS (nhanh)
```

Kết quả: `.test-state/hotel-price/<thời gian chạy>/`. Thư mục gồm `report.html`, `summary.csv` (mỗi khách sạn 1 dòng), `overview.json` (số liệu cho trang tổng quan) và `raw.json` (response gốc).

```bash
yarn hotel:price:reports                   # in danh sách lần chạy (mới nhất = #1) + tạo trang tổng quan
yarn hotel:price:reports --open            # mở trang tổng quan .test-state/hotel-price/index.html
yarn hotel:price:reports latest            # mở báo cáo mới nhất (hoặc số: 3)
yarn hotel:price:reports --find "Da Nang"  # lọc theo địa điểm / case
```

Mỗi điều kiện có lệnh **chạy lại đúng điều kiện đó** (case, địa điểm, ngày, số đêm, phòng, khách, tuổi trẻ em, số KS), kèm nút Copy. Lệnh này có trong `report.html`, trang tổng quan, console lúc chạy và danh sách `hotel:price:reports`. Ví dụ:

```bash
yarn hotel:price --count 1 --case H-04 --loc "Hội An" --in 2026-11-23 --nights 2 --rooms 1 --adt 2 --chd 1 --ages 6 --hotels 10
```

Giá là giá sống, nên chạy lại có thể ra kết quả khác lần trước. Ngày nhận phòng đã qua thì API không trả khách sạn.

Trang tổng quan: mỗi lần chạy là 1 bảng các điều kiện, gồm địa điểm, ngày, số phòng/khách, số khách sạn, thời gian search, policy web/TMS. Hàng vàng là có cảnh báo (giá list ≠ detail, lỗi detail, cảnh báo policy). Hàng đỏ là lỗi hoặc 0 khách sạn.

## Token

| Hệ | Biến `.env` | Ghi chú |
|---|---|---|
| WEB | `WEB_API_TOKEN` hoặc `WEB_API_CLIENT_ID` / `WEB_API_USERNAME` / `WEB_API_PASSWORD` | dùng chung với tool metasearch |
| TMS | `TMS_API_TOKEN`, hoặc `TMS_API_CLIENT_ID` / `TMS_API_EMAIL` / `TMS_API_PASSWORD` (như trang TMS: `/auth/user/login` → `/apps/settings/resolved` lấy tài khoản API trong settings → `/auth/login` → token search), hoặc `TMS_API_CLIENT_ID` / `TMS_API_USERNAME` / `TMS_API_PASSWORD` (tài khoản dịch vụ: `/auth/login`). Có `TMS_API_EMAIL` thì dùng cách user | client của đối tác TMS, nên `feePolicies` khác web. Lấy token trên tms_user: DevTools → request `hotel/searchHotels` → `authorization`. **Bỏ trống thì dùng chung token WEB/flight**: cùng dữ liệu và policy với web, chỉ khác công thức (report ghi "chung token WEB") |
| URL WEB | `HOTEL_API_URL` (mặc định `WEB_API_URL`, rồi `https://api-dev.triphubs.vn`) | gọi `{url}/hotel/...` |
| URL TMS | `TMS_API_URL` (mặc định URL web) · `TMS_AUTH_URL` (mặc định `TMS_API_URL`) | API hotel: `{TMS_API_URL}/hotel/...` (như `NEXT_PUBLIC_API_BASE` của tms_user). Đăng nhập lấy token: `POST {TMS_AUTH_URL}/auth/user/login` hoặc `/auth/login` (theo biến ở trên) |
| Super admin | `SUPER_ADMIN_TOKEN` hoặc `SUPER_ADMIN_CLIENT_ID` / `SUPER_ADMIN_EMAIL` / `SUPER_ADMIN_PASSWORD` (đăng nhập user: `POST {SUPER_ADMIN_AUTH_URL}/auth/user/login`, dùng thẳng token user) · URL `SUPER_ADMIN_API_URL` / `SUPER_ADMIN_AUTH_URL` (mặc định URL hotel) | đọc phí hệ thống (dưới). Bỏ trống thì bỏ qua phần so phí |
| Secret priceToken | `HOTEL_PRICE_TOKEN_SECRET` | chỉ khi server CMS đặt secret bằng env thay vì trên dòng phí |
| Root | `ROOT_API_TOKEN` hoặc `ROOT_API_CLIENT_ID` / `ROOT_API_EMAIL` / `ROOT_API_PASSWORD` (như TMS: `/auth/user/login` → `/apps/settings/resolved` → `/auth/login` → token search) · URL `ROOT_API_URL` / `ROOT_AUTH_URL` (mặc định URL hotel) | token **không** có dòng phí system → giá NCC thô làm mốc so 3 lớp. Bỏ trống thì không so với root |

## Phí hệ thống (CMS `main`)

CMS cộng phí system HOTEL vào giá trước khi trả cho đối tác (`traveleasy-cms` `src/modules/hotel/hotel.service.ts`):

- Phí nằm trong các policy HOTEL ACTIVE của clientId `system`. Mỗi dòng feeConfig có `clientId` đối tác; search chỉ cộng dòng khớp clientId của token và `isActive !== false`. Các dòng cộng dồn theo thứ tự (PERCENT tính trên giá đã cộng dòng trước), kẹp `minFee`/`maxFee`, làm tròn theo `roundUp`/`roundDown`. FIXED/min/max của `PER_BOOKING` chia cho phòng × đêm, `PER_ROOM` chia cho đêm.
- Phí tính 1 lần / hạng phòng trên `rate.exclusive` của NCC rồi cộng vào cả exclusive lẫn inclusive của `rate`, `perRoomPerNightRate`, `dailyRate`, `totalPayment`. Mỗi phòng có `priceToken` (AES-256-GCM, khoá = sha256(secret)) chứa giá NCC `orig` (= rate.inclusive) và `fee` (1 phòng 1 đêm). Không có secret ở đâu thì CMS **không cộng** phí.
- List không có priceToken → không lấy lại được giá NCC, tool chỉ kiểm ở detail.

Mỗi hệ (WEB / TMS) ở detail có khối **Phí hệ thống** (và cột "Phí hệ thống" ở bảng lựa chọn phòng, `summary.csv`):

1. **FE**: giá web/TMS tính bằng công thức FE trên giá BE trả (như trên, không theo BE).
2. **BE, token đối tác**: giá trong response đã gồm phí system + `feePolicies` riêng của đối tác.
3. **BE, token super admin**: đọc dòng phí system của đúng clientId (lấy từ priceToken, không có thì từ JWT), giải mã priceToken bằng `priceTokenSecret` → giá NCC → tool tự tính lại phí → so với `fee` trong token và `rate.inclusive` BE trả. Rồi áp công thức FE lên (giá NCC + phí tính lại) → so với giá FE ở bước 1.

| Trạng thái | Ý nghĩa |
|---|---|
| `KHỚP` | phí token = phí tính lại, giá BE = NCC + phí, giá FE 2 cách bằng nhau |
| `LỆCH` | 1 trong các so sánh trên khác, hoặc có dòng phí đang bật mà phòng không có priceToken, hoặc không giải mã được |
| `KHÔNG ÁP` | đối tác không có dòng phí system đang bật (hoặc không có secret nên CMS bỏ phí) |
| `THIẾU DỮ LIỆU` | thiếu token super admin / secret nên không tính lại được |

### So 3 lớp với root (list + detail)

Có `ROOT_API_TOKEN` thì tool search root **cùng lúc** với đối tác (list, rồi detail từng khách sạn bằng searchId của root), ghép phòng theo `blockId` (ổn định giữa các lần gọi; không có thì `roomId + ratePlanId + paymentModel`):

1. **BE system**: kỳ vọng = root + phí system tính từ feeConfig của đúng clientId đối tác (list: trên `basePrice`, phòng × đêm theo request; detail: trên `rate.exclusive`, phòng × đêm suy từ response như CMS).
2. **BE đối tác**: so kỳ vọng với giá BE trả — list `basePrice` + `setTotalPrice`; detail `rate.inclusive`, `perRoomPerNightRate.exclusive`, `totalPayment`.
3. **FE**: giá FE tính trên giá đối tác ↔ trên giá kỳ vọng (list, giá/đêm, tổng) → lệch là FE nhận dữ liệu mâu thuẫn.

Khối "List / Detail so với root + phí system" ở mỗi hệ, cột "Root + phí" ở bảng phòng, 4 cột `*Root*Status` ở `summary.csv`. Root và đối tác là 2 lần search NCC riêng nên giá sống có thể đổi giữa 2 lần gọi: ở detail, nếu có secret thì tool so `priceToken.orig` với root và ghi "giá NCC đổi giữa 2 lần gọi"; ở list không phân biệt được, note ghi "có thể do giá sống". Token root mà có dòng phí system / priceToken thì tool cảnh báo (không phải giá gốc).

`raw.json` ghi dòng phí system **không kèm** `priceTokenSecret`; có thêm `rootRecord`, `rootDetail`.

## Dữ liệu API (đã đối chiếu list với detail)

- **List** (`POST /hotel/searchHotels`):
  - `basePrice` = **exclusive** /phòng/đêm của phòng rẻ nhất.
  - `taxAndServiceFree` = tax + fees.
  - `setTotalPrice` = inclusive.
  - `promotionDetails.savingAmount` = tiền khuyến mãi.
  - Không có `costPerNight`.
- **Detail** (`GET /hotel/search/detail/{hotelId}/{searchId}`): mỗi phòng có `perRoomPerNightRate {exclusive, tax, fees, inclusive}`.
- Giá là giá sống: phòng rẻ nhất ở detail có thể khác `basePrice` của list (lần thử đầu: 9/46 khách sạn). Report gắn ⚠ "Giá gốc list ≠ phòng rẻ nhất ở detail".
- **feePolicies**: CMS trả **mọi** policy HOTEL + PAYMENT_GATEWAY đang ACTIVE của client, chưa match điều kiện. FE tự chọn policy.

## Công thức

Công thức TMS theo nhánh `dev` của tms_user (commit 28/10 và 01/11/2026); WEB theo `main` của traveleasy-web-user.

**Chọn policy:**
- Cả 2: chỉ xét policy HOTEL + ACTIVE, có feeConfig không phải `ORIGINAL_CANCELLATION_FEE`; `priority` cao nhất, bằng nhau thì lấy cái đứng trước.
- WEB: **bỏ qua điều kiện** (nội địa/quốc tế, ngày hiệu lực…) và **không đổi currency**. Report cảnh báo ⚠ khi gặp.
- TMS: lấy policy đầu tiên **khớp điều kiện**: trong ngày hiệu lực (`startDate`/`endDate`) và `locationTypes` khớp khách sạn (countryId 38 = DOMESTIC, khác = INTERNATIONAL). Không có countryId thì policy giới hạn nội địa/quốc tế bị bỏ qua. List lấy countryId của bản ghi search (API hiện không trả), detail lấy countryId của response detail, nên 1 khách sạn có thể ra policy khác nhau giữa list và detail (report ghi ⚠). Config khác VND bị bỏ.

R = số phòng, N = số đêm. Mỗi feeConfig:

| calculationMethod | WEB | TMS |
|---|---|---|
| `PER_BOOKING` | PERCENT: % × base cả đơn · FIXED: amount × 1 | giống web |
| `PER_ROOM` | % × base · FIXED × R | giống web |
| `PER_ROOM_NIGHT` | % × base · FIXED × R×N | giống web |
| `BASE_PRICE` | như PER_BOOKING (FIXED × 1) | % trên **exclusive** · FIXED × R×N |
| `minFee` / `maxFee` | bỏ qua | kẹp tổng phí của config (sau khi nhân R×N); 0 = không giới hạn |

| Màn | WEB (traveleasy-web-user) | TMS (tms_user) |
|---|---|---|
| **List** | `basePrice×R×N + markup` → ÷ R×N (**không** cộng `taxAndServiceFree`, dù web ghi "giá đã gồm thuế phí") | giống web (base = `basePrice`). Giá gạch = giá + `savingAmount` |
| **Detail /đêm** | markup trên **exclusive** + tax + fees | inclusive + markup; phí % tính trên **exclusive** → cùng kết quả với web (trừ `BASE_PRICE` FIXED và minFee/maxFee) |
| **Đặt phòng** | tổng = giá/đêm × N × R. Dòng "Thuế và phí" = tax + fees + markup. `serviceAmount` = markup. `feeAmount` = fees×N×R. Base voucher = exclusive×N×R | tổng = inclusive×R×N + markup (chưa có voucher) |

Ví dụ (Đà Nẵng, 2 phòng × 2 đêm, policy 12% PER_BOOKING):

```
WEB list   7.493.448 (basePrice) × 4 = 29.973.792 + 3.596.855 (12%) ÷ 4 = 8.392.662/đêm
WEB detail 8.392.662 (exclusive sau markup) + 646.520 (tax) + 357.602 (fees) = 9.396.784/đêm
TMS detail 8.497.570 (inclusive) × 4 = 33.990.280 + 3.596.855 (12% × exclusive 29.973.792) ÷ 4 = 9.396.784/đêm
```

## Case (hotel-price.json)

`H-01` … `H-10`: số phòng / người lớn / trẻ em (tuổi), số đêm `[min, max]`, ngày nhận phòng = hôm nay + `daysAhead [min, max]`, `region` (`domestic` mặc định / `international`). Địa điểm chọn ngẫu nhiên trong `locations`. Tool tìm địa điểm qua `GET /hotel/location/search`, ưu tiên CITY → AREA → COUNTRY và bỏ kết quả là 1 khách sạn lẻ. Địa điểm phải đúng tên trên hệ (VD `Phu Quoc Island`, không phải `Phú Quốc`).

`--hotel` tìm khách sạn lẻ qua cùng API rồi search với `searchType: HOTEL` như web, mặc định 1 điều kiện. Khách sạn phải có đủ mọi từ trong tên (không phân biệt dấu); không có thì báo lỗi kèm gợi ý, không tính giá khách sạn khác. Khớp nhiều khách sạn thì tool chọn tên ngắn nhất và in các tên còn lại. Số phòng/khách/đêm vẫn lấy từ template, nên cần chỉ định `--case` hoặc `--rooms --adt --chd --nights`.

## File

| File | Vai trò |
|---|---|
| `tests/hotel-price/hotel-price.spec.ts` | Chạy điều kiện, gọi API, ghép web/TMS theo hotelId |
| `tests/hotel-price/hotel-price.json` | Cấu hình: số KS, case, địa điểm, timeout |
| `tests/helpers/hotelPricing.ts` | Công thức web + TMS, trả từng bước tính |
| `tests/helpers/hotelApiClient.ts` | Gọi location search / searchHotels / detail |
| `tests/helpers/hotelPriceReport.ts` | `report.html`, `summary.csv` |
| `scripts/hotel-price.js` | Đổi cờ dòng lệnh thành biến `HOTEL_*` rồi chạy Playwright |
