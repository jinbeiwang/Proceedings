# ClinProc 波次 2 独立验收报告（build-core + build-front）

- **仓库**：`G:\test\proceedings`，分支 `feat/ui-wave1`，HEAD `122c410`（未提交改动：6 个文件修改 + 3 个新增）
- **验收人**：测试验收（Forge verify 阶段），只读数据 + 浏览器实测
- **日期**：2026-12-06
- **数据不变量**：验收前后 papers/awards/id_migration 的 sha256 完全一致（见 §4），未 commit、未 push、未改业务文件

## 0. 环境与数据基线

| 项 | 值 |
|---|---|
| 静态服务器 | `http://localhost:8097/`（工作区 site/，临时）；`http://localhost:8098/`（HEAD 数据副本，仅用于回归对照） |
| 浏览器 | Playwright / Chromium（MCP） |
| papers.json | 22,233 条 / 13,941,438 字节 / sha256 `e955b32a7fcc3c35e2d2e6f87500ac05ab609bbfd51e0ec585ddced21c4938e0` |
| awards.json | 158 条 / 7,566 字节 / sha256 `920359e61104daab7d21b27646eeb4686d9b7a503192be45ac75ffeef1c3a392` |
| id_migration.json | 4,003 映射 / 217,323 字节 / sha256 `028837d95cef8163babb2c2b72525cf0a6ceb195e673a2fe74009c6817d598d0` |
| changelog.json | sha256 `e9e69235eaf73cf93d1239a6b6984b817f756d29107bc2b955c5e41d82eb9f27` |

## 1. 验收结论总表

| # | 验收项 | 结果 | 关键证据 |
|---|---|---|---|
| 1 | 数据规模与 id 唯一 | **PASS** | 22,233；PHUSE 8,449（eu 4,119 / us 2,798 / apac 916 / css 616）；非 PHUSE 13,784；id 唯一 22,233/22,233，重复 0 |
| 2 | 奖项数据 | **PASS** | awards 158；分布 84/63/6/3/2；所有奖项 id 均在 papers 中；PHUSE 带奖 95（此前 53） |
| 3 | 被救回带奖论文可检索 | **PASS（附检索局限，见 §2.3）** | 三条样例 id 存在且奖项正确；`empty datasets` 搜到 CT05 且显示金色 “Best in Stream” 徽章；但**全标题原句搜索查不到 CT05**（既有搜索逻辑局限，HEAD 同样复现） |
| 4 | 幂等 | **PASS** | 重跑 rebuild → “字节无变化”；`--verify` → PASS；emit → “字节无变化”；前后 sha256 与 mtime 全部不变 |
| 5 | 一致性校验 | **PASS** | `add_award_field.py --verify` → PASS；conferences.json 与 `build_conferences_meta` 重算 **字节相等**（26,277 字节） |
| 6 | 前端 Browse 实测 | **PASS** | `22,233 papers`；`PHUSE EU Connect 4,119`；5 个 award chip 84/63/6/3/2；`#/browse/phuse-eu?year=2023&award=Best%20in%20Stream` = 17 篇且 17/17 带徽章；控制台 0 error / 0 warning |
| 7 | 收藏迁移实测 | **PASS** | `PHUSE-EU-AD01` → `PHUSE-EU-2026-CONNECT-AD01`；13 个非 id 字段原样；导航计数 1；卡片 PDF 链接可打开（HTTP 206）；二次刷新 localStorage 完全不变 |
| 8 | 失败降级 | **PASS** | abort id_migration.json 后旧 id 保留、收藏页 1 卡片正常、仅 1 条 `[favorites] id migration skipped` warning |
| 9 | Updates 页 | **PASS** | 首条 `2026-12-06` / 标题含 “PHUSE paper ids now include year”；notes 三条齐全 |
| 10 | 文件格式不变量 | **PASS** | 四文件均单行、无末尾换行；papers 每条 17 键、`event` 最后、无 `award` 字段 |
| 11 | 回归 | **PASS** | pharmasug-us 3,229、sugi 5,701 不变；非 PHUSE 13,784 条序列化字节与 HEAD 完全一致；PharmaSUG 论文 `AI-136` 搜索正常出结果 |

**总体：11/11 PASS。唯一需要关注的是 §2.3 的“全标题原句搜索”局限（非本次改动引入，见说明），以及实施说明中“被救回 42 篇”与验收项 3 的“可检索”措辞之间存在解释空间。**

---

## 2. 逐项证据

### 2.1 数据规模与 id 唯一（验收项 1）

命令：`python .tmp-verify/check_data.py`

