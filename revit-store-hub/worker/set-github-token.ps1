# Nạp token GitHub (đang nằm trong clipboard) vào Cloudflare Worker mà không cần dán tay.
# Cách dùng: copy token trên GitHub (nút copy), rồi chạy:  .\worker\set-github-token.ps1
$token = (Get-Clipboard -Raw)
if ($null -eq $token) { $token = '' }
$token = $token.Trim()

if (-not $token.StartsWith('github_pat_')) {
    Write-Host 'Clipboard KHONG chua token (phai bat dau bang github_pat_). Hay bam nut copy tren GitHub roi chay lai.' -ForegroundColor Red
    exit 1
}
if ($token.Length -lt 80) {
    Write-Host ("Token trong clipboard chi co " + $token.Length + " ky tu - bi THIEU (token day du khoang 93 ky tu). Hay bam NUT COPY (bieu tuong 2 o vuong) ben phai o token tren GitHub, khong boi den." ) -ForegroundColor Red
    exit 1
}
if ($token -match '\s') {
    Write-Host 'Token trong clipboard co khoang trang/xuong dong - hay copy lai bang nut copy.' -ForegroundColor Red
    exit 1
}

Write-Host ("Da doc token tu clipboard (" + $token.Length + " ky tu). Dang nap vao Worker...") -ForegroundColor Cyan
$token | npx -y wrangler@4 secret put GITHUB_TOKEN

# Xoa token khoi clipboard sau khi dung
Set-Clipboard -Value ' '
Write-Host 'Da xoa token khoi clipboard.' -ForegroundColor Green
