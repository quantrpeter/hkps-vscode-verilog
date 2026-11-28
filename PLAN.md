# HKPS Verilog Reader — VS Code Extension 開發計劃

## 0. 一句話

呢個 extension 唔係再做一個 Verilog syntax highlighter。
佢係一個 **閱讀教練**：將 Verilog 嘅並行、層級、時序，翻譯成高階程式員已經識嘅心智模型（call graph、data flow、type、state machine），令你睇得明一份陌生 `.v` / `.sv`，而唔使先成為 compiler engineer。

目標用戶：寫慣 high-level 語言、而家學緊 Verilog 嘅 programmer。成功標準唔係「lint 捉到幾多 warning」，而係 **打開一個唔熟嘅 module，10 分鐘內答到：佢做咩、邊啲係 register、clock 係邊條、state 點跳、呢條 wire 由邊度驅動**。

---

## 1. 你而家讀 Verilog 難喺邊

High-level 程式員嘅預設模型係：順序執行、function call、明確 type、一個 thread。Verilog 幾乎全部相反。閱讀工具要對準呢啲落差，而唔係對準「語法高亮」。

| 你習慣嘅 | Verilog 實際係 | 閱讀時會迷失 |
|---|---|---|
| 由上到下執行 | 所有 `always` / `assign` 同時存在 | 以為下一段 code 係「下一步」 |
| function call + return | module instance + port 接線 | 睇唔到資料由邊個 instance 入、由邊個出 |
| 變數有一個 writer | net 可以多 driver，亦可以無人驅動 | 唔知呢條 signal 邊度改、邊度用 |
| `if/else` 係 control flow | `if` 冇 else 可以推斷出 **latch** | 以為只係普通分支 |
| `x = y` 即刻生效 | blocking `=` vs non-blocking `<=` 語義完全不同 | 同一段 `always` 入面次序睇錯 |
| class / 狀態機好明顯 | FSM 往往係 `reg [2:0] state` + `case` | 睇唔出狀態同轉移 |
| type 寫喺宣告 | width、signed、`wire`/`reg`/`logic` 要自己推 | hover 冇資訊，bit 對唔齊都唔知 |
| `#ifdef` 少 | `` `ifdef `` / `generate` 決定真正被綜合嘅 code | 睇緊一段其實唔會存在嘅 code |
| debugger 有 call stack | 冇 stack；時間由 clock edge 推進 | 唔知「而家」係 combinational 定 sequential |

所以產品原則：

1. **導航先於教學。** 陌生 codebase 第一需要係「去邊、邊度定義、邊度用」。
2. **結構先於波形。** 未搞清層級同 driver，波形只會更亂。
3. **翻譯，唔好只標籤。** 唔好只話「呢度係 always」；要話「呢度係一個 clocked register 更新，唔係 function」。
4. **誠實。** Parser 唔肯定就標 uncertain，唔好扮 elaborated。
5. **子集先行。** 先支持可讀嘅 Verilog-2001 / 常見 SystemVerilog RTL 子集，唔好第一日就追完整 SV。

---

## 2. 產品範圍

### 做

- 閱讀輔助：outline、hierarchy、go to definition、driver/load、hover 語義、FSM、clock/reset 上色、software analogy
- 教學向診斷：latch 推斷、blocking/non-blocking 混用、組合邏輯環、width 明顯唔夾（能靜態判斷到嘅先報）
- 可選：展開 `` `ifdef `` / 簡單 `generate`，標出「呢段唔喺目前 macro 下」

### 不做（v1–v2）

- 完整 SystemVerilog 編譯器、UVM、assertion 形式驗證
- 取代 Verilator / slang / Vivado
- 內置完整波形檢視器（v3 先考慮接已有 VCD）
- 自動改 code、自動綜合、自動寫 testbench
- 雲端分析、上傳 source

---

## 3. 閱讀工具清單（按「加強閱讀」排序）

每個工具都答一個閱讀問題。優先級係學習價值，唔係實現難度。

### P0 — 冇呢啲就唔算 reader

#### 3.1 Module / Instance Hierarchy

**閱讀問題：** 呢份設計由邊個 top 開始？呢個 module 被邊度 instantiate？入面有邊啲子模組？

