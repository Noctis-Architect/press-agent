/// <reference lib="dom" />
/**
 * Browser-side extractor for the HTML → Elementor converter.
 *
 * This function is serialized with Function.prototype.toString() and executed
 * inside headless Chromium against the agent's HTML. It must stay self-contained
 * (no imports, no closures over module scope).
 *
 * It classifies the DOM into Elementor-shaped nodes, captures computed styles at
 * the current viewport width, and collects CSS rules that cannot be expressed as
 * computed values (pseudo-elements, :hover, keyframes, styles of inline spans).
 */
/* eslint-disable */
export function paExtract(opts: { outId: string; full: boolean }): void {
  const W: any = window as any;
  const doc: any = document;

  const SKIP = new Set(["script", "style", "link", "meta", "noscript", "template", "title", "head", "base"]);
  const UNSUPPORTED = new Set([
    "form", "input", "textarea", "select", "iframe", "video", "audio", "canvas", "table",
    "object", "embed", "dialog", "details", "picture", "math"
  ]);
  const INLINE = new Set([
    "a", "span", "strong", "b", "em", "i", "u", "s", "small", "mark", "code", "sup", "sub", "br",
    "abbr", "time", "del", "ins", "q", "cite", "kbd", "bdi", "bdo", "label", "wbr", "data", "var"
  ]);
  const CONTAINER_TAGS = new Set(["section", "article", "header", "footer", "nav", "aside", "main"]);
  const DYN = /::?(before|after|hover|focus-visible|focus-within|focus|active|visited|placeholder|marker|selection|first-letter|first-line)\b/g;

  const all: Element[] = Array.from(doc.body.querySelectorAll("*"));
  const pidOf = new Map<Element, number>();
  all.forEach((el, i) => pidOf.set(el, i + 1));

  const isIconEl = (el: Element): boolean => {
    const tag = el.tagName.toLowerCase();
    if (el.hasAttribute("data-icon")) return true;
    if ((tag === "i" || tag === "span") && /(^|\s)(fa[srlbd]?|fa-[a-z0-9-]+)(\s|$)/.test(el.className || "") && !(el.textContent || "").trim()) return true;
    return false;
  };
  const iconClass = (el: Element): string => {
    const d = el.getAttribute("data-icon");
    if (d) return d;
    const cls = (el.className || "").split(/\s+/).filter((c: string) => /^fa/.test(c));
    if (cls.length === 1 && cls[0].startsWith("fa-")) return "fas " + cls[0];
    return cls.join(" ");
  };

  const cs = (el: Element, pseudo?: string) => W.getComputedStyle(el, pseudo || null);
  const px = (v: string) => { const n = parseFloat(v); return isNaN(n) ? 0 : n; };

  /** Inline-only content (text + inline tags) with visible text. */
  const isTextLeaf = (el: Element, allowIcons: boolean): boolean => {
    if (!(el.textContent || "").trim()) return false;
    const check = (node: Element): boolean => {
      for (const c of Array.from(node.children)) {
        const t = c.tagName.toLowerCase();
        if (t === "svg" || isIconEl(c)) { if (allowIcons) continue; return false; }
        if (!INLINE.has(t)) return false;
        const d = cs(c).display;
        if (d === "block" || d === "flex" || d === "grid") return false;
        if (!check(c)) return false;
      }
      return true;
    };
    return check(el);
  };

  const looksLikeButton = (el: Element): boolean => {
    const s = cs(el);
    const bg = s.backgroundColor !== "rgba(0, 0, 0, 0)" && s.backgroundColor !== "transparent";
    const border = px(s.borderTopWidth) > 0 && s.borderTopStyle !== "none";
    const pad = px(s.paddingLeft) >= 8 && px(s.paddingTop) >= 4;
    return (bg || border || s.backgroundImage !== "none" || pad) && s.display !== "inline";
  };

  /* --------------------------------------------------------- CSS rules */
  type RuleRec = { sel: string; style: any; media: string | null };
  const staticRules: RuleRec[] = [];
  const dynamicRules: RuleRec[] = [];
  const globalCss: string[] = [];

  const hasDyn = (sel: string) => { DYN.lastIndex = 0; return DYN.test(sel); };
  const walkRules = (rules: any, media: string | null) => {
    for (const r of Array.from(rules) as any[]) {
      if (r.type === 1) {
        const rec = { sel: r.selectorText, style: r.style, media };
        (hasDyn(r.selectorText) ? dynamicRules : staticRules).push(rec);
        // A selector list may mix dynamic and static parts; static parts are also handled as static.
        if (hasDyn(r.selectorText) && splitTop(r.selectorText, ",").some((s: string) => !hasDyn(s))) staticRules.push(rec);
      } else if (r.type === 4) {
        walkRules(r.cssRules, r.media.mediaText);
      } else if (r.type === 12) {
        walkRules(r.cssRules, media);
      } else if (r.type === 7 || r.type === 5) {
        globalCss.push(r.cssText);
      }
    }
  };

  function splitTop(sel: string, sep: string): string[] {
    const out: string[] = []; let depth = 0; let cur = "";
    for (const ch of sel) {
      if (ch === "(" || ch === "[") depth++;
      if (ch === ")" || ch === "]") depth--;
      if (ch === sep && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
      cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }
  /** Split a complex selector into [compound, combinator] pairs. */
  function compounds(sel: string): { c: string; comb: string }[] {
    const out: { c: string; comb: string }[] = []; let depth = 0; let cur = ""; let comb = "";
    const flush = () => { if (cur.trim()) { out.push({ c: cur.trim(), comb }); cur = ""; comb = ""; } };
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i];
      if (ch === "(" || ch === "[") depth++;
      if (ch === ")" || ch === "]") depth--;
      if (depth === 0 && (ch === ">" || ch === "+" || ch === "~")) { flush(); comb = ch; continue; }
      if (depth === 0 && /\s/.test(ch)) { if (cur.trim()) { flush(); comb = comb || " "; } continue; }
      cur += ch;
    }
    flush();
    if (out.length) out[0].comb = "";
    return out;
  }
  const stripDyn = (c: string) => { const b = c.replace(DYN, "").replace(/\(\)/g, ""); return b || "*"; };
  const pseudoOf = (c: string) => { const m = c.match(DYN); return m ? m.join("") : ""; };

  for (const sheet of Array.from(doc.styleSheets) as any[]) {
    try { walkRules(sheet.cssRules, null); } catch { /* cross-origin sheet (e.g. Google Fonts) */ }
  }

  const mediaOk = (m: string | null) => !m || W.matchMedia(m).matches;

  /** Last-declared authored value for a property (inline style wins). */
  const authored = (el: Element, prop: string): string => {
    const inline = (el as any).style?.getPropertyValue(prop);
    if (inline) return inline;
    let val = "";
    for (const r of staticRules) {
      if (!mediaOk(r.media)) continue;
      const v = r.style.getPropertyValue(prop);
      if (!v) continue;
      try { if (el.matches(r.sel)) val = v; } catch { /* invalid selector */ }
    }
    return val;
  };

  /* Raw declaration text from <style> sources: CSSOM loses var()-based shorthands
     (e.g. background: linear-gradient(var(--a),...) followed by background-clip). */
  const normSel = (sel: string) => sel.replace(/\s*([>+~,])\s*/g, "$1").replace(/\s+/g, " ").trim();
  const rawDecls = new Map<string, string>();
  const parseCss = (text: string, media: string | null) => {
    text = text.replace(/\/\*[\s\S]*?\*\//g, "");
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf("{", i);
      if (open < 0) break;
      const head = text.slice(i, open).trim();
      let depth = 1, j = open + 1;
      while (j < text.length && depth) { if (text[j] === "{") depth++; else if (text[j] === "}") depth--; j++; }
      const body = text.slice(open + 1, j - 1);
      if (/^@media/i.test(head)) parseCss(body, head.replace(/^@media\s*/i, "").trim());
      else if (/^@supports/i.test(head)) parseCss(body, media);
      else if (!/^@/.test(head)) rawDecls.set(`${media || ""}|${normSel(head)}`, body.trim().replace(/;\s*$/, ""));
      i = j;
    }
  };
  for (const st of Array.from(doc.querySelectorAll("style")) as any[]) parseCss(st.textContent || "", null);
  const normMedia = (m: string | null) => (m || "").replace(/\s+/g, " ").replace(/\(\s*/g, "(").replace(/\s*\)/g, ")").replace(/\s*:\s*/g, ":").trim();
  const rawFor = (r: { sel: string; media: string | null }) => {
    for (const [k, v] of rawDecls) {
      const [m, sel] = [k.slice(0, k.indexOf("|")), k.slice(k.indexOf("|") + 1)];
      if (sel === normSel(r.sel) && normMedia(m) === normMedia(r.media)) return v;
    }
    return "";
  };

  /** Declarations of a rule; shorthands written with var() keep their original text. */
  const SHORTHANDS = ["background", "border-radius", "border", "margin", "padding", "font", "flex", "grid", "transition", "animation", "inset", "gap", "outline", "list-style", "text-decoration", "place-items", "place-content", "overflow", "columns"];
  const declText = (style: any): string => {
    const out: string[] = []; const seen = new Set<string>();
    for (let i = 0; i < style.length; i++) {
      const name = style[i];
      const val = style.getPropertyValue(name);
      if (val) { out.push(`${name}: ${val}${style.getPropertyPriority(name) ? " !important" : ""}`); continue; }
      const sh = SHORTHANDS.find((p) => name === p || name.startsWith(p + "-"));
      const shVal = sh ? style.getPropertyValue(sh) : "";
      if (sh && shVal && !seen.has(sh)) { seen.add(sh); out.push(`${sh}: ${shVal}`); }
    }
    return out.join("; ");
  };

  const resolveVars = (text: string, el: Element): string => {
    const s = cs(el);
    let out = text; let guard = 0;
    while (/var\(--/.test(out) && guard++ < 10) {
      out = out.replace(/var\((--[\w-]+)\s*(?:,\s*([^()]*(?:\([^()]*\))?[^()]*))?\)/g, (_m: string, name: string, fb: string) => {
        const v = s.getPropertyValue(name).trim();
        return v || (fb || "").trim() || "initial";
      });
    }
    return out;
  };

  /* -------------------------------------------------------- styles */
  const STYLE_PROPS = [
    "display", "position", "top", "right", "bottom", "left", "zIndex", "boxSizing", "minHeight", "maxWidth",
    "marginTop", "marginRight", "marginBottom", "marginLeft", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "borderTopStyle",
    "borderTopColor", "borderRightColor", "borderBottomColor", "borderLeftColor",
    "borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius",
    "backgroundColor", "backgroundImage", "backgroundSize", "backgroundPosition", "backgroundRepeat", "backgroundClip",
    "backgroundOrigin", "webkitBackgroundClip", "webkitTextFillColor", "boxShadow", "opacity", "filter", "backdropFilter",
    "mixBlendMode", "clipPath", "transform", "transition", "transitionDuration", "animation", "animationName", "overflow", "overflowX", "overflowY",
    "flexDirection", "flexWrap", "justifyContent", "justifyItems", "alignItems", "alignSelf", "rowGap", "columnGap", "flexGrow",
    "flexShrink", "flexBasis", "order", "gridTemplateColumns", "gridAutoFlow", "gridColumnEnd", "gridColumnStart",
    "color", "fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing", "wordSpacing",
    "textTransform", "textDecorationLine", "textDecorationColor", "textAlign", "textShadow", "whiteSpace", "direction",
    "objectFit", "aspectRatio", "cursor", "visibility", "listStyleType", "fontFeatureSettings", "height", "width"
  ];
  const AUTHORED = ["width", "max-width", "left", "right", "top", "bottom", "transform", "flex-basis", "height", "min-height"];

  const styleOf = (el: Element) => {
    const s = cs(el); const o: any = {};
    for (const p of STYLE_PROPS) o[p] = s[p];
    const r = el.getBoundingClientRect();
    // offsetWidth/Height ignore transforms (scale), which is what layout settings need.
    const ow = (el as any).offsetWidth, oh = (el as any).offsetHeight;
    o.rect = { x: r.left, y: r.top + W.scrollY, w: typeof ow === "number" ? ow : r.width, h: typeof oh === "number" ? oh : r.height };
    const parent = el.parentElement;
    if (parent) {
      const ps = cs(parent);
      o.parentContentW = (parent as any).clientWidth - px(ps.paddingLeft) - px(ps.paddingRight);
      o.parentDisplay = ps.display; o.parentDir = ps.flexDirection; o.parentAlign = ps.alignItems; o.parentTextAlign = ps.textAlign;
    }
    o.authored = {};
    for (const p of AUTHORED) { const v = authored(el, p); if (v) o.authored[p] = resolveVars(v, el); }
    return o;
  };

  /* ----------------------------------------------------- classify tree */
  const leafOwner = new Map<Element, number>(); // inline descendant -> leaf pid
  const listItemOf = new Map<Element, { pid: number; index: number }>();
  const subtreeOwner = new Map<Element, number>(); // descendants of unsupported nodes

  const markSubtree = (el: Element, map: Map<Element, number>, pid: number) => {
    for (const d of Array.from(el.querySelectorAll("*"))) map.set(d, pid);
  };

  const node = (el: Element): any => {
    const tag = el.tagName.toLowerCase();
    if (SKIP.has(tag) || el.id === opts.outId) return null;
    const pid = pidOf.get(el)!;
    const base: any = { pid, tag, cls: el.className && typeof el.className === "string" ? el.className : "", style: styleOf(el) };

    if (UNSUPPORTED.has(tag) || tag === "svg") {
      markSubtree(el, subtreeOwner, pid);
      return { ...base, kind: "unsupported", reason: tag === "svg" ? "inline-svg" : `<${tag}> has no native Elementor widget`, html: opts.full ? el.outerHTML : "" };
    }
    if (tag === "img") return { ...base, kind: "image", src: (el as HTMLImageElement).currentSrc || (el as HTMLImageElement).src, alt: el.getAttribute("alt") || "" };
    if (tag === "hr") return { ...base, kind: "divider" };
    if (isIconEl(el)) return { ...base, kind: "icon", icon: iconClass(el), iconStyle: styleOf(el) };

    if ((tag === "ul" || tag === "ol") && el.children.length && Array.from(el.children).every((li) => li.tagName.toLowerCase() === "li" && (isTextLeaf(li, true) || !(li.textContent || "").trim()))) {
      const items = Array.from(el.children).map((li, i) => {
        listItemOf.set(li, { pid, index: i + 1 });
        markSubtree(li, leafOwner, pid);
        const ic = Array.from(li.children).find(isIconEl);
        const textEl = li.querySelector(".text, span:not([class*=fa])") || li;
        return { text: (li.textContent || "").trim(), html: li.innerHTML, icon: ic ? iconClass(ic) : "", style: styleOf(li), textStyle: styleOf(textEl), before: cs(li, "::before").content !== "none" };
      });
      const listStyle = cs(el.children[0]).listStyleType;
      return { ...base, kind: listStyle === "none" ? "icon-list" : "text-list", items, html: el.outerHTML };
    }

    const allowIcons = tag === "a" || tag === "button";
    if (isTextLeaf(el, allowIcons)) {
      markSubtree(el, leafOwner, pid);
      const droppedIcons = el.querySelectorAll("svg, i[class*=fa], [data-icon]").length;
      const html = el.innerHTML.trim();
      const href = tag === "a" ? el.getAttribute("href") || "" : (el.closest("a")?.getAttribute("href") || "");
      if (/^h[1-6]$/.test(tag)) return { ...base, kind: "heading", html, href };
      if ((tag === "a" || tag === "button") && looksLikeButton(el)) return { ...base, kind: "button", text: (el.textContent || "").trim(), href, droppedIcons };
      if (tag === "p" || tag === "blockquote" || tag === "li" || (el.textContent || "").trim().length > 180) return { ...base, kind: "text", html, href };
      return { ...base, kind: "heading", html, href, inlineTag: tag === "a" ? "span" : tag === "span" ? "span" : "div" };
    }

    const kids: any[] = [];
    let strayText = false;
    for (const c of Array.from(el.childNodes)) {
      if (c.nodeType === 3 && (c.textContent || "").trim()) strayText = true;
      if (c.nodeType !== 1) continue;
      const n = node(c as Element);
      if (n) kids.push(n);
    }
    return {
      ...base, kind: "container", children: kids, strayText,
      htmlTag: CONTAINER_TAGS.has(tag) ? tag : (tag === "a" ? "a" : "div"),
      href: tag === "a" ? el.getAttribute("href") || "" : ""
    };
  };

  const roots: any[] = [];
  for (const c of Array.from(doc.body.children) as Element[]) {
    const n = node(c);
    if (n) roots.push(n);
  }

  /* ---------------------------------------------- dynamic rule copies */
  const copies: any[] = [];
  const blockCss: Record<number, string[]> = {};
  if (opts.full) {
    const resolveTarget = (el: Element) => {
      if (subtreeOwner.has(el)) return null;
      const li = listItemOf.get(el);
      if (li) return { pid: li.pid, item: li.index };
      const leaf = leafOwner.get(el);
      if (leaf !== undefined) return { pid: leaf, desc: true };
      const pid = pidOf.get(el);
      return pid ? { pid } : null;
    };

    // (a) dynamic rules (pseudo-elements, hover...) and (b) static rules on inline descendants of text leaves.
    const consider = [...dynamicRules.map((r) => ({ ...r, dyn: true })), ...staticRules.map((r) => ({ ...r, dyn: false }))];
    for (const r of consider) {
      for (const sel of splitTop(r.sel, ",")) {
        const dyn = hasDyn(sel);
        if (dyn !== r.dyn) continue;
        const comps = compounds(sel);
        const baseSel = comps.map((p) => (p.comb && p.comb !== " " ? ` ${p.comb} ` : p.comb) + stripDyn(p.c)).join("");
        let matched: Element[] = [];
        try { matched = Array.from(doc.body.querySelectorAll(baseSel)); } catch { continue; }
        const subjectPseudo = pseudoOf(comps[comps.length - 1].c);
        for (const el of matched) {
          const t = resolveTarget(el);
          if (!t) continue;
          if (!dyn && !t.desc) continue; // static rules on mapped nodes come from computed styles
          const chain: any[] = [];
          for (let i = 0; i < comps.length - 1; i++) {
            const ps = pseudoOf(comps[i].c);
            if (!ps) continue;
            let a = el.parentElement; const b = stripDyn(comps[i].c);
            while (a && !(a.matches && a.matches(b))) a = a.parentElement;
            const at = a ? resolveTarget(a) : null;
            if (at && !at.desc && at.item === undefined) chain.push({ pid: at.pid, pseudo: ps });
          }
          const decl = resolveVars(rawFor(r) || declText(r.style), el);
          copies.push({ media: r.media, decl, chain, target: { ...t, descSel: t.desc ? stripDyn(comps[comps.length - 1].c) : undefined }, pseudo: subjectPseudo });
        }
      }
    }

    // CSS for user-approved HTML fallback blocks: rules that match inside each unsupported subtree.
    const unsupportedEls = Array.from(new Set(Array.from(subtreeOwner.values()))).map((pid) => all[pid - 1]);
    for (const u of unsupportedEls) {
      const upid = pidOf.get(u)!;
      const inside = [u, ...Array.from(u.querySelectorAll("*"))];
      const out: string[] = [];
      const allRules = [...staticRules, ...dynamicRules];
      for (const r of allRules) {
        for (const sel of splitTop(r.sel, ",")) {
          const comps = compounds(sel);
          // Find the shortest suffix of the selector that still matches inside the subtree.
          for (let k = comps.length - 1; k >= 0; k--) {
            const suffix = comps.slice(k).map((p, i) => (i === 0 ? "" : p.comb && p.comb !== " " ? ` ${p.comb} ` : " ") + p.c).join("");
            const baseSuffix = comps.slice(k).map((p, i) => (i === 0 ? "" : p.comb && p.comb !== " " ? ` ${p.comb} ` : " ") + stripDyn(p.c)).join("");
            let hit = false;
            try { hit = inside.some((e) => e.matches(baseSuffix)); } catch { break; }
            if (!hit) continue;
            const fullBase = comps.map((p, i) => (i === 0 ? "" : p.comb && p.comb !== " " ? ` ${p.comb} ` : " ") + stripDyn(p.c)).join("");
            let fullHit = false;
            try { fullHit = inside.some((e) => e.matches(fullBase)); } catch { /* ignore */ }
            if (!fullHit) break;
            const rule = `.pa-block-${upid} ${suffix}{${resolveVars(rawFor(r) || declText(r.style), u)}}`;
            out.push(r.media ? `@media ${r.media}{${rule}}` : rule);
            break;
          }
        }
      }
      const s = cs(u);
      out.unshift(`.pa-block-${upid}{color:${s.color};font-family:${s.fontFamily};font-size:${s.fontSize};line-height:${s.lineHeight};direction:${s.direction}}`);
      blockCss[upid] = [...out, ...globalCss];
    }
  }

  const bs = cs(doc.body); const hs = cs(doc.documentElement);
  const transparent = (c: string) => c === "rgba(0, 0, 0, 0)" || c === "transparent";
  const result = {
    viewport: W.innerWidth,
    dir: bs.direction,
    bodyBg: { color: transparent(bs.backgroundColor) ? hs.backgroundColor : bs.backgroundColor, image: bs.backgroundImage !== "none" ? bs.backgroundImage : hs.backgroundImage },
    roots,
    copies,
    globalCss,
    blockCss
  };
  const json = JSON.stringify(result);
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)) as any);
  // When rendered inside a sizing iframe, hand the result to the host page (that is what --dump-dom prints).
  let host = doc;
  try { if (W.parent && W.parent !== W && W.parent.document) host = W.parent.document; } catch { /* cross-origin */ }
  const pre = host.createElement("pre");
  pre.id = opts.outId;
  pre.textContent = btoa(bin);
  host.body.appendChild(pre);
}
