# Claude-Mem development

@AGENTS.md

Before changing capture, retries, or recovery, follow the canonical
[observer lifecycle contract](docs/architecture/observer-lifecycle.md).

## 本機 fork 的外掛建置

- 跨版本時先執行 `npm run build`，再用 `node scripts/stage-fork-plugin.mjs <新目錄>` 產生本機套件。暫存套件停用 Claude Code 的 `PreToolUse` 掛鉤，只公開 `mem-search` skill，並保留新版 worker 用到的附屬腳本與檔案。
- 同一版本只改 worker 時，可把新建置的 `plugin/scripts/worker-service.cjs` 和 `.map` 同步到該版本的 cache，檢查後再重啟。跨版本要使用對應版本的外掛目錄與完整套件。
- 部署與資料庫遷移前先備份外掛、設定及 SQLite 資料庫。舊 worker 可能無法開啟經新版遷移的資料庫，回退時應恢復遷移前的快照。