```
papers: 22233
phuse total: 8449
   phuse-apac 916
   phuse-css 616
   phuse-eu 4119
   phuse-us 2798
non-phuse: 13784
ids total: 22233 unique: 22233
dups: 0 []
```

- PHUSE 分会议：eu 4,119 / us 2,798 / apac 916 / css 616，四项合计 8,449，与总数一致。
- 非 PHUSE 13,784（22,233 − 8,449）。
- 补充：新 id 格式全部符合 `PHUSE-{AREA}-{YEAR}-{EVENT}-{CODE}`，0 条不匹配；id 内年份与记录 year 0 条不符（`python .tmp-verify/id_format.py`）。
- 补充：所有 PHUSE 记录 `event` 字段均非空（Connect 4,993 / SDE 2,112 / CSS 1,232 / Data Transparency 112）。

### 2.2 奖项数据（验收项 2）

```
awards: 158
   Best in Stream 84
   Best Paper 63
   Best in Connect 6
   Best Connect Newcomer 3
   Best Newcomer 2
award ids not in papers: 0 []
PHUSE awarded: 95
```

- 158 个奖项 id 全部能在 papers.json 命中（`award ids not in papers: 0`）。
- PHUSE 带奖 95 篇（此前 HEAD 为 53），净增 42。
- `add_award_field.py --verify` 交叉核对（§2.5）：标签与源数据不一致 0、文件多出 0、源数据缺失 0；按会议 pharmasug-us 63 / phuse-eu 56 / phuse-us 29 / phuse-apac 10；按奖项分布与 §2.2 完全一致。

### 2.3 被救回带奖论文可检索（验收项 3）

**数据层（PASS）** —— `python .tmp-verify/check_data.py`：

```
PHUSE-EU-2023-CONNECT-AS10 exists: True award: Best in Stream title: AS10: Comparison of Power Between Different Recurrent Events
PHUSE-EU-2023-CONNECT-CT05 exists: True award: Best in Stream title: CT05: Dynamic Testing for Empty Datasets
PHUSE-EU-2023-CONNECT-DH02 exists: True award: Best in Stream title: DH02: How Can Python Be Used in Clinical Trials?
```

**“此前缺失”核验（PASS）** —— `python .tmp-verify/rescued2.py`：

```
new PHUSE awards: 95 of which old-id existed at HEAD: 53 previously missing: 42
sample previously missing: ['PHUSE-EU-2023-CONNECT-AS10', 'PHUSE-EU-2023-CONNECT-CT05',
 'PHUSE-EU-2023-CONNECT-DH02', 'PHUSE-EU-2023-CONNECT-DS07', 'PHUSE-EU-2023-CONNECT-DV01',
 'PHUSE-EU-2023-CONNECT-LI03']
old PHUSE awards retained via mapping: 53 / 53
```

即：新奖项中 42 条对应旧 id 在 HEAD 数据里**不存在**（被跨年覆盖），正是“救回”的目标；原 53 条通过迁移映射全部保留。

**浏览器端（部分通过）** —— 用真实输入（`#search-browse` 填词 + Enter）实测：

| 查询词 | 结果数 | 是否命中 CT05 | 徽章 |
|---|---|---|---|
| `empty datasets` | 1 result · keyword match | **是**（首条） | 金色 “Best in Stream”，`background rgb(251,243,220)` / `color rgb(107,78,0)` / `border 1px solid rgb(184,134,11)` |
| `CT05` | 15 results | 是 | 含 “Best in Stream” |
| `Dynamic Testing for Empty Datasets`（全标题） | 2,154 · some terms matched | **否** | 无 |

截图：`test-evidence/wave2-search-empty-datasets-ok.png`（命中 + 徽章）、`test-evidence/wave2-search-phrase-fail.png`（全标题失配）。

**关于全标题失配（重要说明，非本次改动引入）**：该搜索实现（`app.js:doSearch`）把多词查询转为 lunr 通配查询，`for` 等停用词（`for*` 命中 2,152 条）把结果集淹没，导致 CT05 不在前 30 条、看起来“搜不到”。我用 HEAD 数据副本（8098）做对照：

```
"A Measure of Predictive Performance for Estimation"  head: 2,219 · new: 2,315（两者均不命中该论文）
paired common titles 300 | miss HEAD 12 | miss NEW 12 | both ok 288（完全一致）
```

结论：这是**既有搜索排序/停用词处理的局限，HEAD 与 wave2 表现完全一致，不是本次 build 引入的回归**。验收项 3 要求的“用关键词能搜到并显示徽章”在短关键词（`empty datasets`）下成立；若以“任意给定标题原句”为标准，则该能力不成立——建议把验收措辞限定为关键词检索，或单独立项修搜索。（按只读验收约定，不在此处改代码。）

