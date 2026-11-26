# Special Flight Inventory (ISSK / ISSV / ISCH)

Kiểm vé đặc biệt theo doc BE `traveleasy-cms/src/modules/flight/docs/special-flight-inventory.md`.
**Chỉ đọc DB** (Super Admin: `/special-flight-inventory/list`, `/apps/settings/get`) — không tạo/sửa dòng.

Mỗi lượt search (hãng + chặng + ngày + khách) chạy 3 bước, ra **1 `report.html` có 3 tab**. Gốc so sánh là
**số hiệu chuyến + ngày** (mỗi ngày 1 số hiệu = 1 chuyến); thông tin khác nhau giữa DB / API / Meta / FE được bắt theo số hiệu đó.

| Tab | Kiểm gì |
| --- | --- |
| **API ↔ DB** | Search TE web → dòng DB merge đúng điều kiện, đúng giá, đúng giờ chưa |
| **Meta ↔ API** | Search metasearch (tài khoản `META_*`) cùng điều kiện → offer đặc biệt cùng `flightValue`, cùng giá, không voucher |
| **FE hiển thị** | Trang kết quả web → có card chuyến, giá card / drawer đúng giá BE |

## Lệnh

| Lệnh | |
| --- | --- |
| `yarn special-fare` | cả 3 bước, mọi loại vé |
| `yarn special-fare:api` | bỏ FE (`--no-fe`) — nhanh, chỉ API ↔ DB + Meta |
| `yarn special-fare:vj` / `yarn special-fare:vj:api` | chỉ VJ nội địa |
| `yarn special-fare:open` | mở báo cáo mới nhất |
| `yarn special-fare:reports [--open]` | danh sách lần chạy / trang tổng quan |
| `yarn special-fare:clear` · `yarn special-fare:reports --keep 5` | xoá lịch sử chạy |

Cờ: `--source SKYJOY,SERIES,CHARTER` (mặc định tất cả) · `--route HAN-SGN` · `--date YYYY-MM-DD|today|tomorrow|+N` ·
`--from A --to B` (hoặc `--date A..B`) · `--trip oneway|roundtrip|both` (`--return-days N`) · `--adt N --chd N --inf N` ·
`--airline VJ` · `--flight-type DOMESTIC` · `--no-meta` · `--no-fe` · `--dry-run` · `--headed`.

Ví dụ: `yarn special-fare --route SGN-HAN --date tomorrow --source SERIES`.

## Điều kiện mặc định — `special-fare.json`

Sửa file này thay vì gõ cờ (cờ dòng lệnh vẫn ghi đè):

- `paxVariants`, `clientId`, `maxCases`, `searchTimeoutMs`.
- `skyjoy`: SkyJoy phủ rất nhiều chặng × ngày nên **giới hạn số lượt search riêng cho SkyJoy**:
  `maxSearches` (cả lần chạy), `maxRoutesPerDay`, `daysAhead` + `maxDays` (khi không truyền ngày), `preferRoutes` (chọn trước).
  Chặng/ngày đã có lượt SERIES/CHARTER thì SkyJoy kiểm kèm, không tính vào giới hạn. Có `--route` thì bỏ giới hạn.
- `meta.enabled`, `fe.enabled` / `fe.maxCases` / `fe.perSource` (FE chỉ mở các lượt có offer đặc biệt).

## API ↔ DB — luật theo loại vé

| | SERIES → ISSV | SKYJOY → ISSK | CHARTER → ISCH |
| --- | --- | --- | --- |
| Khớp chuyến | số hiệu + ngày (+ giờ nếu dòng đặt) | như SERIES, chuyến VJ bay thẳng | số hiệu + giờ của dòng |
| Điều kiện | giá kho × khách + discount **<** Eco API rẻ nhất (gồm markup, trước voucher) | như SERIES nhưng so với inventory API rẻ nhất **mọi hạng**; phí + thuế phải chứa đủ discount | không có — luôn tạo |
| Kết quả | **thêm** hạng ISSV, giá = giá kho (không markup, không voucher) | **thêm** hạng ISSK (Economy), giá = API rẻ nhất − discount, markup vẫn cộng | **thêm** fareData `ISCH-{id}`, giá = giá kho |

- Đủ điều kiện mà không có offer → **FAIL** (SERIES, CHARTER). SkyJoy cần thêm SkyJoy live còn chỗ (test không gọi được):
  lượt đã có ISSK khác → INFO; cả lượt không có ISSK nào → **WARN**.
- Không đủ điều kiện mà vẫn có offer → **FAIL**.
- Dòng DB có số hiệu nhưng API không có chuyến, hoặc **lệch giờ bay** (DB 10:00, API 13:00) → **LỆCH TT** (nền **tím**, tách khỏi lệch giá).
- Có offer dù giá kho + discount ≥ giá API → **FAIL — lỗi nghiệp vụ**.
- Meta ↔ API lệch giá → **WARN**.

### SERIES — giá gốc và markup đề xuất (`special-fare.json → series`)

Giá DB = **giá gốc + markup**. Đặt `markupPerPax` (markup / khách đang cộng) → report tính giá gốc = giá DB − markup và
**markup đề xuất** (ô **hồng**) = mức cao nhất mà giá gốc + markup + discount **<** Eco API, làm tròn xuống theo `markupStep`
(mặc định 10.000). VD giá gốc 1.350.000, discount 200.000, Eco API 1.821.981 → markup tối đa 271.980 → đề xuất 270.000
(markup đang đặt 400.000 → giảm 130.000 để còn bán). Không có markup nào thoả → ghi "giá gốc + discount ≥ API".
- Offer có trong API → kiểm `flightValue` (format `{leg}{số hiệu}{fareType}{đi}{đến}{yyyyMMdd}{HHmm}{khách}{inventoryId}`),
  giá từng loại khách, cờ `excludeFees` / `excludeAutoApplyVoucher`, `fareBasis`, cabin; ISCH: `fees = []`, `seat = available_slots`, `startTime`.
- Khứ hồi / có em bé → không được có offer nào.

## Meta ↔ API

Meta giữ **1 item rẻ nhất mỗi hạng** cho mỗi chuyến; giá item = inventory + markup − voucher ước tính.
TE có offer → meta có item cùng `flightValue`, giá = giá TE cả đoàn, không voucher (PASS); meta giữ offer khác rẻ hơn cùng
hạng → PASS (đúng chiến lược); thiếu → FAIL. Meta có offer đặc biệt mà TE không có → WARN.

## FE

Card = giá/khách của hạng rẻ nhất sau khi FE gộp trùng (`cabinClass` + mã ISSV/ISCH); hạng đặc biệt trong drawer đúng giá;
hạng vendor cùng cabin vẫn hiện; không badge voucher; ISSK có banner "Voucher giảm giá đặc biệt". URL test **không** gửi
`class=economy` (FE lọc hết chuyến khi có tham số đó).
