# ARAMPilot

《英雄聯盟》ARAM 與 ARAM: Mayhem 的選角助手（Windows）。只用客戶端在本機開放的官方 API，不讀遊戲記憶體、不模擬按鍵。

*A Windows champ-select assistant for League of Legends ARAM and ARAM: Mayhem. It only talks to the client's local API: no memory reading, no input simulation. The interface is in Traditional Chinese only.*

![英雄排序畫面](docs/screenshot-hero.png)

## 它會幫你做什麼

- 配對成功時自動接受。
- 開局標出英雄卡裡你最想玩的那隻，按一下就選；也可以打開自動選卡（預設關閉）。
- 板凳出現你更想玩的英雄時標出來，按一下就換；也可以打開自動搶板凳（預設關閉）。
- 隊友換角時依你的規則建議同意或拒絕，換完可以一鍵發一句話。
- 選角時的決定預設都由你按：App 只給建議。自動選卡和自動搶板凳要你自己打開才會動作。
- 自動帶召喚師技能，記住每隻英雄的副技能。
- 遊戲中到時間提醒你投降。
- 用分級、拖曳、閃卡和二分法排出你的英雄優先序；改了自動存檔、可以復原，也可以存好幾份排序切換。

## 安全嗎？

- 選角階段只透過客戶端在本機開放的 LCU API（`127.0.0.1`）讀取狀態、送出接受／選角／換角請求。遊戲中只讀本機 Live Client Data（`127.0.0.1:2999`）的遊戲時間，用來提醒投降。
- 不注入、不讀遊戲記憶體、不模擬鍵盤或滑鼠。`/ff` 仍然要你自己打。
- 打開「藏起客戶端（不彈出）」時（只限 Windows，預設關閉），App 會隱藏、顯示 LoL 用戶端（`LeagueClientUx`）自己的視窗，跟按視窗的最小化鈕是同一類操作，不碰遊戲本體。
- 對外連線只有檢查更新（GitHub Releases），以及本機還沒有頭像、LoL 用戶端又沒開時向 CommunityDragon 下載頭像，不會上傳任何資料。頭像平常從你電腦上的 LoL 用戶端讀取並存在本機，遊戲改版後自動更新。介面字型已打包在 App 內。
- 第三方工具都有風險。Riot 沒有背書本工具，使用風險自負。

## 下載與安裝

到 [Releases](../../releases/latest) 下載 `ARAMPilot_<版本>_x64-setup.exe`，執行後照畫面安裝。

- 需求：Windows 10／11，需要 WebView2（Windows 11 內建）。
- 不需要管理員權限，只裝在你自己的使用者帳號底下。
- 安裝檔沒有程式碼簽章，Windows SmartScreen 會跳出「Windows 已保護您的電腦」：按「其他資訊 → 仍要執行」。
- 想自己編譯，見下方「開發」。

### 更新

App 啟動時會自動檢查新版，也可以在「設定 → 更新」手動檢查。有新版時按「立即更新」，App 會自己下載、安裝並重新開啟，設定和排序都會保留。更新檔有簽章，簽章不符時不會安裝。

預設只會收到正式版。想搶先試用，可在同一區打開「接收測試版」；之後檢查更新也會看到 rc／beta 測試版，提示視窗會標明「測試版（Pre-release）」，按「稍後」就不會安裝。

## 使用方式

1. 開英雄聯盟客戶端和 ARAMPilot（先開哪個都可以），左上角顯示「已連線」。
2. 到「英雄」頁排優先序：還沒排過時按「依帳號專精初排」排出第一版，再拖曳或用「整理排序」微調。改動會自動存檔，按 Ctrl+Z 可以復原。
3. 到「遊戲」頁打開你要的功能，每個功能各有自己的開關；功能照一場對戰的順序分成配對、選角、遊戲中、賽後。
4. 開始排隊。關掉視窗後會縮到系統匣繼續運作。

## 功能

### 選角前