### 2.4 幂等（验收项 4）

重跑前备份并记录 sha256/mtime：

```
e955b32a... *site/data/papers.json        1796530610
920359e6... *site/data/awards.json        1796530626
028837d9... *site/data/id_migration.json  1796531939
```

重跑：

```
$ python scraper/rebuild_phuse_ids.py
...
校验结果: PASS
字节无变化(已是目标状态),跳过写盘: ...\site\data\papers.json

$ python scraper/emit_id_migration.py
旧 PHUSE 记录: 4003
命中: 4003
未命中: 0
歧义: 0
映射条数: 4003
字节无变化(已是目标状态),跳过写盘: ...\site\data\id_migration.json
```

复核：

```
$ sha256sum -c .tmp-verify/sha.before
site/data/papers.json: OK
site/data/awards.json: OK
site/data/id_migration.json: OK
$ stat -c '%n %Y' ...
site/data/papers.json 1796530610
site/data/awards.json 1796530626
site/data/id_migration.json 1796531939   # 三者 mtime 全部未变
```

`rebuild_phuse_ids.py --verify` 同样 PASS（输出“总数 22233 条;PHUSE 8449 条”）。

### 2.5 一致性校验（验收项 5）

- `python scraper/add_award_field.py --verify` → `校验结果: PASS`（标签/多出/缺失均为 0，获奖总数 158，按会议/按奖项分布见 §2.2；索引页列出但无缓存年份：无）。
- conferences.json 与 `main.build_conferences_meta(papers)` 重算：`recomputed bytes: 26277 / disk bytes: 26277 / byte equal: True`（`python .tmp-verify/check_conf.py`）。关键计数 sugi 5,701 / phuse-eu 4,119 / pharmasug-us 3,229 / phuse-us 2,798 / phuse-apac 916 / phuse-css 616。

### 2.6 前端 Browse 实测（验收项 6）

Playwright 实测（控制台 0 error / 0 warning）：

```json
{
  "count": "22,233 papers",
  "euTab": "PHUSE EU Connect4,119",
  "chips": ["Best in Stream84","Best Paper63","Best in Connect6","Best Connect Newcomer3","Best Newcomer2"],
  "logs": []
}
```

过滤深链 `#/browse/phuse-eu?year=2023&award=Best%20in%20Stream`：

```json
{"count":"17 papers · filtered from 22,233","cards":17,"allBadged":true}
```

截图：`test-evidence/wave2-award-filter-17.png`（17 张卡片全部带 “Best in Stream” 金色徽章）。

### 2.7 收藏迁移实测（验收项 7）

localStorage 种入旧 id（`category: ToRead`、`note: check migration`、`savedAt: 2026-12-01T10:00:00.000Z`），刷新后：

```json
{
  "s1": {"nav":"1","cards":1,
    "href":"https://phuse.s3.eu-central-1.amazonaws.com/Archive/2026/Connect/EU/Glasgow/PAP_AD01.pdf",
    "target":"_blank","stats":"1 saved paper · 2 categories"},
  "id": "PHUSE-EU-2026-CONNECT-AD01",
  "fieldSame": {"title":true,"authors":true,"conference":true,"conference_name":true,
    "section_name":true,"region":true,"year":true,"paper_code":true,"pdf_url":true,
    "source_url":true,"category":true,"note":true,"savedAt":true},
  "s2rawEqual": true
}
```

- id 迁移正确；除 id 外 13 个字段逐一相同；导航计数 1；收藏卡片标题链接 `target="_blank"` 指向真实 PDF（`curl -r 0-1023` 返回 `206`）。
- 二次刷新 `s2rawEqual: true`（幂等）。
- 说明：`stats` 显示 “2 categories” 是因为 `allCategories()` 恒含默认 `General` 桶，属既有展示口径，非迁移问题。

### 2.8 失败降级（验收项 8）

`ctx.route('**/data/id_migration.json', r => r.abort('failed'))` 后刷新：

```
[ERROR]   Failed to load resource: net::ERR_FAILED @ .../data/id_migration.json:1
[WARNING] [favorites] id migration skipped (old ids kept): TypeError: Failed to fetch
          at migrateIds (.../favorites.js:100:25) at init (...:537:5)
```

```json
{"raw":{"...":"...","items":[{"id":"PHUSE-EU-AD01", ...}]},
 "stats":"1 saved paper · 2 categories","cards":1,"nav":"1"}
```