- Tree view：`Top → u_fetch → u_alu`
- 每個節點顯示 module 名、instance 名、參數覆蓋（`#(...)`）
- 點擊跳去 instance；右鍵「Open module definition」
- 對軟件人：呢個就係 **call graph**，不過係結構實例，唔係 runtime stack。同一 module 可以出現好多次（好似 class 多個 object）

**v1 限制：** 只建 file 內同 workspace 內搵到嘅 instance tree。`generate` 入面嘅 instance 先標 raw，唔展開。

#### 3.2 Signal 導航：definition、drivers、loads

**閱讀問題：** 呢條 `wire` / `reg` / `logic` 喺邊度宣告、邊度被賦值、邊度被讀？

- Go to definition（port、net、parameter、module）
- **Find Drivers**：所有 `assign`、`always` 賦值、output port 連接
- **Find Loads**：所有讀取、input port 連接
- Peek 視窗列出：檔案、行、係 blocking 定 non-blocking、係 sequential 定 combinational
- 對軟件人：drivers ≈ writers，loads ≈ readers。多個 driver 要顯眼標紅，因為軟件幾乎冇呢種事

呢個係成個 extension 最重要嘅工具。Hierarchy 話你「邊個盒」；driver/load 話你「資料點流」。

#### 3.3 Hover 語義卡

**閱讀問題：** 游標下面呢個名，實際上係咩？

Hover 固定格式，短、可掃讀：

```
sum  logic [15:0]   unsigned   16 bits
kind: wire
clock: (combinational, no clock)
drivers: 1   assign  (alu.v:42)
loads: 3
analogy: 連續驅動的線，不是變數儲存。改 driver 就改值，沒有「呼叫」。
```

Sequential 例子：

```
pc  logic [31:0]
kind: reg inferred flip-flop
clock: clk (posedge)
reset: rst_n (async, active-low) → 0
updates: pc <= pc_next   on posedge clk
analogy: 這是暫存器，不是區域變數。<= 要到這個 clock edge 才更新。
```

欄位做唔到就寫 `unknown`，唔好估。

#### 3.4 Outline + 摺疊

**閱讀問題：** 呢個 file 有邊啲 module、port、parameter、always、instance？

- VS Code Outline：module → ports / parameters / nets / always / instances
- Folding：module、always、generate、case
- Breadcrumb 顯示 `module > always(posedge clk) > case(state)`

對軟件人：等同 class outline。Port list 等同 public API，要可以獨立打開，唔使喺 200 行 module header 入面眼瞎。

---

### P1 — 將「並行硬件」翻譯成你識嘅模型

#### 3.5 Always-block 卡片

**閱讀問題：** 呢段 `always` 係組合邏輯、時序邏輯，定 latch？佢改邊啲 signal？

每個 `always` / `always_ff` / `always_comb` 旁邊（CodeLens 或側欄）一張卡：

- 分類：`combinational` / `flip-flop` / `latch` / `mixed` / `unknown`
- Sensitivity：`posedge clk`、`rst_n`、或 `*` / 信號列表
- 寫入信號清單，每個標 `=` 或 `<=`
- 推斷：有 `posedge` → FF；組合且部分分支冇賦值 → latch；`always_comb` 但用 `<=` → 教學警告
- 一句 analogy，例如：「等同每個 clock 做一次 `pc = pc_next`，中間其他 always 睇到嘅仍係舊 pc」

**教學規則（v1 只做高信心）：**

- sequential block 入面用 blocking `=` 寫會被之後讀取嘅 reg → 警告「你可能以為即刻更新，但另一個 always 睇唔到」
- combinational block 入面用 `<=` → 警告
- `if` 冇 else 又係 combinational → latch 警告，並指出邊個 signal
- sensitivity list 漏信號（只限明確 list，唔限 `*`）→ 警告「模擬同綜合可能唔一致」

呢啲唔係為咗過 tapeout，係為咗阻止你用 C 嘅腦去讀。

#### 3.6 Software analogy 層（可開關）

**閱讀問題：** 用我已經識嘅詞，呢段係咩？

獨立 setting：`hkps.analogy.enabled`（預設開，熟手可關）。