| 功能 | 說明 |
|---|---|
| 自動接受對戰 | 延遲 0–11 秒可調（0.1 秒刻度）；可選生效模式（ARAM／Mayhem／其他）與提醒方式（靜音／提示音／系統通知） |
| 藏起客戶端（不彈出） | 只限 Windows，預設關閉，搭配「保持 LoL 縮小」。找到對戰和選角時直接把 LoL 用戶端藏起來，不會彈出來又縮回去；沒開自動接受時，ARAMPilot 會跳到前面讓你按接受／拒絕並倒數。進遊戲、關掉 ARAMPilot 或下次啟動時還原成最小化。主畫面和系統匣的「打開 LoL 用戶端」可以叫回來，那一場就不再藏。積分對戰照舊只在找到對戰時縮小 |
| 開局選卡建議 | 標出建議的卡，按「選這張」才選；策略：最高分，或只選本命／愛角。可另外開啟「自動選建議的卡」（預設關閉），延遲後自動選，你先手動選了就不覆蓋 |
| 板凳建議 | 分差達門檻時標出建議的英雄，按「建議換」才換；🔒 標記的英雄不建議換出。可另外開啟「自動換成建議英雄」（預設關閉），會等英雄上板凳滿 3 秒才換，和官方客戶端一樣 |
| 隊友換角建議 | 依分差建議同意或拒絕，由你按；可設絕不換出的階層；組排好友可另設規則 |
| 換角發話建議 | 換角成功後顯示「發送」按鈕，按了才送；模板可自訂，支援 `{old}`／`{new}` |
| 召喚師技能 | 閃現放 D 或 F、預設副技能；選角時點過的副技能會記在該英雄 |
| 規則試算 | 在「隊友換角 → 試算」選兩隻英雄與隊友身分，即時預覽換角判定 |
| 自訂房測試 | 在「設定 → 疑難排解」開 1 人自訂大亂鬥試跑選角自動化。先離開排隊大廳再按；在排隊大廳或正式對戰中會被拒絕 |

### 英雄排序

| 功能 | 說明 |
|---|---|
| 優先序 | 本命／愛角／順手／勉強／封印五個階層，未分類預設收合。拖曳排序時其他英雄會即時讓出位置（拖曳中可用滾輪，靠近上下緣會自動捲動），中英文名搜尋。在英雄上按右鍵（或選單鍵、Shift+F10）設定不換出、隨時可換、不搶，或移到其他階層 |
| 依帳號專精初排 | 依帳號英雄專精分數排出第一版；在「⋯」選單，還沒排過時也會出現在頁面中央 |
| 整理排序 | 「分階層」一隻一隻看，按 1–5 分到階層；「排順序」用二分法排同一階層，每次只比兩隻 |
| 自動存檔與復原 | 每個改動都會自動存檔；Ctrl+Z 復原、Ctrl+Shift+Z 重做，畫面下方的提示也能按「復原」 |
| 排序存檔 | 標題旁的存檔選單：按一下切換、雙擊或「⋯」改名、「新增存檔」複製目前的排序、「⋯ → 刪除」 |
| 版本紀錄 | 開 App、切換存檔、專精初排、全部重置之前，自動為這份存檔留一個版本（每份保留最近 20 個）；從存檔選單的「版本紀錄」還原，還原本身也能復原 |

### 遊戲中

| 功能 | 說明 |
|---|---|
| 投降提醒 | 到設定時間播放 Windows 提示音（`/ff` 仍要你自己輸入）；可選「只在落後時響」，落後指定殺數以上才響 |

### 其他

- 總覽：對戰進度、目前英雄、板凳（依權重排序，可手動搶角）、最近一筆紀錄。
- 紀錄：
  - 對戰：一場一列（英雄、KDA、傷害與佔比、App 動作、勝負），點開看個人成績、兩隊表格、當時用的排序存檔和 App 做了什麼；一次列最近 20 場，可再往前載入。
  - 英雄戰績：每隻英雄的場數、勝率、KDA、傷害佔比，點一列只看那隻的對戰。
  - 執行紀錄：所有自動化事件，可篩選已執行／略過／錯誤。
- 系統匣：各項自動化開關、開啟主視窗、重新啟動、結束程式。再次執行程式會叫回原本的視窗，不會開第二份。
- 設定：外觀（深色／淺色／跟隨系統、強調色、顯示比例）、視窗、資料（備份、匯出／匯入設定檔）、更新、疑難排解（連線狀態、診斷資料、自訂房試跑）。
- 遊戲設定裡的時序（搶角間隔、停止搶角秒數、發話等待）放在各功能的參數或「進階」裡。

## 資料存在哪裡

