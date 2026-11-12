# Special Flight Inventory (ISSK / ISSV / ISCH)

Kiểm vé đặc biệt theo doc BE `traveleasy-cms/src/modules/flight/docs/special-flight-inventory.md`.
**Chỉ đọc DB** (Super Admin: `/special-flight-inventory/list`, `/apps/settings/get`) — không tạo/sửa dòng.

| Lệnh | Kiểm gì |
| --- | --- |
| `yarn special-fare` | BE search (client TE) đã **merge** dòng DB chưa; offer có giá trị khớp dòng DB không |
| `yarn special-fare:fe` | FE trang kết quả hiển thị offer đặc biệt **khớp data BE** không (card + drawer hạng vé) |

| `yarn special-fare:vj` / `yarn special-fare:vj:fe` | Như trên, chỉ dòng VJ nội địa (= `--airline VJ --flight-type DOMESTIC`) |

Cờ chung: `--source SERIES,CHARTER` · `--airline VJ` (nhiều hãng `VJ,VN`) · `--flight-type DOMESTIC|INTERNATIONAL` · `--route HAN-SGN` · `--date YYYY-MM-DD` · `--from YYYY-MM-DD --to YYYY-MM-DD` (hoặc `--date A..B`) · `--trip oneway|roundtrip|both` (`--return-days N`, mặc định 3) · `--adt N --chd N --inf N` · `--dry-run` · `--headed`.
Khoảng ngày: search **từng ngày** trong khoảng giao với dòng DB (SKYJOY không bị giới hạn số lượt mẫu); FE tối đa `SPECIAL_FARE_FE_MAX` case (mặc định 10).
Hành trình: special fare **chỉ áp một chiều** (doc §1) → case khứ hồi (id có `KH-<ngày về>`, search `itinerary: 1` + chiều về ngược chặng) PASS khi BE không trả offer ISSK/ISSV/ISCH nào ở cả 2 chiều, FE không hiện "Ưu đãi độc quyền" / "Voucher giảm giá đặc biệt".
Hãng khác không cần sửa code: `yarn special-fare --airline VN --flight-type DOMESTIC`. Bay thẳng là điều kiện BE tự áp (chỉ merge chuyến 1 chặng), không cần cờ.
Báo cáo: `.test-state/special-fare/<thời điểm>/report.html` (BE merge) và `fe-report.html` (FE).

| Xem báo cáo | |
| --- | --- |
| `yarn special-fare:open` | mở báo cáo lần chạy mới nhất (BE hoặc FE) |
| `yarn special-fare:reports` | in danh sách lần chạy (mới nhất = #1) + case FAIL/WARN |
| `yarn special-fare:reports --open` | trang tổng quan: lọc theo chặng/chuyến, BE/FE, copy lệnh chạy lại |
| `yarn special-fare:reports 3` | mở báo cáo #3 |
| `yarn special-fare:reports --find VJ127` | chỉ lần chạy có từ khoá |
| `yarn special-fare:clear` | xoá toàn bộ lịch sử chạy (thư mục `.test-state/special-fare/<thời điểm>`) |
| `yarn special-fare:reports --keep 5` | xoá lịch sử, giữ 5 lần mới nhất |

## BE merge (`special-fare-api.spec.ts`)

Case sinh từ DB: hãng + chặng + ngày bay (SERIES/CHARTER: ngày của dòng; SKYJOY: mẫu trong khoảng ngày). Với mỗi dòng của chặng/ngày:

- **Không được áp dụng** (source tắt / client ngoài `clientIds` / ngoài `activeHours` / không ACTIVE / hết suất / ngoài giờ bán / có em bé…) → search **không** được có offer của dòng (có thì FAIL).
- **Đang bán** → đã merge = PASS; chưa merge:
  - INFO khi đúng logic: ARS không có chuyến bay thẳng khớp số hiệu + giờ bay, hoặc không có hạng Eco;
  - WARN khi ARS có chuyến khớp mà chưa merge (thường do điều kiện giá — **không đối chiếu** giá vendor);
  - FAIL với CHARTER (không phụ thuộc ARS).
- **Offer có trong search** → khớp DB: `flightValue` (`{fareType}|{inventoryId}|{số khách}|…`), chặng, hãng, số hiệu, ngày/giờ bay, `fareType` mọi segment, cờ `excludeFees`/`excludeAutoApplyVoucher`; ISSV/ISCH: giá = `total_price` (base/tax/fee khi cộng đúng); ISCH: `ISCH-{id}`, `fees = []`, `seat = available_slots`, `startTime`, cabin/fare class.

## FE (`special-fare-fe.spec.ts`)

Bắt response `/flights/search/` mà chính trang nhận → mỗi offer đặc biệt kiểm card + drawer, theo FE web-user (uat `5af03bf9`):

- **SKYJOY (ISSK) ghi đè Eco**: response không còn Eco vendor; drawer chỉ 1 hạng Eco; giá = `totalAmount` + markup `fareData.fees`; card có banner "Voucher giảm giá đặc biệt", không badge voucher.
- **SERIES (ISSV) / CHARTER (ISCH) thêm hạng**: drawer có hạng "<cabin> - Ưu đãi độc quyền" giá = `totalAmount` (không markup), **và** hạng vendor cùng cabin vẫn hiện (so cả giá gạch); card hạng đặc biệt không badge voucher.
- Card = giá/khách của hạng rẻ nhất sau khi FE gộp trùng (`cabinClass` + mã ISSV/ISCH). ISCH: card không lỗi NaN/Invalid dù thiếu giờ đến/hành lý.
- Bắt riêng lỗi giá: cộng nhầm markup cho hạng `excludeFees`, hoặc bỏ `feeAdt/feeChd` của dòng ISSV/ISCH (FE mới bỏ `inventory.fee*` với 2 loại này).

URL test **không** gửi `class=economy` (bản FE này lọc hết chuyến khi có tham số đó); cần thì đặt `SPECIAL_FARE_FE_CLASS=economy`.
