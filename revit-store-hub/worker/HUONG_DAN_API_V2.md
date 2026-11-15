# Hướng dẫn triển khai API v2 (bảo mật dữ liệu giấy phép)

Sau bản cập nhật này, **không chương trình nào giữ token GitHub nữa**. Website, MyWork và add-in Revit
đều gọi Cloudflare Worker; chỉ Worker giữ token (dạng secret) và kiểm tra quyền.

```
Website / MyWork / Add-in Revit  ──►  Cloudflare Worker (API v2)  ──►  GitHub
                                       • giữ token (secret)            • sonbigcar/license      (công khai: website, sản phẩm)
                                       • kiểm tra đăng nhập/quyền      • sonbigcar/license-data (RIÊNG TƯ: giấy phép, tài khoản, đơn hàng)
```

Làm lần lượt các bước dưới đây. Khi chưa xong bước 6, website vẫn chưa ghi được dữ liệu (giống hiện tại).

---

## 1. Tạo repo riêng tư cho dữ liệu

GitHub → **New repository** → tên `license-data` → chọn **Private** → Create.

## 2. Chép kho giấy phép sang repo riêng tư

1. Mở repo cũ `sonbigcar/license` → file `revit-store-hub/data/licenses_vault.json` → nút **Download raw file**.
   (Nếu muốn lấy lại license bị mất trước đây: bấm **History** của file này, chọn bản cũ còn đủ dữ liệu.)
2. Trong repo `license-data`: **Add file → Upload files**, tạo đúng thư mục `revit-store-hub/data/` và tải file lên.
   Đường dẫn cuối cùng phải là: `revit-store-hub/data/licenses_vault.json`.
3. Làm tương tự với `trials_vault.json` và `mywork_hub_data.json` nếu bạn còn dùng.

## 3. Chuyển tài khoản / đơn hàng (Issues) sang repo riêng tư

Tài khoản và đơn hàng đang nằm trong Issues của repo **công khai** (ai cũng đọc được, kèm mật khẩu cũ).
Cần GitHub CLI (`gh`), đăng nhập bằng `gh auth login`, rồi chạy trong Git Bash:

```bash
gh issue list --repo sonbigcar/license --state all --limit 1000 --json number,title \
  --jq '.[] | select(.title | test("^\\[(ACCOUNT|ORDER|CUSTOM REQUEST)")) | .number' \
  | while read n; do gh issue transfer "$n" sonbigcar/license-data --repo sonbigcar/license; sleep 1; done
```

Issue được chuyển giữ nguyên nội dung. Mật khẩu cũ (chữ thường) sẽ tự được băm lại khi khách đăng nhập lần đầu.

## 4. Tạo token GitHub MỚI (giới hạn quyền)

GitHub → Settings → Developer settings → **Fine-grained tokens** → Generate new token:

- **Expiration:** 90 ngày (nhớ gia hạn)
- **Repository access:** *Only select repositories* → `license` và `license-data`
- **Permissions → Repository:** `Contents: Read and write`, `Issues: Read and write` (Metadata tự bật)

Sao chép token — **không dán vào bất kỳ file code nào**.

## 5. Cấu hình và triển khai Worker

Trong thư mục `E:\new\revit-store-hub` (đăng nhập Cloudflare bằng `npx wrangler login` nếu chưa):

```bash
npx wrangler secret put GITHUB_TOKEN
```

```bash
npx wrangler secret put ADMIN_PASSWORD
```

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

```bash
npx wrangler secret put SESSION_SECRET
```

(Lệnh thứ 3 tạo chuỗi ngẫu nhiên — dán chuỗi đó khi lệnh thứ 4 hỏi.)
Kiểm tra `wrangler.toml`: `SITE_REPO`, `DATA_REPO`, `ADMIN_USERNAMES`, `ALLOWED_ORIGINS`. Sau đó:

```bash
npx wrangler deploy
```

Mở `https://revit-store-api.revit-store-hub.workers.dev/api/v2/health` — phải thấy
`"github":true,"admin":true,"session":true,"dataRepo":true`.

## 6. Cập nhật website và xóa file công khai

1. Đưa các file đã sửa lên repo website: `js/data.js`, `js/auth.js`, `js/admin.js`, `js/license.js`.
2. **Xóa khỏi repo công khai** (chúng chứa toàn bộ mã key / dữ liệu nội bộ):
   - `revit-store-hub/data/licenses_vault.json`
   - `data/licenses_vault.json` (nếu có)
   - `revit-store-hub/data/trials_vault.json`, `revit-store-hub/data/mywork_hub_data.json`
3. Đăng nhập trang admin bằng mật khẩu mới (`ADMIN_PASSWORD`). Các thay đổi đang chờ trong trình duyệt admin sẽ tự đẩy lên.

## 7. Phát hành MyWork và add-in Revit mới

- **MyWork:** `E:\new\TASK APP` → chạy `package_app.bat` → gửi bản mới cho người dùng.
- **Add-in Revit:** mở `E:\new\son.doan\son.doan.csproj` → Build → chạy `deploy_2025.ps1` / gửi DLL mới.

Bản cũ vẫn chạy được với máy đã kích hoạt (chế độ offline), nhưng **không kích hoạt máy mới** và
**không nhận lệnh khóa** cho tới khi cập nhật.

---

## Thay đổi về quyền

| Thao tác | Ai được làm |
|---|---|
| Xem sản phẩm, đăng ký tài khoản, đặt đơn | Mọi người |
| Xem đơn hàng / tài khoản của mình, báo đã chuyển khoản, hủy đơn chờ | Khách đã đăng nhập |
| Duyệt đơn (đánh dấu đã thanh toán), sửa sản phẩm / ngân hàng, quản lý license | Chỉ Admin |
| Kích hoạt / gỡ máy, đăng nhập MyWork bằng key | Người có key (máy chủ kiểm tra giới hạn, khóa, hạn dùng) |
| Gỡ / khóa tài khoản trong key từ MyWork | Người có key |
| Tăng giới hạn, đổi module, khóa cả key | Chỉ Admin (trên website) |

## Lưu ý còn lại

- Lịch sử git của repo công khai **vẫn còn** các bản `licenses_vault.json` cũ (mã key) và mật khẩu cũ.
  Nên đổi các key quan trọng và nhắc khách đổi mật khẩu.
- Phiên đăng nhập admin hết hạn sau 12 giờ — khi thanh thông báo báo lỗi đồng bộ, hãy đăng nhập lại.
- Token GitHub mới hết hạn sau 90 ngày: tạo token mới rồi chạy lại `npx wrangler secret put GITHUB_TOKEN`.