| Verilog | 顯示嘅類比 | 必須同時講嘅分別 |
|---|---|---|
| `module` | class / component | 冇 method call；介面係 port，連線係結構 |
| instance | `new` 出嚟嘅 object | 全部 instance 同時存在 |
| `assign` | 持續成立嘅等式，似 spreadsheet cell | 唔係執行一次嘅 statement |
| `always @(posedge clk)` | 每個 clock 跑一次嘅 loop body | 同其他 always 並行，唔係呼叫 |
| `<=` | 排程到 edge 先提交嘅賦值 | 同一個 timestep 入面讀到舊值 |
| `=` in combinational | 即時更新線 | 次序會影響同 block 後面嘅讀 |
| `parameter` | constructor const / generic | elaboration 時定死 |
| `` `define `` | macro | 唔係變數，係文字替換 |

Analogy 只出現喺 hover 同 always 卡，唔好整段改寫 source。改寫容易錯，而且你最終都要識讀原文。

#### 3.7 FSM 抽取同狀態圖

**閱讀問題：** 邊個 reg 係 state？有邊啲狀態？邊個條件去邊度？

啟發式（v1，高信心先顯示）：

- 名稱似 `state` / `cs` / `ns` / `curr_state`，或者 enum / localparam 一組狀態常數
- 一個 sequential always 做 `state <= next_state`
- 一個 combinational always / `assign` 用 `case (state)` 計 `next_state` 同輸出

輸出：

- Webview 狀態圖（Mermaid 或自繪 SVG）
- 每個狀態：停留條件、出去邊、輸出（Moore：輸出只取決於 state；Mealy：輸出取決於 state+input — 標得出先標）
- 點狀態跳去對應 `case` item
- 偵測到但唔完整 → 「可能係 FSM，未敢畫全圖」，列出證據，唔好畫一張錯圖

對軟件人：呢個先係你認知入面嘅 state machine。Verilog 文本把佢拆散咗。

#### 3.8 Clock / Reset 上色

**閱讀問題：** 呢條 signal 屬邊個 clock？reset 係同步定異步、active-high 定 low？

- 從 `always @(posedge clk ...)` 同 `always_ff @(posedge clk)` 收集 clock
- 時序賦值嘅左值標上 clock domain 顏色（Color decorator，唔好改文字顏色到睇唔清）
- Reset 推斷：sensitivity 有 `negedge rst_n` 或 if 條件係 `!rst_n` → async active-low（只限常見寫法）
- 跨 domain 嘅直連（A clock 嘅 FF 輸出直接入 B clock 嘅 FF，中間冇同步器跡象）→ 資訊級提示「可能跨時鐘域」。v1 只提示，唔好裝成 CDC 工具

---

### P2 — 睇真啲：寬度、參數、條件編譯

#### 3.9 Width / signed / part-select 檢查

**閱讀問題：** `[15:0]`、`{a, b}`、`a[7:0]`、`+` 兩邊寬度夾唔夾？

- Hover 已有 width
- 診斷：賦值兩邊靜態寬度唔同、concatenation 總寬同左邊唔同、signed 同 unsigned 混運算
- Part-select explorer：選中 `data[31:16]` 顯示「bit 31..16，共 16 bits，來自 `data` 的上半」
- 做唔到常數寬度（依賴 parameter 但未解析）就跳過，標 `width unresolved`

#### 3.10 Parameter / localparam 面板

**閱讀問題：** 呢個 module 可配置咩？呢個 instance 覆蓋咗咩？

- Module 頁：參數預設值
- Instance 頁：`#(...)` 覆蓋後嘅值（名字對應或順序對應，順序對應要標「positional，易錯」）
- 未解析嘅表達式保持原文，唔好算出錯數

#### 3.11 條件編譯同 generate 可見性

**閱讀問題：** 我而家睇緊嘅 code，係咪真係會存在？

