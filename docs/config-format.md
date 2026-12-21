# 設定檔格式（匯出／匯入 JSON）

「設定 → 匯出 JSON」產生的檔案就是 `%APPDATA%\ARAMPilot\config.json` 的內容，最上層再加四個格式欄位。結構保持扁平，舊版 App 會忽略不認得的欄位，所以新版匯出的檔案在舊版也能匯入。

```jsonc
{
  "format": "arampilot-config",   // 固定值，用來分辨不是別的 JSON
  "schema_version": 1,            // 檔案格式版本
  "app_version": "0.7.1",         // 匯出時的 App 版本，只供參考
  "exported_at": "2026-12-21T01:23:45.000Z",
  "aram_profile": [               // 目前的英雄排序（工作中的排序），陣列順序就是優先序
    { "id": 81, "name": "伊澤瑞爾", "tier": "本命", "flag": "", "elo": 1672, "matches": 5, "secondary_spell": 6 }
  ],
  "mayhem_profile": [ ... ],      // 與 aram_profile 相同（兩個模式共用一份排序）
  "ranking_saves": [ { "id": "rs-…", "name": "tmp", "items": [ ... ] } ],
  "active_ranking_save": "rs-…",
  "aram_settings": { ... }, "mayhem_settings": { ... },
  "mode_model": 3,                // 模式設定的內部版本，舊檔匯入時用來升級
  "...": "其餘開關與數值，欄位名稱同 src/types.ts 的 AppConfig"
}
```

- `tier`：本命／愛角／順手／勉強／封印／未分類；`flag`：`""`、`lock`（不換出）、`give`（隨時可換）、`nograb`（不搶）。
- `elo`／`matches` 是舊版「階層內二選一」累積的權重。現在沒有畫面讀它，但匯入、還原、切換存檔、復原都會原樣保留。
- `ranking_saves`：作用中那份（`active_ranking_save`）的 `items` 永遠等於目前的排序（自動存檔）；其他存檔是上次切走時的排序。舊版的存檔是「手動儲存的快照」，新版第一次讀到、而且和目前排序不同時，會把那份快照另存成一個版本（`ranking-versions\`），不會丟掉。欄位沒變，所以不升 `schema_version`。

## 匯入規則

1. 檢查（`src/importValidation.ts`）：必須是 JSON 物件、至少有一份非空的英雄排序、英雄欄位型別正確。`format` 若存在必須是 `arampilot-config`；`schema_version` 大於本版支援的版本時拒絕，請先更新 App。檢查不過時目前設定完全不變。
2. 匯入前先把目前設定備份到 `backups/`（`import`）。
3. 後端 `normalize_config_json` 依 `mode_model` 等欄位把舊檔升級成目前格式，再整份套用。

沒有 `format`／`schema_version` 的檔案（加入格式欄位以前的匯出、`config.json` 本身、`backups/` 裡的備份）視為第 1 版照常匯入。

## 什麼時候要升 `schema_version`

只有舊版 App 會讀錯的改動才升版（例如欄位改名或意義改變）。新增欄位、移除欄位都不用升版：新增的欄位舊版會忽略，移除的欄位新版讀到也會忽略。升版時同步改 `CONFIG_SCHEMA_VERSION` 並在後端補遷移。
