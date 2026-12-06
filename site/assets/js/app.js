/* ClinProc · static-site frontend logic
   Loads JSON data -> builds Lunr index -> filter/search/sort/paginate.
   Pure client-side, no server dependency.

   v7 — two-view layout (Home + Browse), HF-style conference tabs,
   reliable multi-strategy search, English UI, pastel card tints. */

(() => {
  "use strict";

  // S9: 每页条数(30/50/100),用户选择存 localStorage,不写入 URL
  const PER_PAGE_DEFAULT = 30;
  const PAGE_SIZE_OPTIONS = [30, 50, 100];
  const PAGE_SIZE_KEY = "clinproc-page-size";
  const $ = (s) => document.querySelector(s);
  const THEME_KEY = "clinproc-theme";

  // S4/S5 display constants
  const TOP_AUTHORS = 30;          // 默认展示的 Top-N 作者 chip
  const AUTHOR_RESULT_CAP = 50;    // 作者搜索时最多展示的命中数
  const LANG_LABEL = { en: "English", zh: "Chinese", ja: "Japanese" };

  // ---- English conference blurbs (shown on home cards) ----
  const CONF_DESC = {
    "sugi": "SAS Users Group International — the legacy SAS user meeting (1976–2006), archived by SAS.",
    "pharmasug-us": "Pharmaceutical-industry SAS users group, US chapter. CDISC- and clinical-trial-focused.",
    "sgf": "SAS Global Forum — SAS's flagship worldwide conference (2007–2021), succeeded by SAS Innovate.",
    "phuse-eu": "PHUSE EU Connect — applied clinical research, data standards and statistical programming.",
    "phuse-us": "PHUSE US Connect — the North-American PHUSE workshop series.",
    "phuse-apac": "PHUSE APAC Connect — the Asia-Pacific edition of the PHUSE conference.",
    "r-pharma": "R/Pharma — R for pharmaceutical statistics and clinical programming.",
    "pharmasug-cn": "PharmaSUG China — regional proceedings, Chinese and English.",
    "phuse-css": "FDA/PHUSE Clinical Study Submission workshop — regulatory submission standards.",
    "mwsug": "MidWest SAS Users Group — regional SAS conference.",
    "sas-innovate": "SAS Innovate (2025–) — successor to SAS Global Forum; sessions hosted on GitHub.",
    "pharmasug-jp": "PharmaSUG Japan — regional proceedings, Japanese and English.",
    "wuss": "Western Users Group for SAS.",
    "sesug": "SouthEast SAS Users Group.",
    "nesug": "Northeast SAS Users Group.",
    "scsug": "SouthCentral SAS Users Group.",
    "seugi": "SAS European Users Group International.",
    "basug": "Boston Area SAS Users Group.",
    "pnwsug": "Pacific Northwest SAS Users Group.",
    "psi": "PSI — Statisticians in the Pharmaceutical Industry; conference abstracts with official PDFs (2025–).",
    "cdisc-interchange": "CDISC Interchange — global & regional conferences on clinical data standards, with presentation archives.",
    "user-r": "useR! — the international R user conference; talks, tutorials and abstracts.",
    "r-medicine": "R/Medicine — R for medical research, clinical data science and regulatory submissions.",
    "posit-conf": "posit::conf — Posit's annual R & open-source data science conference.",
    "sas-explore": "SAS Explore — SAS analytics & AI event.",
    "pharmarug-cn": "PharmaRUG China — R users group for the pharmaceutical industry.",
    "views": "VIEWS — European data-visualisation conference.",
  };

  // ---- resources view: category registry (order + tint) ----
  const RES_CATEGORIES = [
    { key: "standards", label: "Standards & Regulatory", tint: 0 },
    { key: "opensource", label: "Open Source & R Ecosystem", tint: 1 },
    { key: "community", label: "Communities & Organizations", tint: 2 },
    { key: "sas", label: "SAS & Vendor Resources", tint: 3 },
    { key: "learning", label: "Learning & Knowledge Hubs", tint: 4 },
  ];

  // ---- state ----
  const state = {
    papers: [],
    confs: [],
    idx: null,
    filters: {
      conf: new Set(), region: new Set(), year: new Set(),
      section: new Set(), event: new Set(), award: new Set(),
      author: new Set(), lang: new Set(),
    },
    onlyPdf: false,      // S5: 仅显示有 PDF 直链的论文
    authorQuery: "",     // S4: 作者搜索框(只影响 chip 列表,不影响结果集)
    authorIndex: null,   // S4: Map<author, count>,首次需要时聚合一次并缓存
    query: "",
    sort: "year-desc",
    page: 1,
    perPage: PER_PAGE_DEFAULT,   // S9: 每页条数(非 URL 状态)
    ready: false,
    view: "home",
    resources: [],
    resQuery: "",
    resTags: new Set(),
    codePrefixIndex: null,       // S7: 论文号前缀索引,首次需要时构建一次并缓存
    sugIndex: null,              // S7: 作者/会议/论文号建议索引(一次构建,复用)
  };

  // ---- utils ----
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
  // only allow http(s) links from data; everything else degrades to "#"
  const safeUrl = (u) => /^https?:\/\//i.test(u || "") ? u : "#";
  const toast = (msg) => {
    const t = $("#toast");
    t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => (t.hidden = true), 2600);
  };
  // PHUSE 的 SDE(单日区域活动)与 Data Transparency 在 CMS 里没有 stream/分类数据
  // (educational_category 为空),卡片上会缺“Topic / Section”。用 event 名称兜底,
  // 保证同类卡片都有分类徽章且不臆造不存在的 stream 名。
  const SECTION_FALLBACK = { SDE: "Single Day Event (SDE)", "Data Transparency": "Data Transparency (DT)" };
  const sectionLabel = (p) => p.section_name || SECTION_FALLBACK[p.event] || "";

  const haystack = (p) => p._hay || (p._hay = [
    p.title, (p.authors || []).join(" "), p.section_name, SECTION_FALLBACK[p.event] || "",
    p.conference_name, p.paper_code, p.abstract,
  ].join(" ").toLowerCase());
  // 字典序比较(比 localeCompare 快数十倍, 用于大列表排序;
  // 中文标题按码点序, 对本站点英文为主的 title 排序足够)
  const strCmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

  // S9: 读取持久化的每页条数;非法/缺失回退默认值
  function readPageSize() {
    try {
      const n = parseInt(localStorage.getItem(PAGE_SIZE_KEY) || "", 10);
      return PAGE_SIZE_OPTIONS.includes(n) ? n : PER_PAGE_DEFAULT;
    } catch { return PER_PAGE_DEFAULT; }
  }

  // S8: 作者排序键 —— 取首作者姓氏(去掉机构括号与称谓),空则排末尾
  function surnameOf(p) {
    const raw = (p.authors && p.authors[0]) || "";
    const name = raw.replace(/\([^)]*\)/g, " ").replace(/^(?:Dr|Mr|Mrs|Ms|Prof)\.?\s+/i, "").trim();
    if (!name) return "";
    const parts = name.split(/\s+/);
    return parts[parts.length - 1].toLowerCase();
  }

  // ---- V2: 尊重系统「减少动态效果」设置 ----
  // CSS 侧由 @media (prefers-reduced-motion: reduce) 处理;
  // JS 侧的平滑滚动与数字滚动必须自己判断,否则会覆盖 CSS 的 scroll-behavior。
  const prefersReducedMotion = () =>
    window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const scrollBehavior = () => (prefersReducedMotion() ? "auto" : "smooth");

  // ---- V5: 加载态骨架(四个视图同款) ----
  const SKELETON_COUNT = 8;
  const skeletonHtml = (n = SKELETON_COUNT) =>
    `<div class="skeleton-list">${
      Array.from({ length: n }, () => '<div class="skeleton-card" aria-hidden="true"></div>').join("")
    }</div>`;

  // ---- V5: 空状态注册表 ----
  // 按「为什么没有结果」分支,而不是按视图枚举。新增一种空状态只需在这里加一项,
  // 文案与可执行动作都集中在一处,渲染函数保持通用。
  // actions[].id 由 bind() 里的一个委托监听器统一分发。
  const EMPTY_STATES = {
    "search": {
      icon: "∅",
      title: "No papers match this search",
      desc: "Try different keywords, fewer words, or a paper code such as AP-011.",
      actions: [{ id: "clear-search", label: "Clear search" }],
    },
    "filter": {
      icon: "∅",
      title: "No papers match these filters",
      desc: "This combination of filters returns nothing. Remove one, or clear them all.",
      actions: [{ id: "clear-filters", label: "Clear all filters" }],
    },
    "search+filter": {
      icon: "∅",
      title: "No papers match this search within these filters",
      desc: "Relax the filters or change the keywords.",
      actions: [
        { id: "clear-search", label: "Clear search" },
        { id: "clear-filters", label: "Clear all filters" },
      ],
    },
    "resources-missing": {
      icon: "∅",
      title: "Resource list unavailable",
      desc: "The curated resource list could not be loaded.",
      actions: [{ id: "reload", label: "Retry" }],
    },
    "resources-nomatch": {
      icon: "∅",
      title: "No resources match",
      desc: "Clear a tag or change the keywords to widen the list.",
      actions: [], // 由调用方按当前激活的 tag / 关键词动态填充
    },
    "load-error": {
      icon: "⚠",
      title: "Data failed to load",
      desc: "The paper index could not be fetched. A local HTTP server is required — file:// cannot fetch JSON.",
      actions: [{ id: "reload", label: "Retry" }],
    },
  };

  const emptyHtml = (kind, extra = {}) => {
    const def = EMPTY_STATES[kind] || EMPTY_STATES["search"];
    const actions = extra.actions || def.actions;
    const desc = extra.desc || def.desc;
    return `<div class="empty-state" data-empty="${esc(kind)}">
      <div class="empty-icon">${def.icon}</div>
      <div class="empty-title">${esc(def.title)}</div>
      <div class="empty-desc">${esc(desc)}</div>
      ${actions.length ? `<div class="empty-actions">${
        actions.map((a) => `<button type="button" class="empty-btn" data-empty-act="${esc(a.id)}">${esc(a.label)}</button>`).join("")
      }</div>` : ""}
    </div>`;
  };

  function animateValue(el, end, duration = 900) {
    if (typeof end !== "number" || isNaN(end) || end === 0 || prefersReducedMotion()) {
      el.textContent = typeof end === "number" ? end.toLocaleString() : end;
      return;
    }
    const startTime = performance.now();
    function step(now) {
      const progress = Math.min((now - startTime) / duration, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      el.textContent = Math.floor(end * eased).toLocaleString();
      if (progress < 1) requestAnimationFrame(step);
      else el.textContent = end.toLocaleString();
    }
    requestAnimationFrame(step);
  }

  // ---- theme ----
  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.setAttribute("data-theme", saved || (prefersDark ? "dark" : "light"));
  }
  function toggleTheme() {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem(THEME_KEY, next);
  }

  // ---- data ----
  function showSkeleton() {
    const html = skeletonHtml();
    for (const sel of ["#results-list", "#resources-main"]) {
      const el = $(sel);
      if (el) el.innerHTML = html;
    }
    const count = $("#results-count");
    if (count) count.textContent = "Loading…";
  }

  async function load() {
    showSkeleton();
    // 先按当前 hash 切到目标视图(此时 state.ready 为 false,只切视图不渲染数据),
    // 这样 #/browse / #/resources 首屏就能看到骨架,而不是先闪一下首页。
    route();
    try {
      const [pRes, cRes] = await Promise.all([
        fetch("data/papers.json"),
        fetch("data/conferences.json"),
      ]);
      if (!pRes.ok) throw new Error("failed to load papers.json");
      state.papers = await pRes.json();
      state.confs = cRes.ok ? await cRes.json() : [];
      // Award 数据是独立文件 {paper_id: label};缺失/损坏时静默降级为空映射,
      // 绝不能影响 papers.json 主流程。
      let awardMap = {};
      try {
        const aRes = await fetch("data/awards.json");
        if (aRes.ok) {
          const raw = await aRes.json();
          if (raw && typeof raw === "object" && !Array.isArray(raw)) awardMap = raw;
        }
      } catch (e) {
        console.warn("[awards] unavailable, continuing without badges:", e);
      }
      state.awardMap = awardMap;
      // S4: 作者比对走预构建的 Set(沿用 _hay 的「一次算好挂到记录上」模式),
      // 避免每次筛选对 authors 数组做 O(n·a) 的 includes 扫描。
      // 同一次遍历顺便收集各维度的合法值域,供 S1 的 URL 非法值过滤使用。
      const domains = { region: new Set(), year: new Set(), section: new Set(), event: new Set(), award: new Set(), lang: new Set() };
      let awardedHits = 0;
      for (const p of state.papers) {
        if (!p._authorsSet) p._authorsSet = new Set(p.authors || []);
        if (p.region) domains.region.add(p.region);
        if (p.year) domains.year.add(String(p.year));
        const secLabel = sectionLabel(p);
        if (secLabel) domains.section.add(secLabel);
        if (p.event) domains.event.add(p.event);
        if (p.lang) domains.lang.add(p.lang);
        const label = awardMap[p.id];
        if (label) { p._award = label; domains.award.add(label); awardedHits += 1; }
      }
      const orphanAwards = Object.keys(awardMap).length - awardedHits;
      if (orphanAwards > 0) {
        console.warn(`[awards] ${orphanAwards} award id(s) not present in papers.json — ignored`);
      }
      state.validDomains = domains;
      state.authorIndex = null; // 延迟聚合(见 authorCounts)
      // optional curated resource list (drives the Resources view)
      try {
        const rRes = await fetch("data/resources.json");
        state.resources = rRes.ok ? await rRes.json() : [];
      } catch { state.resources = []; }
      // stable tint per conference (index in conferences.json)
      state.confs.forEach((c, i) => { c.tint = i % 8; });
      // 先渲染首屏(统计/最新/会议卡片), 搜索索引推迟到空闲时构建:
      // 避免 lunr 逐条 add 17k 条阻塞首屏白屏; 索引就绪前搜索走子串兜底。
      renderStats();
      renderTrending();
      renderConfGrid();
      publishStats();
      state.ready = true;
      route();
      scheduleIndexBuild();
    } catch (e) {
      console.error(e);
      $("#results-count").textContent = "Data failed to load";
      const html = emptyHtml("load-error", { desc: `${e.message}. ${EMPTY_STATES["load-error"].desc}` });
      $("#results-list").innerHTML = html;
      const resMain = $("#resources-main");
      if (resMain) resMain.innerHTML = html;
      toast("Data failed to load");
    }
  }

  // ---- Lunr index ----
  function buildIndex() {
    if (typeof lunr === "undefined") { toast("Search engine unavailable — filters only"); return; }
    state.idx = lunr(function () {
      this.ref("id");
      this.field("title", { boost: 4 });
      this.field("authors", { boost: 3 });
      this.field("section_name", { boost: 2 });
      this.field("conference_name", { boost: 2 });
      this.field("paper_code", { boost: 2 });
      this.field("abstract");
      for (const p of state.papers) {
        this.add({
          id: p.id,
          title: p.title || "",
          authors: (p.authors || []).join("; "),
          section_name: sectionLabel(p),
          conference_name: p.conference_name || "",
          paper_code: (p.paper_code || "").replace(/[^\w]/g, " "),
          abstract: p.abstract || "",
        });
      }
    });
  }

  // ---- 首屏动画完成后构建索引(不阻塞首屏渲染) ----
  function scheduleIndexBuild() {
    if (typeof lunr === "undefined") return;
    const run = () => {
      if (state.idx) return;
      buildIndex();
      // S1: 深链接可能带着 ?q= 直接进来,此时索引尚未就绪,apply() 走的是子串兜底,
      // 结果集与索引就绪后的搜索不一致。索引建好后重跑一次,让带查询的视图收敛到
      // 与「输入框搜索」相同的权威结果集(刷新/复制链接后结果稳定)。
      if (state.ready && state.query.trim() && state.view === "browse") apply();
    };
    // 延迟到首屏 count-up 动画(900ms)结束后再构建,
    // 避免 2s+ 的同步索引构建阻塞 rAF 动画与首屏交互;
    // 索引就绪前搜索自动走 haystack 子串兜底。
    setTimeout(run, 1500);
  }

  // ---- search: AND-terms -> OR-terms -> substring fallback, plus code/phrase boosts ----
  function doSearch(q, base) {
    const raw = q.toLowerCase().split(/\s+/).map((t) => t.trim()).filter(Boolean);
    if (!raw.length) return { list: base, mode: null, scores: null };
    const full = raw.join(" ");

    const phraseHits = new Set();
    const codeHits = new Set();
    const codeToks = raw.map((t) => t.replace(/[^\w-]/g, "")).filter((t) => t.length >= 4 && /\d/.test(t) && /[a-z]/.test(t));
    for (const p of base) {
      if (haystack(p).includes(full)) phraseHits.add(p.id);
      const code = (p.paper_code || "").toLowerCase();
      if (code && codeToks.some((t) => code.includes(t))) codeHits.add(p.id);
    }

    // 停用词(与 lunr 索引管线同一份词表):"for/the/of" 这类词在索引里被丢弃,
    // 用它们拼 all-terms 查询会整体无命中;带 "*" 通配又会命中成千上万条,
    // 把真正含完整标题的论文挤出首屏。因此查询拆两级:
    //   实义词 -> 全词命中;只剩停用词时 -> 原词全词命中;再不行 -> 任一词通配。
    const isStop = (t) => {
      if (typeof lunr === "undefined" || typeof lunr.stopWordFilter !== "function") return false;
      try { return !lunr.stopWordFilter(t); } catch { return false; }
    };

    let scores = null, mode = "all-terms";
    if (state.idx) {
      // split "AP-011:" into [ap, 011] so code fragments reach the index
      const terms = [];
      for (const t of raw) for (const w of t.replace(/[^\w]/g, " ").split(/\s+/)) if (w.length >= 2) terms.push(w);
      const content = terms.filter((t) => !isStop(t));
      const search = (clauses) => {
        try {
          const r = state.idx.search(clauses);
          return r.length ? new Map(r.map((x) => [x.ref, x.score])) : null;
        } catch { return null; }
      };
      // 1) 实义词全部命中(词干化,不加通配)
      if (content.length) { scores = search(content.map((t) => `+${t}`).join(" ")); }
      // 2) 全部原词命中(查询里只剩停用词时才与 1 不同)
      if (!scores && terms.length && content.length !== terms.length) {
        scores = search(terms.map((t) => `+${t}`).join(" "));
      }
      // 3) 放宽为任一词前缀命中,保证总有结果
      if (!scores && terms.length) {
        scores = search(terms.map((t) => `${t}*`).join(" "));
        if (scores) mode = "any-term";
      }
    }

    let list;
    if (scores) {
      for (const p of base) {
        if (codeHits.has(p.id) && !scores.has(p.id)) scores.set(p.id, 0.5);
        // 完整短语命中即便没进索引结果也保留:scoreOf 会再给它 +100,置顶
        if (phraseHits.has(p.id) && !scores.has(p.id)) scores.set(p.id, 0.5);
      }
      list = base.filter((p) => scores.has(p.id));
    } else {
      mode = "keywords";
      list = base.filter((p) => raw.every((t) => haystack(p).includes(t)));
      if (!list.length) { // relax: any term
        list = base.filter((p) => raw.some((t) => haystack(p).includes(t)));
        mode = "keywords-any";
      }
    }
    return { list, mode, scores, phraseHits, codeHits };
  }

  // ---- update-history hook ----
  // 一次 O(n) 遍历把 added_at 聚合为月度统计并发布到全局,供 changelog.js 消费。
  // 复用已解析的 state.papers,不额外请求/解析 papers.json。
  function publishStats() {
    const buckets = new Map();
    for (const p of state.papers) {
      const at = p.added_at;
      if (!at) continue;
      const month = at.slice(0, 7);
      let b = buckets.get(month);
      if (!b) {
        b = { month, count: 0, last: "", confs: new Set() };
        buckets.set(month, b);
      }
      b.count += 1;
      const day = at.slice(0, 10);
      if (day > b.last) b.last = day;
      if (p.conference) b.confs.add(p.conference);
    }
    const monthly = [...buckets.values()]
      .sort((a, b) => strCmp(b.month, a.month))
      .map((b) => ({ month: b.month, count: b.count, last: b.last, confs: b.confs.size }));
    window.ClinProcStats = { monthly, total: state.papers.length };
    document.dispatchEvent(new CustomEvent("clinproc:stats"));
  }

  // ---- stats / trending ----
  function renderStats() {
    const ps = state.papers;
    const years = ps.map((p) => p.year).filter(Boolean);
    animateValue($("#stat-papers"), ps.length);
    animateValue($("#stat-confs"), new Set(ps.map((p) => p.conference)).size);
    $("#stat-years").textContent = years.length ? `${Math.min(...years)}–${Math.max(...years)}` : "—";
    const latest = ps.map((p) => p.added_at || "").filter(Boolean).sort().pop();
    $("#stat-updated").textContent = latest ? latest.slice(0, 10) : "—";
  }

  function renderTrending() {
    const box = $("#trending-list");
    if (!box) return;
    const now = Date.now();
    const latest = [...state.papers]
      .filter((p) => p.added_at)
      .sort((a, b) => strCmp(b.added_at, a.added_at))
      .slice(0, 6);
    if (!latest.length) { box.closest(".trending").style.display = "none"; return; }
    $("#trending-sub").textContent = `last updated ${latest[0].added_at.slice(0, 10)}`;
    box.innerHTML = latest.map((p, i) => {
      const isNew = now - Date.parse(p.added_at) < 14 * 864e5;
      const href = safeUrl(p.pdf_url || p.source_url);
      const tint = confTint(p.conference);
      return `<a class="trend-card tint-${tint}" href="${esc(href)}" target="_blank" rel="noopener">
        <span class="trend-rank">${String(i + 1).padStart(2, "0")}</span>
        <span class="trend-conf">${esc(p.conference_name)} ${p.year || ""}</span>
        <span class="trend-title">${esc(p.title)}</span>
        <span class="trend-meta">
          ${isNew ? `<span class="trend-new">NEW</span>` : ""}
          ${p.authors && p.authors.length ? esc(p.authors[0]) + (p.authors.length > 1 ? " et al." : "") : ""}
          ${p.pdf_url ? "· PDF" : ""}
        </span>
      </a>`;
    }).join("");
  }

  const confTint = (code) => {
    const c = state.confs.find((x) => x.code === code);
    return c ? c.tint : 0;
  };

  // ---- home: conference cards ----
  // 已收录的卡片进入 Tab 序列(role=button + tabindex=0),键盘激活走
  // bind() 里的 [data-key-act] 委托监听;未收录的卡片不可交互,不进 Tab 序列。
  function renderConfGrid() {
    const grid = $("#conf-grid");
    grid.innerHTML = state.confs.map((c) => {
      const yr = c.year_min && c.year_max ? `${c.year_min}–${c.year_max}` : (c.year_min || "—");
      const status = c.implemented
        ? `<div class="conf-status ready">● indexed</div>`
        : `<div class="conf-status todo">○ planned</div>`;
      const a11y = c.implemented
        ? `role="button" tabindex="0" data-key-act aria-label="Browse ${esc(c.name)} papers"`
        : `role="button" aria-disabled="true"`;
      return `<div class="conf-card tint-${c.tint} ${c.implemented ? "" : "disabled"}" data-conf="${esc(c.code)}" ${a11y}>
        <div class="conf-name">${esc(c.name)}</div>
        ${status}
        <div class="conf-desc">${esc(CONF_DESC[c.code] || "Regional user-group proceedings.")}</div>
        <div class="conf-region">${esc(c.region)} · ${esc(c.lang)}</div>
        <div class="conf-stat"><span><b>${c.count.toLocaleString()}</b> papers</span><span>${yr}</span></div>
      </div>`;
    }).join("");
    grid.querySelectorAll(".conf-card").forEach((card) => {
      card.addEventListener("click", () => {
        if (card.classList.contains("disabled")) return;
        location.hash = `#/browse/${card.dataset.conf}`;
      });
    });
  }

  // ---- resources view: tag chips + keyword filter over resources.json ----
  function renderResources() {
    const main = $("#resources-main");
    if (!state.resources.length) {
      main.innerHTML = emptyHtml("resources-missing");
      return;
    }
    const q = state.resQuery.trim().toLowerCase();
    const tags = state.resTags;
    const items = state.resources.filter((r) => {
      if (tags.size && !(r.tags || []).some((t) => tags.has(t))) return false;
      if (q) {
        const hay = `${r.name} ${r.desc} ${(r.tags || []).join(" ")}`.toLowerCase();
        if (!q.split(/\s+/).every((t) => hay.includes(t))) return false;
      }
      return true;
    });

    const tagMap = {};
    for (const r of state.resources) for (const t of r.tags || []) tagMap[t] = (tagMap[t] || 0) + 1;
    const chipBox = $("#res-tag-chips");
    chipBox.innerHTML = Object.entries(tagMap).sort((a, b) => b[1] - a[1]).map(([t, c]) =>
      `<span class="chip ${tags.has(t) ? "active" : ""}" data-tag="${esc(t)}" role="button" tabindex="0" data-key-act aria-pressed="${tags.has(t)}">${esc(t)}<span class="chip-count">${c}</span></span>`).join("");
    chipBox.querySelectorAll(".chip").forEach((ch) => ch.addEventListener("click", () => {
      const t = ch.dataset.tag;
      if (tags.has(t)) tags.delete(t); else tags.add(t);
      renderResources();
    }));

    if (!items.length) {
      const actions = [];
      if (tags.size) actions.push({ id: "clear-res-tags", label: `Clear ${tags.size} tag${tags.size === 1 ? "" : "s"}` });
      if (q) actions.push({ id: "clear-res-query", label: "Clear keywords" });
      main.innerHTML = emptyHtml("resources-nomatch", { actions });
      return;
    }

    main.innerHTML = RES_CATEGORIES.map((cat) => {
      const list = items.filter((r) => r.category === cat.key);
      if (!list.length) return "";
      return `<section class="res-section">
        <div class="res-section-head">
          <h2 class="res-section-title">${esc(cat.label)}</h2>
          <span class="res-section-count">${list.length}</span>
        </div>
        <div class="res-grid">${list.map((r) => `
          <a class="res-card tint-${cat.tint}" href="${esc(safeUrl(r.url))}" target="_blank" rel="noopener">
            <span class="res-name">${esc(r.name)}<svg class="res-ext" viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6M15 3h6v6M10 14L21 3"/></svg></span>
            <span class="res-desc">${esc(r.desc)}</span>
            <span class="res-tags">${(r.tags || []).map((t) => `<span class="res-tag">${esc(t)}</span>`).join("")}${r.lang ? `<span class="res-lang">${esc(r.lang)}</span>` : ""}</span>
          </a>`).join("")}
        </div>
      </section>`;
    }).join("");
  }

  // ---- browse: conference tab strip (HF-style secondary nav) ----
  // S2: 会议为多选。tab 点击 = 切换该会议(不是替换);「All conferences」= 清空。
  // active 判定 = 集合包含;计数与 tint 保持原样。
  function renderTabs() {
    const bar = $("#conf-tabs");
    const items = [{ key: "", label: "All conferences", count: state.papers.length }]
      .concat(state.confs.filter((c) => c.implemented).map((c) => ({
        key: c.code, label: c.name, count: c.count, tint: c.tint,
      })));
    const conf = state.filters.conf;
    bar.innerHTML = items.map((it) => {
      const on = it.key === "" ? conf.size === 0 : conf.has(it.key);
      return `<button class="conf-tab ${on ? "active" : ""} ${it.tint !== undefined ? "tint-" + it.tint : ""}" data-key="${esc(it.key)}" aria-pressed="${on}">
        ${esc(it.label)}<span class="chip-count">${(it.count || 0).toLocaleString()}</span>
      </button>`;
    }).join("");
    bar.querySelectorAll(".conf-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        const key = tab.dataset.key;
        if (!key) state.filters.conf = new Set();
        else if (state.filters.conf.has(key)) state.filters.conf.delete(key);
        else state.filters.conf.add(key);
        state.page = 1;
        urlPush = true;
        renderTabs(); renderFilters(); apply();
      });
    });
  }

  // ---- filters (cascading) ----
  // 所有维度都是一次线性遍历;excludeDim 用于计算该维度的级联计数(排除自身)。
  // author 用记录上的 _authorsSet 求交集,避免嵌套扫描。
  function matchOne(p, excludeDim) {
    if (excludeDim !== "conf" && state.filters.conf.size && !state.filters.conf.has(p.conference)) return false;
    if (excludeDim !== "region" && state.filters.region.size && !state.filters.region.has(p.region)) return false;
    if (excludeDim !== "year" && state.filters.year.size && !state.filters.year.has(String(p.year))) return false;
    if (excludeDim !== "section" && state.filters.section.size && !state.filters.section.has(sectionLabel(p))) return false;
    if (excludeDim !== "event" && state.filters.event.size && !state.filters.event.has(p.event)) return false;
    if (excludeDim !== "award" && state.filters.award.size && !state.filters.award.has(p._award || "")) return false;
    if (excludeDim !== "lang" && state.filters.lang.size && !state.filters.lang.has(p.lang)) return false;
    if (excludeDim !== "author" && state.filters.author.size) {
      const set = p._authorsSet || (p._authorsSet = new Set(p.authors || []));
      let hit = false;
      for (const a of state.filters.author) if (set.has(a)) { hit = true; break; }
      if (!hit) return false;
    }
    if (excludeDim !== "pdf" && state.onlyPdf && !p.pdf_url) return false;
    return true;
  }

  function getFilteredPapers(excludeDim) {
    return state.papers.filter((p) => matchOne(p, excludeDim));
  }

  // S4: 作者 -> 论文数 聚合只做一次(数据加载后不变),之后所有渲染复用。
  function authorCounts() {
    if (state.authorIndex) return state.authorIndex;
    const map = new Map();
    for (const p of state.papers) {
      if (!p.authors || !p.authors.length) continue;
      const seen = p._authorsSet || (p._authorsSet = new Set(p.authors));
      for (const a of seen) map.set(a, (map.get(a) || 0) + 1);
    }
    state.authorIndex = map;
    return map;
  }

  function renderFilters() {
    // S3: event 组可见性由「当前会议范围」决定(浏览 phuse-* 时显示,纯非 PHUSE 会议隐藏);
    // 不用最终结果集判断,否则搜索无命中时会误判为「无 event 数据」而清掉 URL 里的 event。
    const eventGroup = $("#filter-event")?.closest(".filter-group");
    const confScopeHasEvent = state.papers.some(
      (p) => p.event && (!state.filters.conf.size || state.filters.conf.has(p.conference)),
    );
    if (!confScopeHasEvent && state.filters.event.size) state.filters.event = new Set();
    // 计数仍按级联口径(排除 event 自身)
    const eventMap = {};
    if (confScopeHasEvent) {
      for (const p of getFilteredPapers("event")) if (p.event) eventMap[p.event] = (eventMap[p.event] || 0) + 1;
    }

    const regionBase = getFilteredPapers("region");
    const regionMap = {};
    for (const p of regionBase) regionMap[p.region || "Other"] = (regionMap[p.region || "Other"] || 0) + 1;
    renderChips("#filter-region", Object.entries(regionMap).map(([k, v]) => ({
      key: k, label: k, count: v,
    })).sort((a, b) => b.count - a.count), state.filters.region);

    const yearBase = getFilteredPapers("year");
    const yearMap = {};
    for (const p of yearBase) if (p.year) yearMap[p.year] = (yearMap[p.year] || 0) + 1;
    renderChips("#filter-year", Object.entries(yearMap).map(([k, v]) => ({
      key: k, label: k, count: v,
    })).sort((a, b) => Number(b.key) - Number(a.key)), state.filters.year);

    const secBase = getFilteredPapers("section");
    const secMap = {};
    for (const p of secBase) { const s = sectionLabel(p); if (s) secMap[s] = (secMap[s] || 0) + 1; }
    renderChips("#filter-section", Object.entries(secMap).map(([k, v]) => ({
      key: k, label: k, count: v,
    })).sort((a, b) => b.count - a.count), state.filters.section);

    if (eventGroup) {
      const wasHidden = eventGroup.hidden;
      eventGroup.hidden = !confScopeHasEvent;
      if (confScopeHasEvent && wasHidden) eventGroup.classList.remove("collapsed"); // 首次出现时展开
      if (confScopeHasEvent) {
        const items = Object.entries(eventMap).map(([k, v]) => ({ key: k, label: k, count: v }))
          .sort((a, b) => b.count - a.count);
        // 已选中但当前被其它筛选归零的 event 仍要显示,便于取消
        for (const k of state.filters.event) {
          if (!items.some((it) => it.key === k)) items.unshift({ key: k, label: k, count: 0 });
        }
        renderChips("#filter-event", items, state.filters.event);
      } else {
        $("#filter-event").innerHTML = "";
      }
    }

    // Award 组:可见性同样由「当前会议范围内是否存在获奖论文」决定;
    // 隐藏时清空已选 award,避免 URL 里残留不可见条件。计数按级联口径(排除 award 自身)。
    const awardGroup = $("#filter-award")?.closest(".filter-group");
    const confScopeHasAward = state.papers.some(
      (p) => p._award && (!state.filters.conf.size || state.filters.conf.has(p.conference)),
    );
    if (!confScopeHasAward && state.filters.award.size) state.filters.award = new Set();
    const awardMap2 = {};
    if (confScopeHasAward) {
      for (const p of getFilteredPapers("award")) if (p._award) awardMap2[p._award] = (awardMap2[p._award] || 0) + 1;
    }
    if (awardGroup) {
      const wasHidden = awardGroup.hidden;
      awardGroup.hidden = !confScopeHasAward;
      if (confScopeHasAward && wasHidden) awardGroup.classList.remove("collapsed"); // 首次出现时展开
      if (confScopeHasAward) {
        const items = Object.entries(awardMap2).map(([k, v]) => ({ key: k, label: k, count: v }))
          .sort((a, b) => b.count - a.count);
        for (const k of state.filters.award) {
          if (!items.some((it) => it.key === k)) items.unshift({ key: k, label: k, count: 0 });
        }
        renderChips("#filter-award", items, state.filters.award);
      } else {
        $("#filter-award").innerHTML = "";
      }
    }

    // S5: 语言维度(值固定为数据实际出现的 en/zh/ja,计数级联)
    const langBase = getFilteredPapers("lang");
    const langMap = {};
    for (const p of langBase) if (p.lang) langMap[p.lang] = (langMap[p.lang] || 0) + 1;
    renderChips("#filter-lang", Object.entries(langMap).map(([k, v]) => ({
      key: k, label: LANG_LABEL[k] || k, count: v,
    })).sort((a, b) => b.count - a.count), state.filters.lang);

    // S4: 作者组件(Top-N + 搜索框)
    renderAuthorChips();

    // S5: PDF 开关的选中态与当前可见集合计数
    const pdfToggle = $("#filter-pdf");
    if (pdfToggle) {
      pdfToggle.setAttribute("aria-pressed", state.onlyPdf ? "true" : "false");
      pdfToggle.classList.toggle("active", state.onlyPdf);
    }

    updateFilterGroupCounts();
  }

  // S4: 作者 chip。默认按论文数降序取 Top-N;搜索时在完整作者索引上过滤。
  // 计数采用级联口径:排除 author 自身后,统计每个作者在当前其它筛选下的论文数,
  // 与 region/year 等维度一致。搜索词不会缩小计数口径(S4 要求能搜到全部 11k 作者)。
  function renderAuthorChips() {
    const box = $("#filter-author");
    if (!box) return;
    const globalCounts = authorCounts();          // 全量作者(用于搜索命中与排序)
    const q = state.authorQuery.trim().toLowerCase();
    // 仅当存在「其它维度」筛选时才需要重算级联计数;否则直接复用全量聚合,
    // 避免每次渲染都对 17k 条记录重扫一遍(性能预算)。
    const otherActive = state.filters.conf.size || state.filters.region.size ||
      state.filters.year.size || state.filters.section.size ||
      state.filters.event.size || state.filters.award.size ||
      state.filters.lang.size || state.filters.author.size || state.onlyPdf;
    let countOf;
    if (otherActive) {
      const base = getFilteredPapers("author"); // 排除自身 → 级联计数口径
      const cascCounts = new Map();
      for (const p of base) {
        const set = p._authorsSet || (p._authorsSet = new Set(p.authors || []));
        for (const a of set) cascCounts.set(a, (cascCounts.get(a) || 0) + 1);
      }
      countOf = (a) => (cascCounts.has(a) ? cascCounts.get(a) : 0);
    } else {
      countOf = (a) => globalCounts.get(a) || 0;
    }

    let candidates;
    if (q) {
      candidates = [...globalCounts.keys()].filter((a) => a.toLowerCase().includes(q));
    } else {
      candidates = [...globalCounts.keys()]
        .sort((a, b) => (countOf(b) - countOf(a)) || strCmp(a, b))
        .slice(0, TOP_AUTHORS);
    }
    const arr = candidates
      .map((a) => ({ key: a, label: a, count: countOf(a), global: globalCounts.get(a) || 0 }))
      .filter((x) => x.count > 0 || state.filters.author.has(x.key));
    if (q) arr.sort((a, b) => b.count - a.count || b.global - a.global || strCmp(a.key, b.key));

    const truncated = q && arr.length > AUTHOR_RESULT_CAP;
    const shown = truncated ? arr.slice(0, AUTHOR_RESULT_CAP) : arr;
    const hint = $("#filter-author-hint");
    if (hint) {
      hint.textContent = q
        ? (arr.length ? `${arr.length} author${arr.length === 1 ? "" : "s"}${truncated ? ` · showing first ${AUTHOR_RESULT_CAP}` : ""}` : "no matching authors")
        : `Top ${Math.min(TOP_AUTHORS, globalCounts.size)} by paper count · search to see all`;
    }
    // 已选但不在当前展示窗口里的作者,补一个 chip 以便取消
    const shownKeys = new Set(shown.map((x) => x.key));
    const extra = [...state.filters.author]
      .filter((k) => !shownKeys.has(k))
      .map((k) => ({ key: k, label: k, count: countOf(k) }));
    renderChips("#filter-author", extra.concat(shown), state.filters.author);
  }

  function updateFilterGroupCounts() {
    for (const [dim, sel] of [
      ["region", "#filter-region"], ["year", "#filter-year"], ["section", "#filter-section"],
      ["event", "#filter-event"], ["award", "#filter-award"],
      ["author", "#filter-author"], ["lang", "#filter-lang"], ["pdf", "#filter-pdf"],
    ]) {
      const group = document.querySelector(sel)?.closest(".filter-group");
      if (!group) continue;
      const count = dim === "pdf" ? (state.onlyPdf ? 1 : 0) : state.filters[dim].size;
      const badge = group.querySelector(".filter-active-count");
      if (badge) {
        badge.textContent = count > 0 ? count : "";
        badge.style.display = count > 0 ? "" : "none";
      }
      if (count > 0) group.classList.remove("collapsed");
      const constrained = getFilteredPapers(dim).length < state.papers.length && count === 0;
      group.classList.toggle("filter-constrained", constrained);
    }
    renderActiveBar();
  }

  function renderActiveBar() {
    const bar = $("#filter-active-bar");
    if (!bar) return;
    const tags = [];
    const dimLabels = {
      conf: "Conference", region: "Region", year: "Year", section: "Topic",
      event: "Event", award: "Award", author: "Author", lang: "Language",
    };
    const nameOf = (dim, key) => dim === "conf"
      ? (state.confs.find((c) => c.code === key)?.name || key)
      : dim === "lang" ? (LANG_LABEL[key] || key) : key;
    for (const [dim, label] of Object.entries(dimLabels)) {
      for (const key of state.filters[dim]) {
        tags.push(`<span class="filter-tag" data-dim="${dim}" data-key="${esc(key)}" role="button" tabindex="0" data-key-act aria-label="Remove ${label} filter ${esc(nameOf(dim, key))}"><span class="filter-tag-cat">${label}:</span>${esc(nameOf(dim, key))} ×</span>`);
      }
    }
    if (state.onlyPdf) {
      tags.push(`<span class="filter-tag" data-dim="pdf" role="button" tabindex="0" data-key-act aria-label="Remove PDF-only filter"><span class="filter-tag-cat">PDF:</span>Only ×</span>`);
    }
    bar.innerHTML = tags.join("");
    bar.querySelectorAll(".filter-tag").forEach((tag) => {
      tag.addEventListener("click", () => {
        const dim = tag.dataset.dim, key = tag.dataset.key;
        urlPush = true;
        if (dim === "conf") { state.filters.conf.delete(key); }
        else if (dim === "pdf") { state.onlyPdf = false; }
        else { state.filters[dim].delete(key); }
        state.page = 1;
        renderTabs(); renderFilters(); apply();
      });
    });
  }

  function renderChips(selector, items, activeSet) {
    const el = $(selector);
    if (!items.length) { el.innerHTML = `<span style="font-size:12px;color:var(--text-faint)">no data</span>`; return; }
    el.innerHTML = items.map((it) => {
      const on = activeSet.has(it.key);
      const active = on ? "active" : "";
      const label = it.label.length > 26 ? it.label.slice(0, 25) + "…" : it.label;
      return `<span class="chip ${active}" data-key="${esc(it.key)}" role="button" tabindex="0" data-key-act aria-pressed="${on}">${esc(label)}<span class="chip-count">${it.count.toLocaleString()}</span></span>`;
    }).join("");
    el.querySelectorAll(".chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        const k = chip.dataset.key;
        if (activeSet.has(k)) activeSet.delete(k); else activeSet.add(k);
        state.page = 1;
        urlPush = true;
        renderFilters();
        apply();
      });
    });
  }

  // ---- apply: search + filter + sort + paginate ----
  function apply() {
    let list = state.papers;
    let search = null;

    const q = state.query.trim();
    if (q) {
      search = doSearch(q, list);
      list = search.list;
      if (state.sort === "year-desc" || state.sort === "relevance") {
        // searching defaults to relevance ordering
        state.sort = "relevance";
        const sel = $("#sort"); if (sel) sel.value = "relevance";
      }
    }

    list = list.filter((p) => matchOne(p, null));

    list = [...list];
    const sort = state.sort;
    if (sort === "relevance" && search && search.scores) {
      list.sort((a, b) => scoreOf(b, search) - scoreOf(a, search));
    } else if (sort === "relevance") {
      list.sort((a, b) => (b.year || 0) - (a.year || 0) || strCmp(a.title, b.title));
    } else if (sort === "year-desc") {
      list.sort((a, b) => (b.year || 0) - (a.year || 0) || strCmp(a.title, b.title));
    } else if (sort === "year-asc") {
      list.sort((a, b) => (a.year || 0) - (b.year || 0) || strCmp(a.title, b.title));
    } else if (sort === "title") {
      list.sort((a, b) => strCmp(a.title || "", b.title || ""));
    } else if (sort === "author") {
      // S8: 首作者姓氏排序,无作者排末尾,同姓按标题(稳定)
      list.sort((a, b) => {
        const ka = surnameOf(a), kb = surnameOf(b);
        if (!ka !== !kb) return ka ? -1 : 1;
        return strCmp(ka, kb) || strCmp(a.title || "", b.title || "");
      });
    } else if (sort === "conference") {
      // S8: 会议名 → 年份降序 → 标题(稳定)
      list.sort((a, b) =>
        strCmp((a.conference_name || "").toLowerCase(), (b.conference_name || "").toLowerCase()) ||
        (b.year || 0) - (a.year || 0) || strCmp(a.title || "", b.title || ""));
    } else if (sort === "recent") {
      // S8: 收录时间降序(ISO 串可直接比较),缺失排末尾 → 标题(稳定)
      list.sort((a, b) => strCmp(b.added_at || "", a.added_at || "") || strCmp(a.title || "", b.title || ""));
    }

    renderResults(list, q, search);
    updateFilterCount();
    if (state.view === "browse") {
      state.page = Math.min(state.page, Math.ceil(list.length / state.perPage) || 1);
      syncUrl();
    }
  }

  function scoreOf(p, search) {
    let s = search.scores ? (search.scores.get(p.id) || 0) : 0;
    if (search.phraseHits && search.phraseHits.has(p.id)) s += 100;
    if (search.codeHits && search.codeHits.has(p.id)) s += 60;
    // every alphabetic query term present in the title = strong match
    const q = state.query.trim().toLowerCase();
    if ((p.title || "").toLowerCase().includes(q)) s += 40;
    const titleL = (p.title || "").toLowerCase();
    const alpha = q.split(/[^a-z]+/).filter((t) => t.length >= 3);
    if (alpha.length && alpha.every((t) => titleL.includes(t))) s += 30;
    return s;
  }

  function renderResults(list, q, search) {
    const countEl = $("#results-count");
    let label;
    if (q) {
      const modeNote = search && search.mode === "keywords" ? " · keyword match"
        : search && search.mode === "keywords-any" ? " · partial keyword match"
        : search && search.mode === "any-term" ? " · some terms matched" : "";
      label = `<b>${list.length.toLocaleString()}</b> result${list.length === 1 ? "" : "s"} for “${esc(q)}”${modeNote}`;
      if (hasActiveFilters()) label += ` · within current filters`;
    } else {
      label = `<b>${list.length.toLocaleString()}</b> papers${hasActiveFilters() ? ` · filtered from ${state.papers.length.toLocaleString()}` : ""}`;
    }
    countEl.innerHTML = label;

    const pages = Math.ceil(list.length / state.perPage) || 1;
    if (state.page > pages) state.page = 1;
    const start = (state.page - 1) * state.perPage;
    const slice = list.slice(start, start + state.perPage);

    const box = $("#results-list");
    if (!slice.length) {
      // 按「为什么没结果」分支:纯搜索 / 纯筛选 / 搜索+筛选,文案与动作各不相同
      const kind = q ? (hasActiveFilters() ? "search+filter" : "search") : "filter";
      box.innerHTML = emptyHtml(kind);
      $("#pager").hidden = true;
      return;
    }

    const pdfIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3v5h5M14 3H6a2 2 0 00-2 2v14a2 2 0 002 2h12a2 2 0 002-2V8z"/></svg>`;
    box.innerHTML = slice.map((p, i) => {
      const href = safeUrl(p.pdf_url || p.source_url);
      const tldr = (p.abstract || "").replace(/\s+/g, " ").trim();
      const tint = confTint(p.conference);
      // snapshot consumed by the favorites module (star button)
      const favData = esc(JSON.stringify({
        id: p.id, title: p.title || "", authors: p.authors || [],
        conference: p.conference || "", conference_name: p.conference_name || "",
        section_name: sectionLabel(p), region: p.region || "",
        year: p.year || null, paper_code: p.paper_code || "",
        pdf_url: p.pdf_url || "", source_url: p.source_url || "",
      }));
      return `
      <a class="paper-card tint-${tint}" data-fav="${favData}" href="${esc(href)}" target="_blank" rel="noopener" style="animation-delay:${Math.min(i * 25, 300)}ms">
        <div class="paper-title">${esc(p.title)}</div>
        ${p.authors && p.authors.length ? `<div class="paper-authors">${esc(p.authors.join("; "))}</div>` : ""}
        ${tldr ? `<div class="paper-tldr"><b>TLDR</b>${esc(tldr.slice(0, 220))}${tldr.length > 220 ? "…" : ""}</div>` : ""}
        <div class="paper-meta">
          <span class="badge badge-conf">${esc(p.conference_name)}</span>
          ${sectionLabel(p) ? `<span class="badge badge-section">${esc(sectionLabel(p))}</span>` : ""}
          ${p.year ? `<span class="badge badge-year">${p.year}</span>` : ""}
          ${p._award ? `<span class="badge badge-award">${esc(p._award)}</span>` : ""}
          <span class="paper-code">${esc(p.paper_code)}</span>
          <span class="paper-pdf ${p.pdf_url ? "" : "nopdf"}">${pdfIcon}${p.pdf_url ? "PDF" : "Source page"}</span>
        </div>
      </a>`;
    }).join("");

    const pager = $("#pager");
    if (pages <= 1) { pager.hidden = true; return; }
    pager.hidden = false;
    let html = `<button ${state.page === 1 ? "disabled" : ""} data-go="${state.page - 1}">‹</button>`;
    const win = 2;
    for (let i = 1; i <= pages; i++) {
      if (i === 1 || i === pages || (i >= state.page - win && i <= state.page + win)) {
        html += `<button class="${i === state.page ? "active" : ""}" data-go="${i}">${i}</button>`;
      } else if (i === state.page - win - 1 || i === state.page + win + 1) {
        html += `<button disabled>…</button>`;
      }
    }
    html += `<button ${state.page === pages ? "disabled" : ""} data-go="${state.page + 1}">›</button>`;
    pager.innerHTML = html;
    pager.querySelectorAll("button[data-go]").forEach((b) => {
      b.addEventListener("click", () => {
        state.page = Number(b.dataset.go);
        urlPush = true;
        apply();
        document.getElementById("results").scrollIntoView({ behavior: scrollBehavior(), block: "start" });
      });
    });
  }

  function hasActiveFilters() {
    return state.filters.conf.size || state.filters.region.size ||
      state.filters.year.size || state.filters.section.size ||
      state.filters.event.size || state.filters.award.size ||
      state.filters.author.size ||
      state.filters.lang.size || (state.onlyPdf ? 1 : 0);
  }

  function updateFilterCount() {
    const count = state.filters.conf.size + state.filters.region.size +
      state.filters.year.size + state.filters.section.size +
      state.filters.event.size + state.filters.award.size +
      state.filters.author.size +
      state.filters.lang.size + (state.onlyPdf ? 1 : 0);
    document.querySelectorAll("#filter-count, #filter-count-mobile").forEach((el) => {
      if (count > 0) { el.textContent = count; el.classList.add("visible"); }
      else { el.classList.remove("visible"); el.textContent = ""; }
    });
  }

  // ---- S1: 状态 <-> URL ----
  // 单向数据流:用户动作先改 state -> syncUrl() 写 hash(replaceState,不产生历史),
  // hashchange(前进/后退/手动改地址) -> route() -> routeFromUrl() 解析回 state。
  // 非 browse 视图不写 query,favorites/resources 保持裸 hash。
  const UrlState = () => window.ClinProcUrl;

  function snapshotState() {
    return {
      view: state.view,
      conf: [...state.filters.conf],
      q: state.query,
      sort: state.sort,
      page: state.page,
      pdf: state.onlyPdf,
      filters: {
        region: [...state.filters.region],
        year: [...state.filters.year],
        section: [...state.filters.section],
        event: [...state.filters.event],
        award: [...state.filters.award],
        author: [...state.filters.author],
        lang: [...state.filters.lang],
      },
    };
  }

  // 写 URL。默认 replaceState(打字/翻页等连续动作不压历史);
  // 离散动作(切 chip / 换 tab / 改排序 / 开关 PDF)前把 urlPush 置 true,
  // 则压一条历史,使浏览器「后退/前进」能逐步回退筛选状态(S1 验收)。
  let urlPush = false;
  let lastHandledHash = null; // onLocationChange 去重:同一 hash 只渲染一次
  function syncUrl() {
    const us = UrlState();
    if (!us) return;
    const next = us.stringify(snapshotState());
    const cur = location.hash || "#/";
    const push = urlPush; urlPush = false;
    if (next === cur) return;
    try {
      history[push ? "pushState" : "replaceState"](null, "", next);
      lastHandledHash = next; // 已渲染的就是这个状态,抑制随后可能出现的重复事件
    } catch { location.hash = next; }
  }

  // 构造 browse 视图的完整 hash(含 query),用于跨视图导航(会压一条历史)。
  function browseHash() {
    const us = UrlState();
    if (!us) return "#/browse";
    return us.stringify({ ...snapshotState(), view: "browse" });
  }

  // 解析 URL 回 state。非法值(未知会议/非数字页码/未知 sort)被忽略而非报错。
  function applyUrlState(parsed) {
    const validConf = new Set(state.confs.filter((c) => c.implemented).map((c) => c.code));
    // 数据加载完成前 confs 为空:先接受路径里的值,等 load 后再裁剪;
    // 这里只要非空就设置,后续 renderTabs 会用有效集合判定。
    state.filters.conf = new Set(
      (parsed.conf || []).filter((c) => validConf.size === 0 || validConf.has(c)),
    );
    state.filters.region = new Set(parsed.filters.region || []);
    state.filters.year = new Set(parsed.filters.year || []);
    state.filters.section = new Set(parsed.filters.section || []);
    state.filters.event = new Set(parsed.filters.event || []);
    state.filters.award = new Set(parsed.filters.award || []);
    state.filters.author = new Set(parsed.filters.author || []);
    state.filters.lang = new Set(parsed.filters.lang || []);
    state.onlyPdf = !!parsed.pdf;
    state.query = parsed.q || "";
    const SORTS = (UrlState() && UrlState().SORTS) || ["relevance", "year-desc", "year-asc", "title", "author", "conference", "recent"];
    state.sort = SORTS.includes(parsed.sort) ? parsed.sort : "year-desc";
    state.page = Number.isFinite(parsed.page) && parsed.page > 0 ? parsed.page : 1;
    syncSearchInputs(state.query);
    const sel = $("#sort"); if (sel) sel.value = state.sort;
    const pdfBtn = $("#filter-pdf");
    if (pdfBtn) { pdfBtn.setAttribute("aria-pressed", state.onlyPdf ? "true" : "false"); pdfBtn.classList.toggle("active", state.onlyPdf); }
  }
  let pendingScroll = null;
  function showView(view) {
    if (state.view === view) return;
    state.view = view;
    $("#view-home").hidden = view !== "home";
    $("#view-browse").hidden = view !== "browse";
    $("#view-resources").hidden = view !== "resources";
    const favView = $("#view-favorites"); // favorites module (optional view)
    if (favView) favView.hidden = view !== "favorites";
    document.querySelectorAll("[data-nav]").forEach((a) =>
      a.classList.toggle("active", a.dataset.nav === view));
    document.title = view === "browse"
      ? "Browse Papers · ClinProc"
      : view === "resources"
        ? "Resources · ClinProc"
        : "ClinProc · Clinical Programming Conference Proceedings Index";
    if (view === "favorites") document.title = "Favorites · ClinProc";
    window.scrollTo({ top: 0 });
  }

  // 把解析出的 URL 值裁剪到数据里真实存在的值域(非法值忽略)。
  // confs 尚未加载时(首屏)先放行,加载完成后 route() 会再跑一次。
  function sanitizeParsed(parsed) {
    // 防御:urlstate.js 未加载时 route() 会传入极简兜底对象,filters 可能缺失/不完整;
    // 先补齐为规范结构,避免后续读 undefined.length 崩溃(兜底路径必须能安全降级)。
    if (!parsed) parsed = { view: "home", conf: [], filters: {} };
    const f = (parsed.filters = parsed.filters || {});
    for (const k of ["region", "year", "section", "event", "award", "author", "lang"]) {
      if (!Array.isArray(f[k])) f[k] = [];
    }
    if (!state.validDomains) return parsed;
    const d = state.validDomains;
    const keep = (arr, set) => (arr || []).filter((v) => set.has(v));
    f.region = keep(f.region, d.region);
    f.year = keep(f.year, d.year);
    f.section = keep(f.section, d.section);
    f.event = keep(f.event, d.event);
    f.award = keep(f.award, d.award);
    f.lang = keep(f.lang, d.lang);
    // author 用聚合索引校验(索引在需要时才构建)
    if (f.author.length) {
      const counts = authorCounts();
      f.author = f.author.filter((a) => counts.has(a));
    }
    return parsed;
  }

  function route() {
    lastHandledHash = location.hash || "#/"; // 直接调用 route() 时也同步去重标记
    const us = UrlState();
    const parsed = sanitizeParsed(us ? us.parse(location.hash) : {
      view: "home", conf: [],
      filters: { region: [], year: [], section: [], event: [], award: [], author: [], lang: [] },
    });
    if (parsed.view === "favorites") { // favorites module renders its own content
      showView("favorites");
      return;
    }
    if (parsed.view === "resources") {
      showView("resources");
      if (state.ready) renderResources();
      return;
    }
    if (parsed.view === "browse") {
      showView("browse");
      applyUrlState(parsed);
      // 数据未就绪时只切视图 + 回填输入(骨架屏已由 showSkeleton 注入),
      // 避免渲染出「All conferences 0」这类空态闪烁;数据到达后 route() 会再跑一次。
      if (state.ready) {
        renderTabs();
        renderFilters();
        apply();
      }
    } else {
      showView("home");
      if (pendingScroll) {
        const id = pendingScroll; pendingScroll = null;
        requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ behavior: scrollBehavior() }));
      }
    }
  }

  // ---- V5: 空状态动作分发 ----
  // 新增筛选维度只需改这一处;URL 同步由 apply() 统一处理。
  function resetFilters() {
    state.filters = {
      conf: new Set(), region: new Set(), year: new Set(),
      section: new Set(), event: new Set(), award: new Set(),
      author: new Set(), lang: new Set(),
    };
    state.onlyPdf = false;
  }

  function runEmptyAction(id) {
    switch (id) {
      case "clear-search":
        state.query = ""; syncSearchInputs("");
        state.page = 1;
        // 搜索会把排序切到 relevance;若清空后已无任何筛选,同样回到裸 #/browse。
        if (!hasActiveFilters()) {
          state.sort = "year-desc";
          const sortSel = $("#sort"); if (sortSel) sortSel.value = state.sort;
        }
        if (state.view === "browse") apply();
        break;
      case "clear-filters":
        resetFilters();
        state.page = 1;
        renderTabs(); renderFilters(); apply();
        break;
      case "clear-res-tags":
        state.resTags.clear(); renderResources();
        break;
      case "clear-res-query": {
        const input = $("#search-resources"), clear = $("#search-clear-resources");
        state.resQuery = "";
        if (input) input.value = "";
        if (clear) clear.hidden = true;
        renderResources();
        break;
      }
      case "reload":
        location.reload();
        break;
      default:
        break;
    }
  }

  // ---- events ----
  // hashchange 与 popstate 共用入口:同一 hash 只处理一次,避免双重渲染。
  function onLocationChange() {
    const h = location.hash || "#/";
    if (h === lastHandledHash) return;
    lastHandledHash = h;
    route();
  }

  // ---- S7: 搜索历史 + 搜索建议 ----
  // 历史:独立 key,最多 10 条,去重,最新在前;建议:≥2 字符时给出
  // 作者 / 会议 / 论文号前缀,索引一次构建后缓存(不每按键全扫 17787)。
  const HISTORY_KEY = "clinproc-search-history";
  const HISTORY_MAX = 10;
  const SUG_MIN_CHARS = 2;
  const SUG_DEBOUNCE = 170;
  const KIND_LABEL = { author: "Author", conference: "Conf", code: "Code" };

  function readHistory() {
    try {
      const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
      if (!Array.isArray(raw)) return [];
      const seen = new Set(), out = [];
      for (const x of raw) {
        if (typeof x !== "string") continue;
        const v = x.trim();
        const k = v.toLowerCase();
        if (!v || seen.has(k)) continue;
        seen.add(k); out.push(v);
        if (out.length >= HISTORY_MAX) break;
      }
      return out;
    } catch { return []; }
  }
  function writeHistory(arr) {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(arr.slice(0, HISTORY_MAX))); } catch { /* storage blocked */ }
  }
  // 记录一次已执行的搜索:去重、最新在前;若最新项是新值的前缀则用新值替换(避免半截词堆积)
  function recordHistory(q) {
    const v = String(q || "").trim();
    if (v.length < 2) return;
    const lower = v.toLowerCase();
    let arr = readHistory().filter((x) => x.toLowerCase() !== lower);
    if (arr.length && lower.startsWith(arr[0].toLowerCase())) arr.shift();
    arr.unshift(v);
    writeHistory(arr);
  }

  // 论文号前缀索引:排序后的全小写数组 + 二分前缀定位,避免逐按键线性扫描
  function buildSugIndex() {
    if (state.sugIndex) return state.sugIndex;
    const counts = authorCounts();
    const authors = [];
    for (const [name, count] of counts) authors.push({ name, count, lower: name.toLowerCase() });
    const confs = state.confs.map((c) => ({ code: c.code, name: c.name, lower: (c.name + " " + c.code).toLowerCase() }));
    const codes = state.papers
      .map((p) => p.paper_code)
      .filter(Boolean)
      .map((c) => ({ low: c.toLowerCase(), display: c }))
      .sort((a, b) => strCmp(a.low, b.low));
    state.sugIndex = { authors, confs, codes };
    return state.sugIndex;
  }
  function lowerBound(arr, val) {
    let lo = 0, hi = arr.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m].low < val) lo = m + 1; else hi = m; }
    return lo;
  }
  function getSuggestions(q) {
    const s = buildSugIndex();
    const lq = q.toLowerCase();
    const out = [];
    // 作者:子串命中,按收录论文数降序取前 4(全量作者已缓存,单次扫描约 11k 串,亚毫秒级)
    const aHits = [];
    for (const a of s.authors) if (a.lower.includes(lq)) aHits.push(a);
    aHits.sort((x, y) => (y.count - x.count) || strCmp(x.lower, y.lower));
    for (const a of aHits.slice(0, 4)) {
      const clean = a.name.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim() || a.name;
      out.push({ type: "author", value: clean, label: a.name, meta: `${a.count} papers` });
    }
    // 会议:代码或名称命中,取前 3
    let cn = 0;
    for (const c of s.confs) {
      if (cn >= 3) break;
      if (c.lower.includes(lq)) { out.push({ type: "conference", value: c.name, label: c.name, meta: c.code }); cn++; }
    }
    // 论文号:前缀命中,取前 4(二分定位,仅遍历命中区间)
    const start = lowerBound(s.codes, lq);
    let cc = 0;
    for (let i = start; i < s.codes.length && cc < 4; i++) {
      if (!s.codes[i].low.startsWith(lq)) break;
      out.push({ type: "code", value: s.codes[i].display, label: s.codes[i].display, meta: "paper code" }); cc++;
    }
    return out.slice(0, 9);
  }
  // 高亮首个命中(先转义再拼 <mark>,避免注入)
  function highlightMatch(text, q) {
    const t = String(text), lq = q.toLowerCase(), lc = t.toLowerCase();
    const i = lq ? lc.indexOf(lq) : -1;
    if (i < 0) return esc(t);
    return esc(t.slice(0, i)) + "<mark>" + esc(t.slice(i, i + q.length)) + "</mark>" + esc(t.slice(i + q.length));
  }

  const searchControllers = [];
  function hideAllAssist() { for (const c of searchControllers) c.hide(); }

  // 在给定 search-box 表单上挂一个历史/建议下拉;聚焦时先给历史,≥2 字符给建议。
  function setupSearchAssist(input, form) {
    if (!input || !form) return;
    const drop = document.createElement("div");
    drop.className = "search-drop";
    drop.hidden = true;
    const panelId = input.id + "-listbox";
    drop.innerHTML = `<div class="search-drop-panel" role="listbox" id="${panelId}"></div>`;
    form.appendChild(drop);
    const panel = drop.firstElementChild;
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", panelId);
    input.setAttribute("aria-expanded", "false");

    const ctrl = { items: [], active: -1, mode: null };
    ctrl.hide = () => {
      drop.hidden = true; ctrl.items = []; ctrl.active = -1; ctrl.mode = null;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    };
    searchControllers.push(ctrl);

    function paint() {
      if (!ctrl.items.length) { ctrl.hide(); return; }
      const q = input.value.trim();
      const head = ctrl.mode === "history"
        ? `<div class="search-drop-head"><span>Recent searches</span><button type="button" class="search-drop-clear" data-clear-history>Clear</button></div>`
        : `<div class="search-drop-head"><span>Suggestions</span></div>`;
      panel.innerHTML = head + ctrl.items.map((it, i) => `
        <div class="search-drop-item ${i === ctrl.active ? "active" : ""}" role="option" id="${panelId}-opt-${i}" aria-selected="${i === ctrl.active}" data-idx="${i}">
          ${it.type ? `<span class="search-drop-kind">${esc(KIND_LABEL[it.type] || it.type)}</span>` : `<span class="search-drop-kind hist">↺</span>`}
          <span class="search-drop-label">${it.type ? highlightMatch(it.label, q) : esc(it.label)}</span>
          ${it.meta ? `<span class="search-drop-meta">${esc(it.meta)}</span>` : ""}
        </div>`).join("");
      drop.hidden = false;
      input.setAttribute("aria-expanded", "true");
      if (ctrl.active >= 0) input.setAttribute("aria-activedescendant", `${panelId}-opt-${ctrl.active}`);
      else input.removeAttribute("aria-activedescendant");
    }

    function compute() {
      const v = input.value, trim = v.trim();
      const hist = readHistory();
      if (trim.length >= SUG_MIN_CHARS) {
        ctrl.items = getSuggestions(trim); ctrl.mode = "suggest";
      } else {
        const fl = trim ? hist.filter((h) => h.toLowerCase().includes(trim.toLowerCase())) : hist;
        ctrl.items = fl.map((h) => ({ type: null, value: h, label: h, meta: "" }));
        ctrl.mode = "history";
      }
      ctrl.active = -1;
      paint();
    }

    function choose(i) {
      const it = ctrl.items[i];
      if (!it) return;
      runSearchFromAssist(input, it.value);
      ctrl.hide();
    }
    function move(delta) {
      if (drop.hidden) { compute(); if (drop.hidden) return; }
      const n = ctrl.items.length; if (!n) return;
      ctrl.active = ctrl.active < 0
        ? (delta > 0 ? 0 : n - 1)
        : (ctrl.active + delta + n) % n;
      paint();
    }

    let idt;
    input.addEventListener("focus", compute);
    input.addEventListener("input", () => {
      clearTimeout(idt);
      idt = setTimeout(compute, SUG_DEBOUNCE);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (drop.hidden && !e.altKey && !e.ctrlKey && !e.metaKey) { compute(); if (drop.hidden) return; }
        e.preventDefault(); move(e.key === "ArrowDown" ? 1 : -1);
      } else if (e.key === "Escape") {
        if (!drop.hidden) { e.preventDefault(); e.stopPropagation(); ctrl.hide(); }
      } else if (e.key === "Enter") {
        if (!drop.hidden && ctrl.active >= 0) { e.preventDefault(); choose(ctrl.active); }
      } else if (e.key === "Tab") {
        ctrl.hide();
      }
    });
    panel.addEventListener("mousedown", (e) => e.preventDefault()); // 保留输入焦点
    panel.addEventListener("click", (e) => {
      if (e.target.closest("[data-clear-history]")) { writeHistory([]); compute(); return; }
      const item = e.target.closest("[data-idx]");
      if (item) choose(Number(item.dataset.idx));
    });
    document.addEventListener("mousedown", (e) => { if (!form.contains(e.target)) ctrl.hide(); });
  }

  // 建议/历史被选中 → 回填并执行搜索(首页则跳转 browse)
  function runSearchFromAssist(input, value) {
    input.value = value;
    state.query = value;
    syncSearchInputs(value);
    state.page = 1;
    recordHistory(value);
    if (state.view === "browse") apply();
    else location.hash = browseHash();
    input.focus();
  }

  function bindSearchInput(input, clearBtn) {
    let dt;
    input.addEventListener("input", () => {
      clearTimeout(dt);
      dt = setTimeout(() => {
        state.query = input.value;
        syncSearchInputs(input.value);
        state.page = 1;
        if (state.view === "browse") { apply(); recordHistory(input.value); }
      }, 220);
    });
    clearBtn.addEventListener("click", () => {
      input.value = ""; state.query = "";
      syncSearchInputs("");
      state.page = 1;
      if (state.view === "browse") apply();
      input.focus();
    });
  }

  function syncSearchInputs(value) {
    for (const id of ["#search", "#search-browse"]) {
      const el = $(id); if (el) el.value = value;
    }
    $("#search-clear").hidden = !value;
    $("#search-clear-browse").hidden = !value;
  }

  function bind() {
    $("#theme-toggle").addEventListener("click", toggleTheme);

    // home search: submit -> browse view
    bindSearchInput($("#search"), $("#search-clear"));
    setupSearchAssist($("#search"), $("#search-form-home"));
    $("#search-form-home").addEventListener("submit", (e) => {
      e.preventDefault();
      state.query = $("#search").value;
      state.page = 1;
      syncSearchInputs(state.query);
      recordHistory(state.query);
      hideAllAssist();
      if (state.view === "browse") apply();
      else location.hash = browseHash();
    });

    // browse search: live + submit
    bindSearchInput($("#search-browse"), $("#search-clear-browse"));
    setupSearchAssist($("#search-browse"), $("#search-form-browse"));
    $("#search-form-browse").addEventListener("submit", (e) => {
      e.preventDefault();
      state.query = $("#search-browse").value;
      syncSearchInputs(state.query);
      state.page = 1;
      recordHistory(state.query);
      hideAllAssist();
      apply();
    });

    // resources search: live + submit (independent of paper search)
    const resInput = $("#search-resources"), resClear = $("#search-clear-resources");
    let rdt;
    resInput.addEventListener("input", () => {
      clearTimeout(rdt);
      rdt = setTimeout(() => {
        state.resQuery = resInput.value;
        resClear.hidden = !resInput.value;
        renderResources();
      }, 180);
    });
    resClear.addEventListener("click", () => {
      resInput.value = ""; state.resQuery = "";
      resClear.hidden = true; renderResources(); resInput.focus();
    });
    $("#search-form-resources").addEventListener("submit", (e) => {
      e.preventDefault();
      state.resQuery = resInput.value;
      resClear.hidden = !resInput.value;
      renderResources();
    });

    $("#sort").addEventListener("change", (e) => { state.sort = e.target.value; state.page = 1; urlPush = true; apply(); });

    // S9: 每页条数(30/50/100) —— 仅存 localStorage,不写 URL;切换回到第 1 页
    const pageSizeSel = $("#page-size");
    if (pageSizeSel) {
      state.perPage = readPageSize();
      pageSizeSel.value = String(state.perPage);
      pageSizeSel.addEventListener("change", (e) => {
        const n = parseInt(e.target.value, 10);
        state.perPage = PAGE_SIZE_OPTIONS.includes(n) ? n : PER_PAGE_DEFAULT;
        try { localStorage.setItem(PAGE_SIZE_KEY, String(state.perPage)); } catch { /* storage blocked */ }
        state.page = 1;
        if (state.view === "browse") apply();
      });
    }

    // S3/S5: event/lang 的 chip 交互已由 renderChips 绑定;PDF 开关单独处理。
    const pdfBtn = $("#filter-pdf");
    if (pdfBtn) {
      pdfBtn.addEventListener("click", () => {
        state.onlyPdf = !state.onlyPdf;
        state.page = 1;
        urlPush = true;
        renderFilters(); apply();
      });
    }

    // S4: 作者搜索框(只过滤 chip 列表,不改变结果集)
    const authorSearch = $("#filter-author-search");
    if (authorSearch) {
      let adt;
      authorSearch.addEventListener("input", () => {
        clearTimeout(adt);
        adt = setTimeout(() => {
          state.authorQuery = authorSearch.value;
          renderAuthorChips();
        }, 150);
      });
    }

    $("#reset-filters").addEventListener("click", () => {
      resetFilters();
      state.query = ""; syncSearchInputs("");
      state.authorQuery = "";
      const as = $("#filter-author-search"); if (as) as.value = "";
      // 搜索时 apply() 会把排序自动切到 relevance;Clear all 要回到真正的空态
      // (URL = 裸 #/browse),否则会残留 ?sort=relevance。
      state.sort = "year-desc";
      const sortSel = $("#sort"); if (sortSel) sortSel.value = state.sort;
      state.page = 1;
      renderTabs(); renderFilters(); apply();
    });

    document.querySelectorAll(".filter-label").forEach((label) => {
      label.addEventListener("click", () => label.closest(".filter-group").classList.toggle("collapsed"));
    });

    // top-nav scroll links (Conferences / About live on home)
    document.querySelectorAll("[data-scroll]").forEach((a) => {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        const id = a.dataset.scroll;
        if (state.view === "home") document.getElementById(id)?.scrollIntoView({ behavior: scrollBehavior() });
        else { pendingScroll = id; location.hash = "#/"; route(); }
      });
    });

    // keyboard: / focuses the visible search box
    document.addEventListener("keydown", (e) => {
      const inputs = { home: $("#search"), browse: $("#search-browse"), resources: $("#search-resources"), favorites: $("#search-favorites") };
      const active = inputs[state.view] || inputs.home;
      if (e.key === "/" && document.activeElement !== inputs.home && document.activeElement !== inputs.browse && document.activeElement !== inputs.resources) {
        e.preventDefault(); active.focus();
      }
      if (e.key === "Escape" && document.activeElement === active) active.blur();
    });

    // S6: 结果列表键盘导航 —— ↑/↓ 或 j/k 在 .paper-card 间移动焦点,Enter 打开当前卡片链接。
    // 边界:仅在 browse 视图、且焦点在页面空白(body/null)或某张卡片上时才劫持;
    // 输入框/下拉/任何其它可聚焦控件内一律放行原生行为(不吞 j/k/方向键)。
    // 循环策略:不循环,首尾处钳制(clamp),避免跳回另一端造成困惑。
    document.addEventListener("keydown", (e) => {
      if (state.view !== "browse") return;
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const ae = document.activeElement;
      const tag = ae && ae.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (ae && ae.isContentEditable)) return;
      const box = document.getElementById("results-list");
      if (!box) return;
      const cards = [...box.querySelectorAll(".paper-card")];
      if (!cards.length) return;

      const onCard = ae && ae.classList && ae.classList.contains("paper-card");
      const onBody = !ae || ae === document.body || ae === document.documentElement;
      if (!onCard && !onBody) return; // 焦点在筛选 chip/按钮等控件上 → 放行

      const key = e.key;
      const isDown = key === "ArrowDown" || key === "j" || key === "J";
      const isUp = key === "ArrowUp" || key === "k" || key === "K";

      if (isDown || isUp) {
        e.preventDefault();
        let idx = onCard ? cards.indexOf(ae) : -1;
        if (idx < 0) idx = isDown ? 0 : cards.length - 1;
        else idx = Math.max(0, Math.min(cards.length - 1, idx + (isDown ? 1 : -1)));
        const target = cards[idx];
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "nearest", behavior: scrollBehavior() });
        return;
      }
      // Enter: 卡片是原生 <a href>,浏览器默认已在新标签打开;此处仅确保消费,
      // 避免与 body 上的其它 Enter 处理重复触发。
      if (key === "Enter" && onCard) {
        e.preventDefault();
        ae.click();
      }
    });

    const filterToggle = $("#filter-toggle");
    if (filterToggle) {
      filterToggle.addEventListener("click", () => {
        filterToggle.classList.toggle("open");
        $("#filters").classList.toggle("open");
      });
    }

    const scrollTop = $("#scroll-top");
    if (scrollTop) {
      window.addEventListener("scroll", () => {
        scrollTop.classList.toggle("visible", window.scrollY > 600);
      }, { passive: true });
      scrollTop.addEventListener("click", () => window.scrollTo({ top: 0, behavior: scrollBehavior() }));
    }

    window.addEventListener("hashchange", onLocationChange);
    // pushState 产生的历史条目在后退时只触发 popstate、不触发 hashchange;
    // 两者都接到同一个去重入口,保证浏览器前进/后退能回放筛选状态。
    window.addEventListener("popstate", onLocationChange);

    // 键盘激活:渲染函数产出的非原生按钮元素(conf-card / chip / filter-tag)
    // 统一带 data-key-act,由这一个委托监听器处理 Enter / Space。
    // 原生 <button>/<a> 不带该属性,因此不会与浏览器默认行为重复触发。
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const el = e.target.closest?.("[data-key-act]");
      if (!el) return;
      e.preventDefault();
      el.click();
    });

    // 空状态按钮:统一委托分发,新增空状态只需在 EMPTY_STATES 里登记动作 id
    document.addEventListener("click", (e) => {
      const btn = e.target.closest?.("[data-empty-act]");
      if (!btn) return;
      e.preventDefault();
      runEmptyAction(btn.dataset.emptyAct);
    });
  }

  initTheme();
  document.addEventListener("DOMContentLoaded", () => { bind(); load(); });
})();