- 讀 workspace 嘅 macro 設定（setting：`hkps.macros`，例如 `SYNTHESIS=1`）
- 唔活躍嘅 `` `ifdef `` 分支淡化（opacity decorator）
- `generate` / `genvar` for-loop：v1 只摺疊同標「elaboration 時展開，呢度係模板」；v2 先試展開常數界線嘅 for

呢個工具防止你花一小時讀一段 `ifndef SYNTHESIS` 入面嘅 simulation-only code，以為係晶片行為。

---

### P3 — 之後先做，避免 v1 膨脹

#### 3.12 跨模組路徑（cone）

由一個 output 反向行到源頭 FF 或 primary input，深度可限。答：「呢個 `valid` 最終取決於邊啲 register？」對軟件人似 backward slice。

#### 3.13 Pipeline 視圖

識別 `stage1_*`、`_q`、`_d`、或一串 FF。畫延遲幾拍。啟發式，必須可關。

#### 3.14 接波形（VCD）

唔好自己寫 waveform UI。若用戶已有 VCD，用現成 viewer；本 extension 只做「signal 名對應 source」跳轉。閱讀器同模擬器係兩個產品。

#### 3.15 選區「白話摘要」

選一個 always，產生 5 行中文/英文摘要。必須標「摘要係啟發式，以 source 為準」。唔好做成自動改 file 嘅註釋機器人。

---

## 4. 建議技術架構

```
┌─────────────────────────────────────────────┐
│ VS Code Extension (TypeScript)              │
│  commands, tree views, hovers, code lens,   │
│  decorations, webview (FSM)                 │
└──────────────┬──────────────────────────────┘
               │ in-process, incremental
┌──────────────▼──────────────────────────────┐
│ tree-sitter-systemverilog                   │
│  outline, fold, local rename-free nav,      │
│  always/instance/port spans                 │
└──────────────┬──────────────────────────────┘
               │ workspace index (JSON, on save)
┌──────────────▼──────────────────────────────┐
│ Reader index                                │
│  modules, ports, instances, nets,           │
│  assign/always writers, sensitivity         │
└──────────────┬──────────────────────────────┘
               │ optional, v2, out of process