全部在 `%APPDATA%\ARAMPilot\`，只存在這台電腦：

| 檔案 | 內容 |
|---|---|
| `config.json` | 設定與英雄排序（一台電腦一份，不分 LoL 帳號） |
| `backups\` | 每日自動備份（可在設定關掉，保留 7 份）、手動備份、匯入與還原前的備份（保留最新 20 份） |
| `ranking-versions\` | 每份排序存檔的版本紀錄，一份存檔一個檔案，各保留最近 20 個版本 |
| `exec-log.jsonl` | 執行紀錄（超過 2 MB 會輪替） |
| `icon-cache\` | 英雄、技能、海克斯、裝備圖示與載入畫面圖的快取，外加小格子用的 56 px 英雄縮圖；遊戲改版時自動重抓 |
| `match-history.jsonl` | 對戰紀錄（最新 200 場）。遊戲結果和詳細資料在賽後、以及每次連上用戶端約 30 秒後從用戶端補；已經掉出用戶端最近 20 場的，每次啟動用 gameId 再查一次。用戶端回答查無這場、又沒有結果的紀錄會清掉，清之前把整份檔案備份成 `backups\match-history-<時間>-before-prune.jsonl` |

- 換電腦：「設定 → 匯出 JSON」，到新電腦匯入。檔案格式見 [docs/config-format.md](docs/config-format.md)。
- 設定檔壞掉時會另存成 `*.corrupt-<時間>.json`；暫時讀不到（例如被防毒鎖住）時會關掉自動化並暫停存檔。兩種情況都不會用預設值蓋掉你的設定。
- 移除程式後想清乾淨，刪掉這個資料夾。開機自啟會在 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 寫一個值，關掉開關就會刪除。

## 常見問題

**會被封鎖嗎？**
沒有人能保證。ARAMPilot 不碰遊戲本體，只用客戶端開給本機的 API，跟常見的客戶端輔助工具同一類。請自行評估風險。

**支援哪些模式？**
選角自動化只在 ARAM（一般、衝突賽、人機、自訂）與 ARAM: Mayhem 作用。自動接受對戰可以另外勾選其他模式。

**我有好幾個帳號？**
設定跟著電腦走，不分帳號。想為不同帳號或玩法分開排，用「排序存檔」切換。

## 開發

需要 Node.js、pnpm、Rust（stable）與 [Tauri v2 的 Windows 前置需求](https://v2.tauri.app/start/prerequisites/)。

```powershell
pnpm install
pnpm tauri dev                                  # 開發模式
pnpm test                                       # 前端單元測試（vitest）
cargo test --manifest-path src-tauri/Cargo.toml # 後端測試
pnpm tauri build                                # 產生安裝檔
```

| 路徑 | 內容 |
|---|---|
| `src-tauri/src/lcu.rs` | 找到客戶端、連線 LCU（HTTPS＋WebSocket）、各 API 呼叫 |
| `src-tauri/src/engine.rs` | 選卡、搶板凳、換角的判定規則 |
| `src-tauri/src/config.rs` | 設定讀寫、備份、開機自啟 |
| `src-tauri/src/livegame.rs` | 遊戲中投降提醒 |
| `src-tauri/src/lib.rs` | Tauri 指令、事件、系統匣 |
| `src-tauri/src/fatal.rs` | 無法啟動或當掉時的錯誤視窗 |
| `src/main.ts` | 啟動流程、設定頁表單、設定讀寫、LCU 事件接線 |
| `src/automationPage.ts`、`src/tradeSim.ts`、`src/menu.ts` | 遊戲設定頁、換角試算、共用的彈出選單 |
| `src/overview.ts`、`src/heroPage.ts`、`src/saveMenu.ts`、`src/sortView.ts`、`src/binaryUi.ts`、`src/updaterUi.ts`、`src/configTransfer.ts` | 各頁面的介面與互動，由 `main.ts` 以 `init…(deps)` 啟動 |
| `src/rankingStore.ts` | 排序的所有改動：復原／重做、自動存檔、切換存檔、版本紀錄還原 |
| `src-tauri/src/ranking_versions.rs` | 排序存檔的版本紀錄檔 |
| `src/state.ts` | 跨頁面共用的狀態 |
| 其餘 `src/*.ts` | 可單獨測試的純邏輯與小工具（`*.test.ts` 為 vitest 測試） |

給程式 agent 的規則在 [AGENTS.md](AGENTS.md)。

## 免責聲明

ARAMPilot isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are trademarks or registered trademarks of Riot Games, Inc.

英雄頭像來自本機的 LoL 用戶端，備援來源是 [CommunityDragon](https://www.communitydragon.org/)。

## 授權

[MIT](LICENSE)
