/* ClinProc · updates / changelog module (v2)
   Renders data/changelog.json (hand-written release notes) merged with
   automatic monthly "data refresh" entries derived from papers.json.

   Automatic entries come from window.ClinProcStats, published by app.js
   after it parses papers.json — zero extra fetch / JSON.parse of the 11 MB
   payload. If stats are not ready yet we wait briefly for the
   "clinproc:stats" event instead of loading the file ourselves.

   Purely additive: if neither source yields entries the section is hidden. */

(() => {
  "use strict";

  const TAGS = {
    feature: { label: "Feature", cls: "feature" },
    data: { label: "Data", cls: "data" },
    fix: { label: "Fix", cls: "fix" },
  };

  const STATS_WAIT_MS = 8000;   // papers.json parse budget before giving up
  const SMALL_MONTH = 5;        // <=5 papers: still shown, flagged as small

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));

  const strCmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

  async function fetchHandwritten() {
    try {
      const res = await fetch("data/changelog.json");
      if (!res.ok) throw new Error("changelog.json " + res.status);
      const entries = await res.json();
      if (!Array.isArray(entries)) throw new Error("bad changelog shape");
      // 手写条目原样保留原文,仅补一个排序标记
      return entries.map((e) => ({ ...e, kind: "manual" }));
    } catch (e) {
      console.warn("[changelog] release notes unavailable:", e);
      return [];
    }
  }

  // 月度新增 -> 自动条目。日期取该月最后一次入库日,便于与手写条目混排。
  function monthlyEntries(monthly) {
    const asc = [...monthly].sort((a, b) => strCmp(a.month, b.month));
    const firstMonth = asc.length ? asc[0].month : "";
    const cumulative = new Map();
    let running = 0;
    for (const m of asc) {
      running += m.count;
      cumulative.set(m.month, running);
    }
    return monthly.map((m) => {
      const notes = [
        `${m.count.toLocaleString("en-US")} papers indexed across ${m.confs} conference${m.confs === 1 ? "" : "s"}.`,
        `Corpus total after this refresh: ${cumulative.get(m.month).toLocaleString("en-US")} papers.`,
      ];
      if (m.count <= SMALL_MONTH) notes.push("Small incremental refresh (5 papers or fewer).");
      // 最早月份是初始建库(非增量刷新),换措辞避免与手写发布说明重复观感
      const title = m.month === firstMonth
        ? `Initial data load — ${m.count.toLocaleString("en-US")} papers`
        : `Data refresh — ${m.count.toLocaleString("en-US")} papers added`;
      return {
        kind: "auto",
        date: m.last || `${m.month}-01`,
        tag: "data",
        title,
        notes,
      };
    });
  }

  // 日期倒序;同日期时手写条目在前(auto 排在 manual 之后)。
  function cmpEntries(a, b) {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    return (a.kind === "auto" ? 1 : 0) - (b.kind === "auto" ? 1 : 0);
  }

  function itemHtml(e) {
    const tag = TAGS[e.tag] || { label: e.tag || "Update", cls: "" };
    const notes = Array.isArray(e.notes) ? e.notes : [];
    return `
        <div class="cl-item"${e.kind === "auto" ? ' data-auto="1"' : ""}>
          <div class="cl-dot"></div>
          <div class="cl-body">
            <div class="cl-head">
              <span class="cl-date">${esc(e.date || "")}</span>
              <span class="cl-tag ${tag.cls ? "cl-tag-" + tag.cls : ""}">${esc(tag.label)}</span>
            </div>
            <div class="cl-title">${esc(e.title || "")}</div>
            ${notes.length ? `<ul class="cl-notes">${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}
          </div>
        </div>`;
  }

  const statsEntries = (stats) => (
    stats && Array.isArray(stats.monthly) ? monthlyEntries(stats.monthly) : []
  );

  async function load() {
    const box = document.getElementById("changelog-list");
    if (!box) return;
    const section = document.getElementById("changelog");

    // 手写条目先到先渲染,不因等待统计数据而延迟(避免数据加载失败时整块空白)。
    const manual = await fetchHandwritten();

    const paint = () => {
      const entries = manual.concat(statsEntries(window.ClinProcStats)).sort(cmpEntries);
      if (entries.length) {
        box.innerHTML = entries.map(itemHtml).join("");
        if (section) section.style.display = "";
      } else if (window.ClinProcStats) {
        // 两个来源都确认无内容时才隐藏
        if (section) section.style.display = "none";
      }
    };
    paint();

    // 统计数据通常在主模块解析完 papers.json 后到达;到了就重绘合并结果。
    if (!window.ClinProcStats) {
      document.addEventListener("clinproc:stats", paint, { once: true });
      setTimeout(paint, STATS_WAIT_MS);
    }
  }

  try {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load);
    else load();
  } catch (e) { console.warn("[changelog] init failed:", e); }
})();