旧 id 保留、收藏页正常渲染 1 张卡片、仅有 1 条 warning（浏览器网络层的 `ERR_FAILED` 为预期，非应用报错）。

### 2.9 Updates 页（验收项 9）

```json
{
  "firstDate": "2026-12-06",
  "firstTitle": "PHUSE paper ids now include year — 42 previously hidden award papers recovered",
  "firstNotes": [
    "PHUSE reuses paper numbers (AD01, PP01…) every year, ... corpus grows from 17,787 to 22,233.",
    "Award records rise from 116 to 158: 42 award-winning papers that were missing entirely are now indexed and searchable.",
    "PHUSE papers already saved in your browser's favorites are migrated to the new ids ... nothing is lost."
  ],
  "firstIsAuto": false,
  "secondDate": "2026-12-05"
}
```

位于列表最上方（`data-auto` 未设置，为手写条目），notes 三条齐全。

### 2.10 文件格式不变量（验收项 10）

```
papers.json size 13941438 lines 0 endswith_newline False first_byte b'['
awards.json size 7566 lines 0 endswith_newline False first_byte b'{'
id_migration.json size 217323 lines 0 endswith_newline False first_byte b'{'
changelog.json size 2909 lines 0 endswith_newline False first_byte b'['
first rec keys: ['id','title','authors','year','conference','conference_name','section_code',
 'section_name','paper_code','pdf_url','source_url','abstract','keywords','lang','region',
 'added_at','event']
bad key/order records: 0 []
has award field: False
```

四文件均单行紧凑、无末尾换行；papers 每条 17 键、`event` 最后、无 `award` 字段（奖项独立在 awards.json）。

### 2.11 回归（验收项 11）

```json
{
  "tabs": ["All conferences22,233","SUGI5,701","PHUSE EU Connect4,119","PharmaSUG US3,229",
           "PHUSE US Connect2,798","SAS Global Forum1,642","PHUSE APAC Connect916",
           "CDISC Interchange915","PharmaSUG China854","R/Pharma622","FDA/PHUSE CSS616",
           "useR!250","MWSUG176","PSI146","R/Medicine107","SAS Innovate74","PharmaRUG China57","PharmaSUG Japan11"],
  "count": "22,233 papers"
}
```

- pharmasug-us 3,229、sugi 5,701 与 HEAD 一致。
- 非 PHUSE 13,784 条序列化后与 HEAD **字节完全相等**（`serialized subset byte-equal: True 8863693 8863693`），即非 PHUSE 记录零改动。
- 迁移映射完整性：覆盖全部 4,003 个旧 PHUSE id，目标 0 缺失、0 重复，`(conference, year, paper_code, pdf_url)` 身份 0 处不一致。
- 搜索回归：`#/browse/pharmasug-us?q=AI-136` → `1 result for “AI-136” · within current filters`，正常出结果。
- `git diff HEAD -- site/assets/js/app.js` 为空（搜索核心未改动），与上述“非回归”判断一致。

---

## 3. 失败 / 阻塞 / 风险

| 类别 | 内容 |
|---|---|
| 失败项 | **无**（11/11 PASS） |
| 风险 1（低，非本次引入） | 多词全标题搜索受停用词（如 `for`）影响导致目标论文不在首页；HEAD 数据同样复现，属既有搜索实现局限。若验收要求“按标题原句必命中”，需另立搜索优化项。 |
| 风险 2（文档口径） | 实施说明“42 篇从完全缺失变为可检索”在**数据层**成立（42 条旧 id 在 HEAD 不存在）；浏览器端只有在使用合适关键词（如 `empty datasets`）时才能稳定命中，全标题原句不命中。建议发布说明/验收措辞与关键词检索保持一致。 |
| 未验证 | 真实触屏设备、真实读屏器、跨浏览器（仅 Chromium）、localStorage 被禁用时的降级、真实爬虫端到端重抓、PDF 全文内容正确性 |

## 4. 清理与只读声明

- 全程未修改 `papers.json / awards.json / conferences.json / id_migration.json / favorites.js / changelog.json / scraper 代码`；验收后五文件 sha256 与开始时一致（§0）。
- 未 commit、未 push。
- 已停止临时服务器（8097 / 8098）、删除 `.tmp-verify/` 与 `.playwright-mcp/`（见文末收尾命令输出）。

## 5. 证据文件

- `test-evidence/wave2-award-filter-17.png` — Award 深链 17 篇全带徽章
- `test-evidence/wave2-search-empty-datasets-ok.png` — 关键词命中 CT05 + 金光徽章
- `test-evidence/wave2-search-phrase-fail.png` — 全标题原句失配（风险 1 复现）
