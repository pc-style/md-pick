/* md-pick content script
 * -----------------------
 * Ships a single-file DOM picker with a Shadow-DOM overlay, multi-select,
 * safe HTML→Markdown conversion (tables, code, lists, images, links),
 * double-tap chord activation, and automatic cleanup.
 *
 * All UI is rendered inside a Shadow Root so page CSS cannot leak in.
 * We never inject page-provided HTML back into the DOM; we only read.
 */

(() => {
  if (window.__mdPickInstalled) {
    // Already installed — just re-toggle on next command via listener below.
    return;
  }
  window.__mdPickInstalled = true;

  // ---------- state ----------
  const state = {
    active: false,
    hovered: null,
    picks: [], // ordered list of picked elements
    settings: null,
    lastAltDown: 0,
    shadowHost: null,
    shadow: null,
    els: {},
    scrollLocked: false,
    prevBodyOverflow: "",
    keyHandler: null,
    moveHandler: null,
    clickHandler: null,
    scrollHandler: null,
    resizeHandler: null,
    blurHandler: null,
    rafId: 0,
  };

  const DEFAULT_SETTINGS = {
    doubleTapEnabled: true,
    doubleTapKey: "Alt",
    doubleTapWindowMs: 320,
    includeImages: true,
    includeLinks: true,
    wrapWidth: 0,
    addFrontMatter: false,
    copyAsHtmlToo: false,
    multiSelectSeparator: "\n\n---\n\n",
    toastDurationMs: 1600,
    accent: "#111111",
  };

  async function loadSettings() {
    try {
      const s = await chrome.storage.sync.get(Object.keys(DEFAULT_SETTINGS));
      state.settings = { ...DEFAULT_SETTINGS, ...s };
    } catch {
      state.settings = { ...DEFAULT_SETTINGS };
    }
  }

  // ---------- HTML → Markdown ----------
  const BLOCK = new Set([
    "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DETAILS", "DIALOG", "DD",
    "DIV", "DL", "DT", "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER", "FORM",
    "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HGROUP", "HR", "LI",
    "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "TABLE", "UL",
  ]);

  const SKIP = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "OBJECT", "EMBED",
    "SVG", "CANVAS", "VIDEO", "AUDIO", "PICTURE", "SOURCE", "TRACK",
  ]);

  function esc(text) {
    return String(text)
      .replace(/([\\`*_{}\[\]()#+\-!>~|])/g, "\\$1");
  }

  function collapseWs(s) {
    return s.replace(/\s+/g, " ");
  }

  function isVisible(el) {
    if (!(el instanceof Element)) return true;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    return true;
  }

  function inlineChildrenToMd(node, ctx) {
    let out = "";
    for (const child of node.childNodes) {
      out += nodeToMd(child, ctx, true);
    }
    return out;
  }

  function blockChildrenToMd(node, ctx) {
    const parts = [];
    for (const child of node.childNodes) {
      const md = nodeToMd(child, ctx, false);
      if (md && md.trim().length) parts.push(md);
    }
    return parts.join("\n\n");
  }

  function textOnly(node) {
    return (node.textContent || "").replace(/\s+/g, " ").trim();
  }

  function tableToMd(table, ctx) {
    const rows = Array.from(table.querySelectorAll(":scope > thead > tr, :scope > tbody > tr, :scope > tfoot > tr, :scope > tr"));
    if (!rows.length) return "";
    const grid = [];
    const aligns = [];
    let headerRowIdx = -1;

    rows.forEach((tr, ri) => {
      const cells = Array.from(tr.children).filter((c) => c.tagName === "TD" || c.tagName === "TH");
      const cellData = cells.map((c) => {
        if (headerRowIdx === -1 && c.tagName === "TH") headerRowIdx = ri;
        const alignAttr = (c.getAttribute("align") || getComputedStyle(c).textAlign || "").toLowerCase();
        return {
          isHeader: c.tagName === "TH",
          align: alignAttr,
          md: inlineChildrenToMd(c, ctx).replace(/\|/g, "\\|").replace(/\n+/g, " ").trim(),
        };
      });
      grid.push(cellData);
    });

    const colCount = Math.max(...grid.map((r) => r.length));
    // determine column alignment from first row where any cell has align set
    for (let c = 0; c < colCount; c++) {
      let a = "";
      for (const row of grid) {
        const cell = row[c];
        if (cell && cell.align && ["left", "right", "center"].includes(cell.align)) {
          a = cell.align;
          break;
        }
      }
      aligns.push(a);
    }

    if (headerRowIdx === -1) {
      // synthesize an empty header so we get valid GFM
      grid.unshift(Array.from({ length: colCount }, () => ({ md: "" })));
      headerRowIdx = 0;
    }

    const lines = [];
    grid.forEach((row, ri) => {
      const cells = [];
      for (let c = 0; c < colCount; c++) cells.push((row[c]?.md ?? "").trim() || " ");
      lines.push("| " + cells.join(" | ") + " |");
      if (ri === headerRowIdx) {
        const sep = aligns.map((a) => {
          if (a === "center") return ":---:";
          if (a === "right") return "---:";
          if (a === "left") return ":---";
          return "---";
        });
        lines.push("| " + sep.join(" | ") + " |");
      }
    });
    return lines.join("\n");
  }

  function listToMd(list, ctx, ordered) {
    const items = Array.from(list.children).filter((c) => c.tagName === "LI");
    const lines = [];
    items.forEach((li, i) => {
      const marker = ordered ? `${i + 1}. ` : "- ";
      const inner = liToMd(li, ctx);
      const [first, ...rest] = inner.split("\n");
      lines.push(marker + (first ?? ""));
      for (const line of rest) lines.push("  " + line);
    });
    return lines.join("\n");
  }

  function liToMd(li, ctx) {
    // Handle inline content + nested block/list children.
    const inlineBuf = [];
    const blocks = [];
    for (const child of li.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        inlineBuf.push(nodeToMd(child, ctx, true));
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const tag = child.tagName;
        if (tag === "UL" || tag === "OL") {
          blocks.push(listToMd(child, ctx, tag === "OL"));
        } else if (BLOCK.has(tag) && tag !== "P") {
          blocks.push(nodeToMd(child, ctx, false));
        } else if (tag === "P") {
          blocks.push(inlineChildrenToMd(child, ctx).trim());
        } else {
          inlineBuf.push(nodeToMd(child, ctx, true));
        }
      }
    }
    const inline = inlineBuf.join("").replace(/\s+/g, " ").trim();
    return [inline, ...blocks.filter(Boolean)].filter(Boolean).join("\n");
  }

  function codeBlockToMd(pre) {
    // Find a nested <code> if present
    const code = pre.querySelector(":scope > code") || pre;
    const lang = (code.className.match(/language-([\w-]+)/) || pre.className.match(/language-([\w-]+)/) || [, ""])[1];
    // Use textContent to preserve indentation/newlines exactly
    const raw = code.textContent || "";
    const fence = raw.includes("```") ? "~~~" : "```";
    return `${fence}${lang}\n${raw.replace(/\n+$/,"")}\n${fence}`;
  }

  function blockquoteToMd(bq, ctx) {
    const inner = blockChildrenToMd(bq, ctx);
    return inner.split("\n").map((l) => l.length ? `> ${l}` : ">").join("\n");
  }

  function nodeToMd(node, ctx, inline) {
    if (!node) return "";
    if (node.nodeType === Node.TEXT_NODE) {
      const t = node.textContent || "";
      if (ctx.inPre) return t;
      // Preserve a single space around inline text
      const collapsed = t.replace(/\s+/g, " ");
      if (!collapsed.trim()) return collapsed.length ? " " : "";
      return esc(collapsed);
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";

    const el = node;
    const tag = el.tagName;
    if (SKIP.has(tag)) return "";
    if (el.hasAttribute("aria-hidden") && el.getAttribute("aria-hidden") === "true") return "";
    if (el.dataset && el.dataset.mdpickIgnore === "1") return "";
    if (!isVisible(el)) return "";

    switch (tag) {
      case "BR":
        return inline ? "  \n" : "\n";
      case "HR":
        return "\n---\n";
      case "H1": case "H2": case "H3": case "H4": case "H5": case "H6": {
        const n = Number(tag[1]);
        return "#".repeat(n) + " " + inlineChildrenToMd(el, ctx).trim();
      }
      case "P":
        return inlineChildrenToMd(el, ctx).trim();
      case "STRONG": case "B": {
        const inner = inlineChildrenToMd(el, ctx).trim();
        return inner ? `**${inner}**` : "";
      }
      case "EM": case "I": {
        const inner = inlineChildrenToMd(el, ctx).trim();
        return inner ? `*${inner}*` : "";
      }
      case "S": case "DEL": case "STRIKE": {
        const inner = inlineChildrenToMd(el, ctx).trim();
        return inner ? `~~${inner}~~` : "";
      }
      case "U": {
        // Markdown has no underline; keep as inline HTML sparingly.
        const inner = inlineChildrenToMd(el, ctx).trim();
        return inner ? `<u>${inner}</u>` : "";
      }
      case "CODE": {
        if (el.parentElement && el.parentElement.tagName === "PRE") {
          return ""; // handled by PRE
        }
        const raw = el.textContent || "";
        const ticks = raw.includes("`") ? "``" : "`";
        return `${ticks}${raw}${ticks}`;
      }
      case "PRE": {
        const nctx = { ...ctx, inPre: true };
        // If already inside a PRE, fall through to text
        if (ctx.inPre) return el.textContent || "";
        return codeBlockToMd(el, nctx);
      }
      case "KBD":
        return `<kbd>${textOnly(el)}</kbd>`;
      case "MARK": {
        const inner = inlineChildrenToMd(el, ctx).trim();
        return inner ? `==${inner}==` : "";
      }
      case "SUP": {
        const inner = inlineChildrenToMd(el, ctx).trim();
        return inner ? `<sup>${inner}</sup>` : "";
      }
      case "SUB": {
        const inner = inlineChildrenToMd(el, ctx).trim();
        return inner ? `<sub>${inner}</sub>` : "";
      }
      case "A": {
        const href = el.getAttribute("href") || "";
        const label = inlineChildrenToMd(el, ctx).trim();
        if (!state.settings.includeLinks || !href) return label;
        if (!label) return href;
        const title = el.getAttribute("title");
        const titlePart = title ? ` "${title.replace(/"/g, '\\"')}"` : "";
        return `[${label}](${href}${titlePart})`;
      }
      case "IMG": {
        if (!state.settings.includeImages) return "";
        const alt = (el.getAttribute("alt") || "").replace(/\]/g, "\\]");
        const src = el.currentSrc || el.getAttribute("src") || "";
        if (!src) return alt ? `[${alt}]` : "";
        const title = el.getAttribute("title");
        const titlePart = title ? ` "${title.replace(/"/g, '\\"')}"` : "";
        return `![${alt}](${src}${titlePart})`;
      }
      case "BLOCKQUOTE":
        return blockquoteToMd(el, ctx);
      case "UL":
        return listToMd(el, ctx, false);
      case "OL":
        return listToMd(el, ctx, true);
      case "TABLE":
        return tableToMd(el, ctx);
      case "FIGURE": {
        const parts = [];
        for (const child of el.childNodes) {
          const md = nodeToMd(child, ctx, false);
          if (md.trim()) parts.push(md);
        }
        return parts.join("\n\n");
      }
      case "FIGCAPTION": {
        const inner = inlineChildrenToMd(el, ctx).trim();
        return inner ? `*${inner}*` : "";
      }
      case "DL": {
        const parts = [];
        let currentDt = "";
        for (const child of el.children) {
          if (child.tagName === "DT") {
            currentDt = inlineChildrenToMd(child, ctx).trim();
            parts.push(`**${currentDt}**`);
          } else if (child.tagName === "DD") {
            parts.push(`: ${inlineChildrenToMd(child, ctx).trim()}`);
          }
        }
        return parts.join("\n");
      }
      case "DETAILS": {
        const summary = el.querySelector(":scope > summary");
        const summaryMd = summary ? inlineChildrenToMd(summary, ctx).trim() : "Details";
        const bodyChildren = Array.from(el.childNodes).filter((n) => n !== summary);
        const bodyMd = bodyChildren.map((n) => nodeToMd(n, ctx, false)).filter((s) => s && s.trim()).join("\n\n");
        return `<details>\n<summary>${summaryMd}</summary>\n\n${bodyMd}\n\n</details>`;
      }
      default: {
        // Unknown element: emit block or inline content of children
        if (BLOCK.has(tag)) return blockChildrenToMd(el, ctx);
        return inlineChildrenToMd(el, ctx);
      }
    }
  }

  function elementToMarkdown(el) {
    const ctx = { inPre: false };
    let md;
    // If the picked node itself is inline-ish, wrap its inline conversion into a paragraph
    if (BLOCK.has(el.tagName)) {
      md = nodeToMd(el, ctx, false);
    } else if (el.tagName === "A" || el.tagName === "IMG" || el.tagName === "CODE" || el.tagName === "SPAN") {
      md = inlineChildrenToMd(el, ctx);
      if (el.tagName === "A" || el.tagName === "IMG") md = nodeToMd(el, ctx, true);
    } else {
      md = blockChildrenToMd(el, ctx);
    }
    return normalizeMd(md);
  }

  function normalizeMd(md) {
    return md
      .replace(/\u00A0/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/^\s+|\s+$/g, "");
  }

  function wrap(md, width) {
    if (!width || width < 20) return md;
    // Wrap only paragraphs; leave code, tables, and blockquotes alone.
    const lines = md.split("\n");
    const out = [];
    let inCode = false;
    for (const line of lines) {
      if (/^```|^~~~/.test(line)) { inCode = !inCode; out.push(line); continue; }
      if (inCode || /^\||^\s{0,3}> |^\s{0,3}[-*] |^\s{0,3}\d+\. |^#{1,6} /.test(line)) {
        out.push(line);
        continue;
      }
      if (!line.trim()) { out.push(""); continue; }
      const words = line.split(/\s+/);
      let cur = "";
      for (const w of words) {
        if (!cur.length) cur = w;
        else if ((cur + " " + w).length > width) { out.push(cur); cur = w; }
        else cur += " " + w;
      }
      if (cur) out.push(cur);
    }
    return out.join("\n");
  }

  // ---------- overlay UI (Shadow DOM) ----------
  function ensureOverlay() {
    if (state.shadowHost && state.shadowHost.isConnected) return;

    const host = document.createElement("div");
    host.id = "mdpick-host";
    host.dataset.mdpickIgnore = "1";
    Object.assign(host.style, {
      position: "fixed",
      inset: "0",
      zIndex: "2147483647",
      pointerEvents: "none",
      contain: "layout paint style",
    });
    document.documentElement.appendChild(host);
    const shadow = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host, *, *::before, *::after { box-sizing: border-box; }

      /* --- Light theme (default) --- */
      :host {
        --mp-accent: #111111;
        --mp-accent-soft: rgba(17,17,17,0.06);
        --mp-accent-fill: rgba(17,17,17,0.03);
        --mp-pick: #346538;
        --mp-pick-fill: rgba(52,101,56,0.10);
        --mp-pick-ring: rgba(52,101,56,0.35);
        --mp-panel: #FFFFFF;
        --mp-panel-line: #EAEAEA;
        --mp-panel-ink: #2F3437;
        --mp-panel-ink-strong: #111111;
        --mp-kbd-bg: #F7F6F3;
        --mp-chip-bg: #111111;
        --mp-chip-ink: #FFFFFF;
        --mp-chip-line: transparent;
        --mp-chip-n: rgba(255,255,255,0.14);
        --mp-toast-bg: #111111;
        --mp-toast-ink: #FFFFFF;
        --mp-scrim: radial-gradient(1200px 800px at 50% -10%, rgba(17,17,17,0.045), rgba(17,17,17,0.02) 60%, rgba(17,17,17,0) 100%);
      }
      /* --- Dark theme: overlay adapts to dark host pages --- */
      :host([data-theme="dark"]) {
        --mp-accent: #FBFBFA;
        --mp-accent-soft: rgba(0,0,0,0.34);
        --mp-accent-fill: rgba(251,251,250,0.06);
        --mp-pick: #7FBE86;
        --mp-pick-fill: rgba(127,190,134,0.14);
        --mp-pick-ring: rgba(127,190,134,0.5);
        --mp-panel: #17181A;
        --mp-panel-line: rgba(255,255,255,0.12);
        --mp-panel-ink: #C7C9CC;
        --mp-panel-ink-strong: #FBFBFA;
        --mp-kbd-bg: rgba(255,255,255,0.06);
        --mp-chip-bg: #FBFBFA;
        --mp-chip-ink: #17181A;
        --mp-chip-line: transparent;
        --mp-chip-n: rgba(0,0,0,0.10);
        --mp-toast-bg: #FBFBFA;
        --mp-toast-ink: #17181A;
        --mp-scrim: radial-gradient(1200px 800px at 50% -10%, rgba(0,0,0,0.28), rgba(0,0,0,0.14) 60%, rgba(0,0,0,0) 100%);
      }

      .layer {
        position: fixed; inset: 0; pointer-events: none;
      }
      .backdrop {
        position: fixed; inset: 0;
        background: var(--mp-scrim);
        opacity: 0;
        transition: opacity 200ms cubic-bezier(0.16,1,0.3,1);
      }
      .backdrop.on { opacity: 1; }

      .hi, .pick {
        position: fixed;
        left: 0; top: 0;
        width: 0; height: 0;
        border-radius: 6px;
        pointer-events: none;
        transition: transform 90ms cubic-bezier(0.16,1,0.3,1),
                    width 90ms cubic-bezier(0.16,1,0.3,1),
                    height 90ms cubic-bezier(0.16,1,0.3,1),
                    opacity 160ms ease;
        will-change: transform, width, height;
      }
      .hi {
        border: 2px solid var(--mp-accent);
        box-shadow: 0 0 0 9999px var(--mp-accent-soft),
                    0 0 0 1px var(--mp-accent) inset;
        background: var(--mp-accent-fill);
        opacity: 0;
      }
      .hi.on { opacity: 1; }
      :host([data-theme="dark"]) .hi {
        box-shadow: 0 0 0 9999px var(--mp-accent-soft),
                    0 0 0 1px var(--mp-accent) inset,
                    0 0 12px 0 rgba(251,251,250,0.28);
      }
      .pick {
        border: 1.5px solid var(--mp-pick);
        background: var(--mp-pick-fill);
        box-shadow: inset 0 0 0 1px var(--mp-pick-ring);
      }
      .pick::after {
        content: attr(data-idx);
        position: absolute;
        top: -10px; left: -10px;
        min-width: 20px; height: 20px;
        padding: 0 6px;
        background: var(--mp-pick); color: #FFFFFF;
        font: 600 11px/20px "Geist Mono", "SF Mono", ui-monospace, monospace;
        border-radius: 10px;
        text-align: center;
        letter-spacing: 0.02em;
      }

      .tag {
        position: fixed;
        padding: 6px 8px 6px 10px;
        background: var(--mp-chip-bg); color: var(--mp-chip-ink);
        border: 1px solid var(--mp-chip-line);
        font: 500 11px/1.3 "Geist Mono", "SF Mono", ui-monospace, monospace;
        border-radius: 6px;
        display: inline-flex; align-items: center; gap: 8px;
        white-space: nowrap; max-width: 60vw;
        overflow: hidden; text-overflow: ellipsis;
        opacity: 0; transform: translateY(-4px);
        transition: opacity 140ms ease, transform 140ms cubic-bezier(0.16,1,0.3,1);
        pointer-events: none;
      }
      .tag.on { opacity: 1; transform: translateY(0); }
      .tag .sel { opacity: 0.72; overflow: hidden; text-overflow: ellipsis; }
      .tag .n {
        flex: none;
        background: var(--mp-chip-n);
        border-radius: 3px;
        padding: 1px 5px;
        font-size: 10px;
      }

      .hud {
        position: fixed;
        left: 50%; bottom: 24px;
        transform: translateX(-50%) translateY(8px);
        opacity: 0;
        transition: opacity 200ms ease, transform 240ms cubic-bezier(0.16,1,0.3,1);
        background: var(--mp-panel);
        border: 1px solid var(--mp-panel-line);
        border-radius: 10px;
        padding: 10px 14px;
        display: flex; align-items: center; gap: 14px;
        font: 500 12px/1.2 "SF Pro Text", "Geist Sans", "Helvetica Neue", system-ui, sans-serif;
        color: var(--mp-panel-ink);
        pointer-events: none;
      }
      .hud.on { opacity: 1; transform: translateX(-50%) translateY(0); }
      .hud .count { font-family: "Geist Mono", "SF Mono", ui-monospace, monospace; color: var(--mp-panel-ink-strong); }
      .hud kbd {
        font: 500 10px/1 "Geist Mono", "SF Mono", ui-monospace, monospace;
        border: 1px solid var(--mp-panel-line); border-radius: 4px;
        background: var(--mp-kbd-bg);
        color: var(--mp-panel-ink);
        padding: 3px 5px;
      }
      .hud .dot {
        width: 4px; height: 4px; border-radius: 50%;
        background: var(--mp-panel-line);
      }

      .toast {
        position: fixed;
        left: 50%; top: 24px;
        transform: translateX(-50%) translateY(-8px);
        opacity: 0;
        transition: opacity 180ms ease, transform 220ms cubic-bezier(0.16,1,0.3,1);
        background: var(--mp-toast-bg); color: var(--mp-toast-ink);
        padding: 10px 14px;
        border-radius: 8px;
        font: 500 12px/1.2 "SF Pro Text", "Geist Sans", "Helvetica Neue", system-ui, sans-serif;
        display: inline-flex; align-items: center; gap: 10px;
        max-width: 80vw;
        pointer-events: none;
      }
      .toast.on { opacity: 1; transform: translateX(-50%) translateY(0); }
      .toast .k {
        font-family: "Geist Mono", "SF Mono", ui-monospace, monospace;
        opacity: 0.68;
        font-size: 11px;
      }
      .toast.err { background: #9F2F2D; color: #FFFFFF; }

      @media (prefers-reduced-motion: reduce) {
        .hi, .pick, .tag, .hud, .toast, .backdrop { transition: none !important; }
      }
    `;

    const backdrop = document.createElement("div");
    backdrop.className = "backdrop";

    const layer = document.createElement("div");
    layer.className = "layer";

    const hi = document.createElement("div");
    hi.className = "hi";

    const tag = document.createElement("div");
    tag.className = "tag";
    const tagSel = document.createElement("span");
    tagSel.className = "sel";
    const tagN = document.createElement("span");
    tagN.className = "n";
    tag.append(tagSel, tagN);

    const hud = document.createElement("div");
    hud.className = "hud";
    hud.innerHTML = ""; // will build safely
    const hudSpan = document.createElement("span");
    const hudCount = document.createElement("span");
    hudCount.className = "count";
    hudCount.textContent = "0";
    const hudLabel = document.createElement("span");
    hudLabel.textContent = " picked";
    hudSpan.append(hudCount, hudLabel);

    const dot1 = document.createElement("span"); dot1.className = "dot";
    const kbdEnter = document.createElement("kbd"); kbdEnter.textContent = "Enter";
    const lblEnter = document.createElement("span"); lblEnter.textContent = "copy";
    const dot2 = document.createElement("span"); dot2.className = "dot";
    const kbdShift = document.createElement("kbd"); kbdShift.textContent = "Shift+Click";
    const lblShift = document.createElement("span"); lblShift.textContent = "add";
    const dot3 = document.createElement("span"); dot3.className = "dot";
    const kbdEsc = document.createElement("kbd"); kbdEsc.textContent = "Esc";
    const lblEsc = document.createElement("span"); lblEsc.textContent = "cancel";

    hud.append(hudSpan, dot1, kbdEnter, lblEnter, dot2, kbdShift, lblShift, dot3, kbdEsc, lblEsc);

    const toast = document.createElement("div");
    toast.className = "toast";

    layer.append(hi);
    shadow.append(style, backdrop, layer, tag, hud, toast);

    state.shadowHost = host;
    state.shadow = shadow;
    state.els = { backdrop, layer, hi, tag, tagSel, tagN, hud, hudCount, toast };
  }

  function removeOverlay() {
    if (state.shadowHost && state.shadowHost.parentNode) {
      state.shadowHost.parentNode.removeChild(state.shadowHost);
    }
    state.shadowHost = null;
    state.shadow = null;
    state.els = {};
  }

  // ---------- theme detection ----------
  function parseRgb(str) {
    if (!str) return null;
    const m = str.match(/rgba?\(([^)]+)\)/i);
    if (!m) return null;
    const parts = m[1].split(",").map((s) => parseFloat(s.trim()));
    const [r, g, b, a = 1] = parts;
    if ([r, g, b].some((n) => Number.isNaN(n))) return null;
    return { r, g, b, a };
  }

  function relLuminance({ r, g, b }) {
    const lin = [r, g, b].map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.4152 * lin[2];
  }

  // Walk up from <body> to find the first opaque background color; fall back to
  // sampling the element under the viewport centre. Returns "dark" | "light".
  function detectPageTheme() {
    const candidates = [];
    const centre = document.elementFromPoint(
      Math.floor(window.innerWidth / 2),
      Math.floor(window.innerHeight / 2)
    );
    let node = centre || document.body;
    while (node && node.nodeType === Node.ELEMENT_NODE) {
      if (node.closest && node.closest("#mdpick-host")) { node = node.parentElement; continue; }
      const bg = getComputedStyle(node).backgroundColor;
      const rgb = parseRgb(bg);
      if (rgb && rgb.a >= 0.5) { candidates.push(rgb); break; }
      node = node.parentElement;
    }
    if (!candidates.length) {
      const bodyBg = parseRgb(getComputedStyle(document.body || document.documentElement).backgroundColor);
      const htmlBg = parseRgb(getComputedStyle(document.documentElement).backgroundColor);
      const pick = (bodyBg && bodyBg.a >= 0.5 ? bodyBg : null) || (htmlBg && htmlBg.a >= 0.5 ? htmlBg : null);
      if (pick) candidates.push(pick);
    }
    if (!candidates.length) {
      // No opaque background found — use the color-scheme / prefers-color-scheme hint.
      const scheme = getComputedStyle(document.documentElement).colorScheme || "";
      if (/dark/.test(scheme)) return "dark";
      if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
      return "light";
    }
    return relLuminance(candidates[0]) < 0.35 ? "dark" : "light";
  }

  function applyTheme() {
    if (!state.shadowHost) return;
    const theme = detectPageTheme();
    state.shadowHost.setAttribute("data-theme", theme);
  }

  // ---------- picker mechanics ----------
  function cssPathShort(el) {
    if (!(el instanceof Element)) return "";
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === Node.ELEMENT_NODE && depth < 4) {
      let seg = cur.tagName.toLowerCase();
      if (cur.id) { seg += `#${cur.id}`; parts.unshift(seg); break; }
      if (cur.classList.length) {
        seg += "." + Array.from(cur.classList).slice(0, 2).join(".");
      }
      parts.unshift(seg);
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(" › ");
  }

  function rectOf(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }

  function placeBox(box, rect) {
    // Use transform for smooth animation
    box.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
    box.style.width = `${Math.max(0, rect.w)}px`;
    box.style.height = `${Math.max(0, rect.h)}px`;
  }

  function updateHover(el) {
    const { hi, tag, tagSel, tagN } = state.els;
    if (!el || el === state.shadowHost || el.closest?.("#mdpick-host")) {
      hi.classList.remove("on");
      tag.classList.remove("on");
      state.hovered = null;
      return;
    }
    state.hovered = el;
    const r = rectOf(el);
    placeBox(hi, r);
    hi.classList.add("on");

    tagSel.textContent = cssPathShort(el);
    const idx = state.picks.indexOf(el);
    tagN.textContent = idx >= 0 ? `#${idx + 1}` : `${el.tagName.toLowerCase()}`;

    // Position tag near top-left of the element, clamped in viewport
    const tagW = Math.min(tag.offsetWidth || 240, window.innerWidth - 16);
    let x = r.x;
    let y = r.y - 28;
    if (y < 8) y = Math.min(r.y + r.h + 6, window.innerHeight - 32);
    x = Math.max(8, Math.min(x, window.innerWidth - tagW - 8));
    tag.style.transform = `translate(${x}px, ${y}px)`;
    tag.classList.add("on");
  }

  function refreshPicksLayer() {
    const layer = state.els.layer;
    // remove existing .pick nodes but keep .hi
    Array.from(layer.querySelectorAll(".pick")).forEach((n) => n.remove());
    state.picks.forEach((el, i) => {
      if (!el.isConnected) return;
      const box = document.createElement("div");
      box.className = "pick";
      box.dataset.idx = String(i + 1);
      placeBox(box, rectOf(el));
      layer.appendChild(box);
    });
    state.els.hudCount.textContent = String(state.picks.length);
  }

  function scheduleReflow() {
    if (state.rafId) return;
    state.rafId = requestAnimationFrame(() => {
      state.rafId = 0;
      if (state.hovered && state.hovered.isConnected) {
        updateHover(state.hovered);
      } else {
        state.els.hi?.classList.remove("on");
        state.els.tag?.classList.remove("on");
      }
      refreshPicksLayer();
    });
  }

  function togglePick(el) {
    const idx = state.picks.indexOf(el);
    if (idx >= 0) state.picks.splice(idx, 1);
    else state.picks.push(el);
    refreshPicksLayer();
  }

  // ---------- clipboard + toast ----------
  async function copyText(text, htmlAlso) {
    try {
      if (htmlAlso && navigator.clipboard && window.ClipboardItem) {
        const item = new ClipboardItem({
          "text/plain": new Blob([text], { type: "text/plain" }),
          "text/html": new Blob([`<pre>${text.replace(/[&<>]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;"}[c]))}</pre>`], { type: "text/html" }),
        });
        await navigator.clipboard.write([item]);
        return true;
      }
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      // Fallback: hidden textarea
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;";
        ta.dataset.mdpickIgnore = "1";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        return ok;
      } catch {
        return false;
      }
    }
  }

  function showToast(message, kind) {
    const t = state.els.toast;
    if (!t) return;
    t.textContent = "";
    t.classList.remove("err");
    if (kind === "err") t.classList.add("err");
    const label = document.createElement("span");
    label.textContent = message;
    t.appendChild(label);
    t.classList.add("on");
    clearTimeout(showToast._to);
    showToast._to = setTimeout(() => t.classList.remove("on"), state.settings.toastDurationMs || 1600);
  }

  // ---------- finalize ----------
  function buildMarkdown() {
    const picks = state.picks.length ? state.picks : (state.hovered ? [state.hovered] : []);
    if (!picks.length) return "";
    const parts = picks.map((el) => elementToMarkdown(el)).filter(Boolean);
    let md = parts.join(state.settings.multiSelectSeparator);
    md = wrap(md, state.settings.wrapWidth);
    if (state.settings.addFrontMatter) {
      const fm = [
        "---",
        `title: ${JSON.stringify(document.title || "")}`,
        `source: ${location.href}`,
        `date: ${new Date().toISOString()}`,
        "---",
        "",
      ].join("\n");
      md = fm + "\n" + md;
    }
    return md;
  }

  async function finalize() {
    const md = buildMarkdown();
    if (!md) { showToast("Nothing selected", "err"); return; }
    const ok = await copyText(md, state.settings.copyAsHtmlToo);
    const n = state.picks.length || 1;
    if (ok) {
      showToast(`Copied ${n} block${n === 1 ? "" : "s"} as Markdown`);
      // brief flash-out of picks then deactivate
      setTimeout(() => deactivate(), 220);
    } else {
      showToast("Clipboard blocked — try again", "err");
    }
  }

  // ---------- activate / deactivate ----------
  function lockScroll() {
    // Optional: keep scroll interactions so user can navigate large pages.
    // We do NOT lock scroll; but we do prevent text selection during picking.
    document.documentElement.style.userSelect = "none";
    state.scrollLocked = true;
  }
  function unlockScroll() {
    if (!state.scrollLocked) return;
    document.documentElement.style.userSelect = "";
    state.scrollLocked = false;
  }

  function elementAtCursor(x, y) {
    // Temporarily hide the shadow host to hit-test underneath
    const host = state.shadowHost;
    let prev = "";
    if (host) { prev = host.style.pointerEvents; host.style.pointerEvents = "none"; }
    const el = document.elementFromPoint(x, y);
    if (host) host.style.pointerEvents = prev;
    if (!el) return null;
    if (el.closest && el.closest("#mdpick-host")) return null;
    return el;
  }

  function bestBlockAncestor(el) {
    // Walk up through tiny inline nodes so hovering a word picks the paragraph.
    // But if user holds Alt, keep the exact element they hovered.
    if (!el) return el;
    let cur = el;
    for (let i = 0; i < 6 && cur && cur.parentElement; i++) {
      const r = cur.getBoundingClientRect();
      if (r.width * r.height > 40 && (BLOCK.has(cur.tagName) || cur.tagName === "LI" || cur.tagName === "TR" || cur.tagName === "TD" || cur.tagName === "TH")) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return el;
  }

  function onMouseMove(e) {
    if (!state.active) return;
    const el = elementAtCursor(e.clientX, e.clientY);
    if (!el) { updateHover(null); return; }
    const target = e.altKey ? el : bestBlockAncestor(el);
    updateHover(target);
  }

  function onClick(e) {
    if (!state.active) return;
    // Block the page's own handlers while active
    e.preventDefault();
    e.stopPropagation();
    const el = elementAtCursor(e.clientX, e.clientY);
    if (!el) return;
    const target = e.altKey ? el : bestBlockAncestor(el);
    if (!target) return;
    if (e.shiftKey || e.metaKey || e.ctrlKey) {
      togglePick(target);
      updateHover(target);
    } else {
      // Single click: pick this one and finalize
      state.picks = [target];
      refreshPicksLayer();
      finalize();
    }
  }

  function onKey(e) {
    if (!state.active) {
      // double-tap chord detector — only when not active
      if (!state.settings?.doubleTapEnabled) return;
      const wanted = state.settings.doubleTapKey || "Alt";
      if (e.key === wanted && e.type === "keydown" && !e.repeat) {
        const now = performance.now();
        if (now - state.lastAltDown < state.settings.doubleTapWindowMs) {
          state.lastAltDown = 0;
          activate();
          e.preventDefault();
        } else {
          state.lastAltDown = now;
        }
      }
      return;
    }
    // active
    if (e.type !== "keydown") return;
    if (e.key === "Escape") { e.preventDefault(); deactivate(); return; }
    if (e.key === "Enter") { e.preventDefault(); finalize(); return; }
    if (e.key === "Backspace" && state.picks.length) {
      e.preventDefault();
      state.picks.pop();
      refreshPicksLayer();
      return;
    }
    if (e.key === "a" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      // Select the topmost visible article/main as a convenience
      const main = document.querySelector("main, article, [role='main']");
      if (main) { state.picks = [main]; refreshPicksLayer(); updateHover(main); }
      return;
    }
  }

  function onScrollOrResize() { scheduleReflow(); }
  function onBlur() { if (state.active) deactivate(); }

  function activate() {
    if (state.active) return;
    state.active = true;
    state.picks = [];
    ensureOverlay();
    applyTheme();
    lockScroll();

    state.els.backdrop.classList.add("on");
    state.els.hud.classList.add("on");

    state.moveHandler = onMouseMove;
    state.clickHandler = onClick;
    state.scrollHandler = onScrollOrResize;
    state.resizeHandler = onScrollOrResize;
    state.blurHandler = onBlur;

    window.addEventListener("mousemove", state.moveHandler, true);
    window.addEventListener("click", state.clickHandler, true);
    window.addEventListener("scroll", state.scrollHandler, true);
    window.addEventListener("resize", state.resizeHandler, true);
    window.addEventListener("blur", state.blurHandler, true);
    // key handler stays installed always (for double-tap); no rebind needed
    refreshPicksLayer();
  }

  function deactivate() {
    if (!state.active) return;
    state.active = false;
    unlockScroll();

    if (state.els.backdrop) state.els.backdrop.classList.remove("on");
    if (state.els.hi) state.els.hi.classList.remove("on");
    if (state.els.tag) state.els.tag.classList.remove("on");
    if (state.els.hud) state.els.hud.classList.remove("on");

    if (state.moveHandler) window.removeEventListener("mousemove", state.moveHandler, true);
    if (state.clickHandler) window.removeEventListener("click", state.clickHandler, true);
    if (state.scrollHandler) window.removeEventListener("scroll", state.scrollHandler, true);
    if (state.resizeHandler) window.removeEventListener("resize", state.resizeHandler, true);
    if (state.blurHandler) window.removeEventListener("blur", state.blurHandler, true);

    state.moveHandler = state.clickHandler = state.scrollHandler = state.resizeHandler = state.blurHandler = null;
    state.picks = [];
    state.hovered = null;

    // remove overlay after transitions
    setTimeout(() => { if (!state.active) removeOverlay(); }, 260);
  }

  // ---------- message + key bootstrap ----------
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
      if (!state.settings) await loadSettings();
      if (msg?.type === "MDPICK_TOGGLE") {
        if (state.active) deactivate();
        else activate();
        sendResponse({ ok: true, active: state.active });
      }
    })();
    return true; // async
  });

  chrome.storage.onChanged?.addListener?.((changes, area) => {
    if (area !== "sync") return;
    if (!state.settings) return;
    for (const [k, v] of Object.entries(changes)) {
      state.settings[k] = v.newValue;
    }
  });

  // Install the always-on key listener (for double-tap chord).
  window.addEventListener("keydown", (e) => { onKey(e); }, true);
  window.addEventListener("keyup", (e) => { onKey(e); }, true);

  // Auto cleanup on navigation / unload
  window.addEventListener("pagehide", () => {
    try { deactivate(); } catch {}
  }, { once: true });

  // Kick off settings load
  loadSettings();
})();
