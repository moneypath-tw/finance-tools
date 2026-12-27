# fintools（錢路）專案規則

全域規則見 `C:\Users\User\.claude\CLAUDE.md`，本檔只放本專案特有的事。

## 是什麼
個人理財試算工具：純前端靜態網頁，無後端。說明見 `README.md`。

## 規則
- 公開 repo（`moneypath-tw/finance-tools`），線上版在 `moneypath-tw.github.io/finance-tools`。該 org 是專用隔離 origin，org 內不要放其他 Pages。
- 不得提交真實個人財務資料；範例資料只放 `sample-data/`，檢查腳本 `scripts/check-no-real-data.sh`。
- 使用者資料只存在瀏覽器本機，不上傳。
- 離線驗證：`PROJECT_PROFILE.yaml` 的 `offline_check`（`npm test` 加上述腳本）。
- 資安：`SECURITY.md`；驗證流程：`.claude/skills/verify/SKILL.md`；進度：`progress/`。
