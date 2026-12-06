/* ClinProc · URL state module (S1)
   Two responsibilities only — no rendering, no data access:
     1. parse(location.hash)  -> { view, conf[], q, sort, page, pdf, filters{...} }
     2. stringify(v)          -> "#/browse/..." hash string

   Hash grammar (spec A1):
     #/                                              home
     #/resources                                     resources
     #/favorites                                     favorites
     #/browse                                        all papers
     #/browse/<conf>[,<conf>…]?q=…&region=…&year=…
        &section=…&event=…&author=…&lang=…&sort=…&page=…&pdf=1

   MULTI-VALUE CONVENTION (documented per spec):
     · conference  -> COMMA inside the path:  #/browse/phuse-eu,phuse-us
     · every other multi-value dimension -> REPEATED PARAMETER:
         region=EU&region=US  (not region=EU,US)

   Why not comma-separated query params: Chrome normalises a literal `,`
   in the fragment's query to `%2C` when it serialises location.hash, which
   made our own links unreadable after a refresh. Repeated keys survive
   verbatim, and a single value containing a comma ("Smith, John") stays
   unambiguous. Path commas are NOT normalised (verified), so conference
   codes — which never contain commas — stay comma-joined.

   Values are encodeURIComponent'd; values are sorted so the same state
   always yields the same URL (stable copy-paste links).

   This module only handles syntax. Dropping unknown/invalid values
   (unknown conference code, non-numeric page, unknown sort, …) is the
   caller's responsibility — see sanitizeParsed() in app.js.

   Loaded before app.js (app.js depends on window.ClinProcUrl). */
(() => {
  "use strict";

  const NS = (window.ClinProcUrl = window.ClinProcUrl || {});

  NS.SORTS = ["relevance", "year-desc", "year-asc", "title", "author", "conference", "recent"];
  NS.DEFAULT_SORT = "year-desc";

  // 多值参数名(此顺序即序列化顺序,保证同一状态产出同一个 URL)
  const MULTI = ["region", "year", "section", "event", "award", "author", "lang"];

  const dec = (s) => {
    try { return decodeURIComponent(s); } catch { return s; }
  };

  NS.parse = function parse(hash) {
    const h = typeof hash === "string" && hash ? hash : "#/";
    const qi = h.indexOf("?");
    const path = qi >= 0 ? h.slice(0, qi) : h;
    const query = qi >= 0 ? h.slice(qi + 1) : "";

    const out = {
      view: "home",
      conf: [],
      q: "",
      sort: NS.DEFAULT_SORT,
      page: 1,
      pdf: false,
      filters: { region: [], year: [], section: [], event: [], award: [], author: [], lang: [] },
    };

    if (query) {
      for (const pair of query.split("&")) {
        if (!pair) continue;
        const eq = pair.indexOf("=");
        const key = dec(eq >= 0 ? pair.slice(0, eq) : pair);
        const rawVal = eq >= 0 ? pair.slice(eq + 1) : "";
        if (MULTI.includes(key)) {
          // 重复参数逐个累加;同时容忍手写的字面逗号(不含歧义时)
          for (const part of rawVal.split(",")) {
            const v = dec(part).trim();
            if (v && !out.filters[key].includes(v)) out.filters[key].push(v);
          }
        }
        else if (key === "q") out.q = dec(rawVal);
        else if (key === "sort") out.sort = dec(rawVal);
        else if (key === "page") out.page = parseInt(dec(rawVal), 10) || 1;
        else if (key === "pdf") out.pdf = dec(rawVal) === "1" || dec(rawVal) === "true";
      }
    }

    if (/^#\/favorites\b/.test(path)) out.view = "favorites";
    else if (/^#\/resources\b/.test(path)) out.view = "resources";
    else if (/^#\/browse\b/.test(path)) {
      out.view = "browse";
      const m = path.match(/^#\/browse\/(.*)$/);
      if (m && m[1]) out.conf = m[1].split(",").map((c) => dec(c).trim()).filter(Boolean);
    }
    return out;
  };

  NS.stringify = function stringify(v) {
    const view = (v && v.view) || "home";
    if (view !== "browse") return view === "resources" ? "#/resources" : view === "favorites" ? "#/favorites" : "#/";

    const parts = [];
    const push = (k, val) => parts.push(k + "=" + encodeURIComponent(val));

    // 会议:路径内逗号分隔(见文件头说明),排序以求稳定
    const conf = [...new Set((v.conf || []).filter(Boolean))].sort();
    let path = "#/browse";
    if (conf.length) path += "/" + conf.map((c) => encodeURIComponent(c)).join(",");

    if (v.q) push("q", v.q);
    for (const key of MULTI) {
      const vals = [...new Set(((v.filters && v.filters[key]) || []).filter((x) => x !== "" && x != null))].sort();
      for (const val of vals) push(key, val); // 重复参数,不用逗号
    }
    if (v.sort && v.sort !== NS.DEFAULT_SORT) push("sort", v.sort);
    if (v.page && v.page > 1) push("page", String(v.page));
    if (v.pdf) push("pdf", "1");

    return parts.length ? path + "?" + parts.join("&") : path;
  };
})();