┌──────────────▼──────────────────────────────┐
│ slang CLI (or Verible)                      │
│  elaboration, real hierarchy, types, widths │
└─────────────────────────────────────────────┘
```

### 點解唔好一開始就綁完整 language server

現成選擇：

| 工具 | 適合 | 唔適合做本產品唯一後端 |
|---|---|---|
| [vscode-verilog-hdl-support](https://github.com/mshr-h/vscode-verilog-hdl-support) | syntax、ctags、呼叫 iverilog/verilator | 冇 driver/load 教學層，亦唔係我哋控制得到嘅閱讀模型 |
| tree-sitter-systemverilog | 快、增量、夠做 outline / span | 唔做 type、width、elaboration |
| [slang](https://github.com/MikePopoloski/slang) | SV 前端，hierarchy / type 正確 | 集成重；Windows/macOS 打包要額外工作 |
| [Verible](https://github.com/chipsalliance/verible) | lint、format、syntax | 閱讀 API 唔係為教學設計 |
| ctags / universal-ctags | 快，go to module | 分唔清 driver 同 load，見唔到 always 語義 |

**決定：**

- v1 用 tree-sitter + 自建 reader index。足夠做 hierarchy（非 generate）、outline、hover 雛形、always 分類、driver/load（同一 workspace、名字解析限 module scope）
- v2 先加 slang，用作「核對」：width、真實 instance tree、generate 展開。tree-sitter 結果同 slang 衝突時，以 slang 為準，並在 UI 標 `elaborated`
- 唔 fork 另一個 HDL extension 來改。閱讀層係自己嘅產品；syntax highlight 用 TextMate grammar 或 tree-sitter highlight 即可

### 解析策略（避免假精確）

1. **Lexical scope：** net 先喺當前 module 搵，再 port，再唔好跨 module 亂跳同名 signal。
2. **Instance 連接：** named port（`.clk(clk)`）先支持；positional port v1 支持但標低信心。
3. **Generate / bind / interface / modport：** v1 只顯示原文節點，唔進入語義。SystemVerilog `interface` 列為 v2。
4. **Macro：** v1 只做括號配對同活躍分支淡化；唔做完整 preprocessor。
5. 任何啟發式（FSM、clock domain、analogy）都有 `confidence: high | low`。low 預設唔畫圖，只在「可能」清單出現。

### Extension 技術選擇

- 語言：TypeScript，VS Code Extension API（engine `^1.85.0` 或當前穩定）
- 打包：esbuild
- Parser：`web-tree-sitter` + systemverilog grammar（WASM，免用戶裝 native compiler）
- UI：
  - Hierarchy / Drivers：`TreeView`
  - Hover：`HoverProvider`
  - Always 卡：`CodeLens` + 側欄
  - 上色：`TextEditorDecorationType`（少用，避免同 theme 打架）
  - FSM：Webview + Mermaid（離線 bundle，唔靠 CDN）
- 測試：`@vscode/test-electron` 只測啟動同 command 註冊；語義用純 TS fixture 單測，唔啟動 VS Code
- 檔案：`**/*.{v,vh,sv,svh}`，可設定

### 建議 repo 佈局

```
hkps-vscode-verilog/
  PLAN.md
  package.json
  tsconfig.json
  src/
    extension.ts              # activate, registrations
    index/
      workspaceIndex.ts       # file → module model
      moduleModel.ts          # ports, nets, instances, always
    parse/
      treeSitter.ts
    providers/
      hoverProvider.ts
      definitionProvider.ts
      documentSymbolProvider.ts
      codeLensProvider.ts
      referenceProvider.ts    # drivers / loads
    views/
      hierarchyView.ts
      driverView.ts
    analysis/
      alwaysKind.ts           # comb / ff / latch
      fsmDetect.ts
      clockDomain.ts
      analogy.ts
    webview/
      fsm/
  syntaxes/
    verilog.tmLanguage.json   # 或 tree-sitter highlights
  test/
    fixtures/                 # 小型 .v，每個工具一個案例
    analysis/*.test.ts
```

---

## 5. 資料模型（閱讀用，唔係 AST dump）

```ts
type ModuleModel = {
  name: string;
  file: string;
  range: Range;
  parameters: Param[];
  ports: Port[];          // direction, name, widthExpr, signed
  instances: Instance[];  // moduleName, instName, connections[]
  nets: Net[];            // name, kind: wire|reg|logic|unknown, widthExpr
  assigns: Assign[];      // lhs, rhs, range
  alwaysBlocks: AlwaysBlock[];
};

type AlwaysBlock = {
  range: Range;
  kind: "comb" | "ff" | "latch" | "mixed" | "unknown";
  clocks: string[];
  resets: { name: string; async: boolean; activeLow: boolean }[];
  writes: { name: string; blocking: boolean; range: Range }[];
  confidence: "high" | "low";
};

type NetFacts = {
  name: string;
  drivers: Location[];
  loads: Location[];
  clock: string | null;   // null = comb or unknown
};
```

Index 以 file 為單位增量更新（on save / on type 用 debounce 300ms）。跨檔只存 module 名 → file 嘅 map。同名 module 多個定義要列出衝突，唔好靜默揀第一個。

---

## 6. 里程碑

### M0 — 骨架（約 2–3 日）

- `yo` 唔使；手寫 extension：activate、language id `verilog` / `systemverilog`
- 開 `.v` 有 highlight、Outline 至少列出 `module` 名（tree-sitter）
- 一個 command：`HKPS: Show Module Outline`
- Fixture：一個 20 行 counter，測試可跑

**完成定義：** F5 開 extension，counter.v 嘅 Outline 見到 module 同 always。

### M1 — 導航 reader（約 1–2 週）

- Hierarchy tree（named instance，跨 file）
- Document symbols：port、parameter、instance、always
- Go to definition：module 名、net（module 內）
- Driver / load 清單
- Hover：kind、driver 數、load 數、宣告位置。Width 只顯示源碼入面寫咗嘅 range，唔推斷

**完成定義：** 用一個 3 層小設計（top / alu / regfile 風格 fixture）可以答到「`result` 邊度驅動、邊度被讀、屬於邊個 instance」。

### M2 — 翻譯層（約 1–2 週）

- Always 分類 + CodeLens
- Analogy hover（可關）
- Latch / blocking 混用教學診斷（高信心）
- Clock decorator
- 中文同英文 UI 字串分開（`package.nls.zh-tw.json`），因為用戶係廣東話/繁中，但識別字保持 English keyword

**完成定義：** 打開一份帶 latch 同 NBA/BA 混用嘅教學 fixture，extension 用一句人話指出「呢度唔係普通 if」。

### M3 — FSM + 條件可見性（約 1 週）

- FSM detector + webview 圖
- `` `ifdef `` 淡化（手動 macro setting）
- Parameter 面板（named override）

**完成定義：** 經典 4 狀態 FSM fixture 畫出圖，點狀態跳到 `case`。錯誤 fixture（狀態名亂）唔畫圖，只話不確定。

### M4 — 可選 slang（之後）

- 偵測本機 `slang` binary；冇就降級，唔好阻塞 M1–M3
- 用 slang JSON/AST 覆蓋 width、generate instance、interface
- UI 標示事實來源：`syntax` 或 `elaborated`

唔好喺 M4 之前阻塞。閱讀習慣要先建立喺「快、離線、可解釋」上面。

---

## 7. 教學 fixture（同產品一齊寫）

Extension 測試同你自己練習用同一套。每個檔只教一件事。

| Fixture | 要讀懂嘅事 |
|---|---|
| `01_counter.v` | posedge、NBA、reset |
| `02_combo_add.v` | `assign` 同 `always @(*)` 係連續驅動 |
| `03_latch_bug.v` | if 冇 else |
| `04_blocking_mix.v` | 同一 always 入面 `=` 同 `<=` |
| `05_hierarchy.v` | 三層 instance、named port |
| `06_multidriver.v` | 兩個 assign 驅動同一 wire |
| `07_fsm_moore.v` | state / next_state |
| `08_ifdef.v` | synthesis vs sim 分支 |
| `09_width.v` | concatenation、part-select |
| `10_two_clock.v` | 兩個 clock，直連 |

v1 完成時，呢 10 個檔嘅 hover / driver / always 卡要有快照測試。

---

## 8. UX 原則（針對學習，唔係 expert IDE）

1. **預設少裝飾。** 上色只用於 clock domain 同 inactive ifdef。其他放 hover / CodeLens / 側欄。
2. **一句結論 + 證據。** 先講「這是 latch」，再俾行號。唔好先拋術語。
3. **Analogy 可關。** 學識之後佢會變噪音。
4. **唔自動改檔。** 閱讀器只讀。Quick fix 最多係「複製摘要到剪貼簿」。
5. **命令面板用動詞。** `HKPS: Trace Drivers of Signal`、`HKPS: Show FSM`、`HKPS: Explain Always Block`。
6. **空狀態要教。** 搵唔到 driver 時寫「module 內冇賦值。可能係 input port，或驅動喺未解析嘅 generate 入面」，唔好空白。
7. **性能：** 單檔 < 5k 行要喺 200ms 內更新 hover 數據；大檔先索引可見 module。v1 唔優化百萬行 SoC。

---

## 9. 風險

| 風險 | 後果 | 對策 |
|---|---|---|
| 想做完整 SV parser | 永遠未有閱讀功能 | v1 明確子集；見唔識嘅 syntax 就 skip 節點 |
| FSM / CDC 啟發式錯 | 用戶學錯 | 低信心不畫圖；UI 寫「推測」 |
| Analogy 過度簡化 | 以為 `<=` 等於 C 嘅 `=` | 每句 analogy 強制帶「分別」 |
| 同現成 extension 搶 language id | 高亮 / format 衝突 | 文件寫明可並存；我哋嘅 language id 用 `verilog`，貢獻點避免覆蓋 format |
| slang 打包 | M4 延期 | M4 可選，核心唔依賴 |
| 廣東話註釋 vs 英文關鍵字 | UI 怪 | UI 用繁中短句，Verilog keyword 保持英文 |

---

## 10. v1 完成定義（你用得嚟學習先算完）

用一份你自己唔熟、約 200–400 行、3 個 module、有一個 FSM 嘅 Verilog，唔使開網頁，extension 幫你答到：

1. Top 下面有邊啲 instance？
2. 任意一條內部 signal 嘅 driver 同 load 喺邊幾行？
3. 每個 always 係 FF、組合，定可能 latch？
4. 邊個 reg 係 state，狀態圖同 source 對得上？
5. Hover 講到 clock、reset active level、同埋一句同 C 唔同嘅分別？
6. `` `ifdef `` 關掉嘅分支有淡化？

答唔到第 2 同第 3 點，就唔好加新工具。

---

## 11. 建議下一步（實作順序）

1. 初始化 npm package、TypeScript、esbuild、`.vscode/launch.json`（F5 Extension Development Host）
2. 加入 tree-sitter systemverilog，跑通 `01_counter.v` 嘅 module/always span
3. 做 `ModuleModel` + Outline
4. 做 driver/load（M1 核心）
5. 做 always 分類同 analogy（M2 核心）
6. 先唔好做 FSM webview，直至 M1 fixture 測試綠

第一個 PR 應該小到：打開 counter，側欄見到 module，hover `count` 見到「1 driver、posedge clk、non-blocking」。呢個已經比純高亮更幫你讀。
