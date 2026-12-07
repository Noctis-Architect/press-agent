/**
 * Node-side mapper for the HTML → Elementor converter.
 *
 * Turns the extractor output (computed styles at desktop / tablet / mobile)
 * into native Elementor JSON. Anything Elementor has no control for is emitted
 * as CSS scoped to the element ID ("CSS layer"), so the content stays editable
 * in Elementor while the design keeps its fidelity.
 */
import crypto from "crypto";

export type Viewport = "desktop" | "tablet" | "mobile";
export type Decision = "shortcode" | "skip" | { icon: string };

export interface ExtractResult {
  viewport: number;
  dir: string;
  bodyBg?: { color: string; image: string };
  roots: any[];
  copies: any[];
  globalCss: string[];
  blockCss: Record<string, string[]>;
}

export interface PendingNode {
  ref: string;
  tag: string;
  reason: string;
  preview: string;
  options: string[];
}

export interface MapResult {
  elements: any[];
  css: Map<string, string[]>; // element id -> rules
  globalCss: string[];
  pending: PendingNode[];
  blocks: { ref: string; elementId: string; html: string; css: string }[];
  notes: string[];
  stats: Record<string, number>;
  cssLayer: { element_id: string; kind: string; ref: string; properties: string[] }[];
}

const MEDIA: Record<Exclude<Viewport, "desktop">, string> = {
  tablet: "(max-width: 1024px)",
  mobile: "(max-width: 767px)"
};

/** Settings Elementor exposes per breakpoint. Others are desktop-only (diffs go to CSS). */
const RESPONSIVE = new Set([
  "width", "min_height", "flex_direction", "flex_justify_content", "flex_align_items", "flex_gap", "flex_wrap",
  "grid_columns_grid", "grid_rows_grid", "grid_gaps", "padding", "margin", "border_width", "border_radius",
  "_flex_align_self", "_flex_size", "_flex_order", "typography_font_size", "typography_line_height",
  "typography_letter_spacing", "typography_word_spacing", "icon_typography_font_size", "icon_typography_line_height",
  "align", "_margin", "_padding", "_element_width", "_element_custom_width", "_offset_x", "_offset_y", "_offset_x_end", "_offset_y_end",
  "grid_justify_items", "grid_align_items",
  "_offset_orientation_h", "_offset_orientation_v", "_border_width", "_border_radius", "text_padding",
  "space_between", "icon_size", "size", "text_indent", "image_border_radius", "height", "hide"
]);

const round = (n: number, d = 2) => {
  const f = Math.pow(10, d);
  return Math.round(n * f) / f;
};
const num = (v: any) => {
  const n = parseFloat(v);
  return isNaN(n) ? 0 : n;
};
const sz = (size: number, unit = "px") => ({ unit, size: round(size), sizes: [] });
const box = (t: number, r: number, b: number, l: number, unit = "px") => ({
  unit,
  top: String(round(t)),
  right: String(round(r)),
  bottom: String(round(b)),
  left: String(round(l)),
  isLinked: t === r && r === b && b === l
});
const isTransparent = (c: string) => !c || c === "transparent" || /rgba\([^)]*,\s*0\)$/.test(c);
const newId = () => crypto.randomBytes(4).toString("hex");

function rgbToHex(c: string): string {
  const m = c.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/);
  if (!m) return c;
  return "#" + [m[1], m[2], m[3]].map((x) => Number(x).toString(16).padStart(2, "0")).join("").toUpperCase();
}
const color = (c: string) => rgbToHex(c);

/** Split declarations on ";" outside quotes and parentheses (data URIs contain ";"). */
function splitDecls(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let q = "";
  let cur = "";
  for (const ch of text) {
    if (q) {
      if (ch === q) q = "";
    } else if (ch === '"' || ch === "'") q = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === ";" && depth === 0) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function splitTop(s: string, sep = ","): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === sep && depth === 0) {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Parse a single computed gradient with exactly two colour stops. */
function parseGradient(img: string): any | null {
  const m = img.match(/^(linear|radial)-gradient\((.*)\)$/);
  if (!m) return null;
  const parts = splitTop(m[2]);
  let head = "";
  if (parts.length && !/^(rgb|#|hsl|transparent)/.test(parts[0])) head = parts.shift()!;
  if (parts.length !== 2) return null;
  const stop = (p: string) => {
    const mm = p.match(/^(rgba?\([^)]*\)|#[0-9a-f]+|transparent)\s*(-?[\d.]+%)?/i);
    return mm ? { c: color(mm[1]), pos: mm[2] ? num(mm[2]) : null } : null;
  };
  const a = stop(parts[0]);
  const b = stop(parts[1]);
  if (!a || !b) return null;
  const g: any = { type: m[1], a: a.c, b: b.c, aPos: a.pos ?? 0, bPos: b.pos ?? 100 };
  if (m[1] === "linear") {
    const dirs: Record<string, number> = { "to top": 0, "to right": 90, "to bottom": 180, "to left": 270, "to top right": 45, "to bottom right": 135, "to bottom left": 225, "to top left": 315 };
    if (!head) g.angle = 180;
    else if (/deg$/.test(head)) g.angle = num(head);
    else if (head in dirs) g.angle = dirs[head];
    else return null;
  } else {
    const pos = head.replace(/^(circle|ellipse)\s*/, "").replace(/^at\s+/, "").trim();
    const allowed = ["center center", "center left", "center right", "top center", "top left", "top right", "bottom center", "bottom left", "bottom right"];
    const norm = (pos || "center center")
      .replace(/^center$/, "center center")
      .replace(/^(left|right)$/, "center $1")
      .replace(/^(top|bottom)$/, "$1 center")
      .replace(/^(left|right) (top|bottom)$/, "$2 $1")
      .replace(/^(left|right) center$/, "center $1");
    if (!allowed.includes(norm)) return null;
    g.position = norm;
  }
  return g;
}

function parseShadow(s: string): any | null {
  if (!s || s === "none") return null;
  if (splitTop(s).length > 1) return null;
  const inset = /\binset\b/.test(s);
  const colorM = s.match(/rgba?\([^)]*\)|#[0-9a-f]{3,8}/i);
  const nums = s.replace(/rgba?\([^)]*\)|#[0-9a-f]{3,8}|inset/gi, "").trim().split(/\s+/).map(num);
  if (nums.length < 2) return null;
  return {
    horizontal: nums[0],
    vertical: nums[1],
    blur: nums[2] ?? 0,
    spread: nums[3] ?? 0,
    color: colorM ? colorM[0] : "rgba(0,0,0,0.5)",
    ...(inset ? { position: "inset" } : {})
  };
}

const logicalAlign = (ta: string, dir: string) => {
  if (ta === "center") return "center";
  if (ta === "justify") return "justify";
  if (ta === "start") return "start";
  if (ta === "end") return "end";
  if (ta === "left") return dir === "rtl" ? "end" : "start";
  if (ta === "right") return dir === "rtl" ? "start" : "end";
  return "start";
};

function lineHeight(s: any) {
  if (s.lineHeight === "normal") return undefined;
  const lh = num(s.lineHeight);
  const fs = num(s.fontSize) || 16;
  return sz(round(lh / fs, 3), "em");
}

function typography(s: any, prefix = "typography") {
  const o: Record<string, any> = {
    [`${prefix}_typography`]: "custom",
    [`${prefix}_font_family`]: (s.fontFamily || "").split(",")[0].replace(/["']/g, "").trim(),
    [`${prefix}_font_size`]: sz(num(s.fontSize)),
    [`${prefix}_font_weight`]: String(s.fontWeight)
  };
  const lh = lineHeight(s);
  if (lh) o[`${prefix}_line_height`] = lh;
  if (s.letterSpacing && s.letterSpacing !== "normal") o[`${prefix}_letter_spacing`] = sz(num(s.letterSpacing));
  if (s.wordSpacing && s.wordSpacing !== "0px" && s.wordSpacing !== "normal") o[`${prefix}_word_spacing`] = sz(num(s.wordSpacing));
  if (s.textTransform && s.textTransform !== "none") o[`${prefix}_text_transform`] = s.textTransform;
  if (s.fontStyle && s.fontStyle !== "normal") o[`${prefix}_font_style`] = s.fontStyle;
  if (s.textDecorationLine && s.textDecorationLine !== "none") o[`${prefix}_text_decoration`] = s.textDecorationLine;
  return o;
}

/** Background → Elementor background group (prefix "" | "_" | "button_" ...). Returns leftover CSS. */
function background(s: any, prefix: string, out: Record<string, any>, extras: string[]) {
  const img = s.backgroundImage;
  const layers = img && img !== "none" ? splitTop(img) : [];
  const special = (s.backgroundClip && s.backgroundClip !== "border-box") || (s.backgroundOrigin && s.backgroundOrigin !== "padding-box");
  if (layers.length === 1 && !special && /gradient/.test(layers[0])) {
    const g = parseGradient(layers[0]);
    if (g) {
      out[`${prefix}background_background`] = "gradient";
      out[`${prefix}background_color`] = g.a;
      out[`${prefix}background_color_stop`] = sz(g.aPos, "%");
      out[`${prefix}background_color_b`] = g.b;
      out[`${prefix}background_color_b_stop`] = sz(g.bPos, "%");
      out[`${prefix}background_gradient_type`] = g.type;
      if (g.type === "linear") out[`${prefix}background_gradient_angle`] = sz(g.angle, "deg");
      else out[`${prefix}background_gradient_position`] = g.position;
      return;
    }
  }
  if (layers.length === 1 && !special && /^url\(/.test(layers[0])) {
    const url = layers[0].replace(/^url\(["']?/, "").replace(/["']?\)$/, "");
    if (!/^data:/.test(url)) {
      out[`${prefix}background_background`] = "classic";
      out[`${prefix}background_image`] = { url, id: "", size: "" };
      if (!isTransparent(s.backgroundColor)) out[`${prefix}background_color`] = color(s.backgroundColor);
      const sizeMap: Record<string, string> = { cover: "cover", contain: "contain", auto: "auto" };
      if (sizeMap[s.backgroundSize]) out[`${prefix}background_size`] = sizeMap[s.backgroundSize];
      else extras.push(`background-size:${s.backgroundSize}`);
      const posMap: Record<string, string> = { "50% 50%": "center center", "0% 0%": "top left", "100% 0%": "top right", "50% 0%": "top center", "0% 100%": "bottom left", "100% 100%": "bottom right", "50% 100%": "bottom center", "0% 50%": "center left", "100% 50%": "center right" };
      if (posMap[s.backgroundPosition]) out[`${prefix}background_position`] = posMap[s.backgroundPosition];
      else extras.push(`background-position:${s.backgroundPosition}`);
      out[`${prefix}background_repeat`] = s.backgroundRepeat === "repeat" ? "repeat" : s.backgroundRepeat;
      return;
    }
  }
  if (!isTransparent(s.backgroundColor)) {
    out[`${prefix}background_background`] = "classic";
    out[`${prefix}background_color`] = color(s.backgroundColor);
  }
  if (layers.length) {
    extras.push(`background-image:${img}`);
    if (s.backgroundSize !== "auto") extras.push(`background-size:${s.backgroundSize}`);
    if (s.backgroundPosition !== "0% 0%") extras.push(`background-position:${s.backgroundPosition}`);
    if (s.backgroundRepeat !== "repeat") extras.push(`background-repeat:${s.backgroundRepeat}`);
  }
  if (special) {
    extras.push(`background-origin:${s.backgroundOrigin}`);
    extras.push(`background-clip:${s.backgroundClip}`);
  }
}

/** Borders. `logical` swaps left/right in RTL (containers use logical properties). */
function borders(s: any, prefix: string, out: Record<string, any>, extras: string[], logical: boolean, dir: string, radiusKey: string) {
  const bt = num(s.borderTopWidth), br = num(s.borderRightWidth), bb = num(s.borderBottomWidth), bl = num(s.borderLeftWidth);
  if ((bt || br || bb || bl) && s.borderTopStyle !== "none") {
    const swap = logical && dir === "rtl";
    out[`${prefix}border_border`] = s.borderTopStyle;
    out[`${prefix}border_width`] = box(bt, swap ? bl : br, bb, swap ? br : bl);
    const colors = new Set([s.borderTopColor, s.borderRightColor, s.borderBottomColor, s.borderLeftColor]);
    out[`${prefix}border_color`] = color(s.borderTopColor);
    if (colors.size > 1) extras.push(`border-color:${s.borderTopColor} ${s.borderRightColor} ${s.borderBottomColor} ${s.borderLeftColor}`);
  }
  const r = [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomRightRadius, s.borderBottomLeftRadius];
  if (r.some((x) => / /.test(x))) {
    extras.push(`border-radius:${r.join(" ")}`);
  } else if (r.some((x) => num(x) > 0)) {
    const pct = r.every((x) => /%$/.test(x));
    out[radiusKey] = box(num(r[0]), num(r[1]), num(r[2]), num(r[3]), pct ? "%" : "px");
  }
}

/** Static computed properties Elementor has no control for → CSS declarations. */
function unsupportedProps(s: any, kind: string): string[] {
  const out: string[] = [];
  const clipText = s.webkitBackgroundClip === "text" || s.backgroundClip === "text";
  if (clipText) {
    out.push(`background-image:${s.backgroundImage}`, "-webkit-background-clip:text", "background-clip:text");
    if (s.webkitTextFillColor) out.push(`-webkit-text-fill-color:${s.webkitTextFillColor}`);
    out.push(`color:${s.color}`);
  }
  if (num(s.opacity) < 1) out.push(`opacity:${s.opacity}`);
  if (s.filter && s.filter !== "none") out.push(`filter:${s.filter}`);
  if (s.backdropFilter && s.backdropFilter !== "none") out.push(`backdrop-filter:${s.backdropFilter}`, `-webkit-backdrop-filter:${s.backdropFilter}`);
  if (s.mixBlendMode && s.mixBlendMode !== "normal") out.push(`mix-blend-mode:${s.mixBlendMode}`);
  if (s.clipPath && s.clipPath !== "none") out.push(`clip-path:${s.clipPath}`);
  const tf = s.authored?.transform || (s.transform !== "none" ? s.transform : "");
  if (tf && tf !== "none") out.push(`transform:${tf}`);
  if (s.transition && (s.transitionDuration || "0s").split(",").some((d: string) => num(d) > 0)) out.push(`transition:${s.transition}`);
  if (s.animationName && s.animationName !== "none") out.push(`animation:${s.animation}`);
  if (s.whiteSpace === "nowrap") out.push("white-space:nowrap");
  if (s.aspectRatio && s.aspectRatio !== "auto" && kind !== "image") out.push(`aspect-ratio:${s.aspectRatio}`);
  if (s.fontFeatureSettings && s.fontFeatureSettings !== "normal") out.push(`font-feature-settings:${s.fontFeatureSettings}`);
  if (s.cursor === "pointer" && kind === "container") out.push("cursor:pointer");
  const mh = s.authored?.["min-height"];
  if (mh && kind !== "container" && kind !== "button") out.push(`min-height:${mh}`);
  return out;
}

const KIND_INNER: Record<string, string> = {
  heading: " .elementor-heading-title",
  button: " .elementor-button",
  image: " img",
  icon: " .elementor-icon",
  "icon-list": " .elementor-icon-list-items",
  text: "",
  container: "",
  divider: " .elementor-divider-separator",
  shortcode: ""
};
const elSel = (id: string) => `.elementor-element.elementor-element-${id}`;
const target = (id: string, kind: string) => `body .elementor ${elSel(id)}${KIND_INNER[kind] ?? ""}`;

/* ======================================================================= */

export function mapToElementor(
  views: Record<Viewport, ExtractResult>,
  decisions: Record<string, Decision>,
  fallbackDefault: "ask" | "shortcode" | "skip"
): MapResult {
  const D = views.desktop;
  const dir = D.dir || "ltr";
  const byPid: Record<Viewport, Map<number, any>> = { desktop: new Map(), tablet: new Map(), mobile: new Map() };
  for (const vp of ["desktop", "tablet", "mobile"] as Viewport[]) {
    const walk = (n: any) => {
      byPid[vp].set(n.pid, n);
      (n.children || []).forEach(walk);
    };
    views[vp].roots.forEach(walk);
  }

  const res: MapResult = {
    elements: [],
    css: new Map(),
    globalCss: [...D.globalCss],
    pending: [],
    blocks: [],
    notes: [],
    stats: {},
    cssLayer: []
  };
  const pidToId = new Map<number, string>();
  const pidKind = new Map<number, string>();
  const addCss = (id: string, rule: string) => {
    if (!res.css.has(id)) res.css.set(id, []);
    res.css.get(id)!.push(rule);
  };
  const count = (k: string) => (res.stats[k] = (res.stats[k] || 0) + 1);

  /* -------- per-viewport settings for a node -------- */
  const settingsFor = (n: any, s: any, kind: string, isRoot: boolean, extras: string[]): Record<string, any> => {
    const o: Record<string, any> = {};
    const isContainer = kind === "container";
    const P = isContainer ? "" : "_";

    if (s.display === "none") {
      o.hide = true;
      return o;
    }
    o.hide = false;

    /* size inside parent */
    const parentRow = /flex/.test(s.parentDisplay || "") && /^row/.test(s.parentDir || "");
    const parentGrid = /grid/.test(s.parentDisplay || "");
    const pw = s.parentContentW || 0;
    const w = s.rect.w;
    const aw = s.authored?.width || "";
    const amax = s.authored?.["max-width"] || "";
    const absolute = s.position === "absolute" || s.position === "fixed";
    let widthVal: any = null;
    let flexSize = "none";
    let elementWidth = "";
    let alignSelf = s.alignSelf && s.alignSelf !== "auto" && s.alignSelf !== "normal" ? s.alignSelf : "";

    if (!isRoot && !parentGrid && !absolute) {
      if (parentRow) {
        if (num(s.flexGrow) > 0 && !isContainer) flexSize = "grow";
        else if (/%$/.test(aw)) widthVal = sz(num(aw), "%");
        else if (/px$/.test(aw)) widthVal = sz(num(aw));
        else if (pw && isContainer) widthVal = sz(round((w / pw) * 100, 2), "%");
        if (!isContainer && !widthVal && flexSize === "none") elementWidth = "auto";
      } else {
        const narrower = pw && w < pw - 1.5;
        const centered = num(s.marginLeft) > 0 && Math.abs(num(s.marginLeft) - num(s.marginRight)) < 1;
        if (narrower) {
          if (/px$/.test(amax) || /px$/.test(aw)) widthVal = sz(num(/px$/.test(amax) ? amax : aw));
          else if (/%$/.test(aw)) widthVal = sz(num(aw), "%");
          else if (isContainer) widthVal = sz(round((w / pw) * 100, 2), "%");
          else elementWidth = "auto";
          if (centered && !alignSelf) alignSelf = "center";
          // Inline-level boxes in a block parent are placed by the parent's text-align.
          if (!alignSelf && /^inline/.test(s.display) && !/flex|grid/.test(s.parentDisplay || "")) {
            const ta = logicalAlign(s.parentTextAlign || "start", dir);
            alignSelf = ta === "center" ? "center" : ta === "end" ? "flex-end" : "flex-start";
          }
        }
      }
    }
    // A px width (usually from max-width) that does not fit the parent just means "full width".
    if (widthVal && widthVal.unit === "px" && pw && widthVal.size >= pw - 1.5) widthVal = null;
    if (isContainer) {
      o.width = widthVal || sz(100, "%");
    } else {
      if (widthVal) {
        o._element_width = "initial";
        o._element_custom_width = widthVal;
      } else o._element_width = elementWidth;
    }
    o._flex_size = flexSize;
    o._flex_align_self = alignSelf === "flex-start" ? "flex-start" : alignSelf === "flex-end" ? "flex-end" : alignSelf === "center" ? "center" : alignSelf === "stretch" ? "stretch" : "";

    /* spacing */
    const swap = isContainer && dir === "rtl";
    const padL = swap ? num(s.paddingRight) : num(s.paddingLeft);
    const padR = swap ? num(s.paddingLeft) : num(s.paddingRight);
    const centeredMargins = num(s.marginLeft) > 0 && Math.abs(num(s.marginLeft) - num(s.marginRight)) < 1 && !parentRow;
    const mL = centeredMargins ? 0 : swap ? num(s.marginRight) : num(s.marginLeft);
    const mR = centeredMargins ? 0 : swap ? num(s.marginLeft) : num(s.marginRight);
    if (isContainer) o.padding = box(num(s.paddingTop), padR, num(s.paddingBottom), padL);
    else if (kind !== "button") o._padding = box(num(s.paddingTop), padR, num(s.paddingBottom), padL);
    const marginBox = box(num(s.marginTop), mR, num(s.marginBottom), mL);
    o[isContainer ? "margin" : "_margin"] = marginBox;

    /* positioning */
    if (absolute) {
      o[isContainer ? "position" : "_position"] = s.position;
      const hProp = s.authored?.left ? "left" : s.authored?.right ? "right" : s.left !== "auto" ? "left" : "right";
      const vProp = s.authored?.top ? "top" : s.authored?.bottom ? "bottom" : s.top !== "auto" ? "top" : "bottom";
      const hVal = s.authored?.[hProp] || s[hProp];
      const vVal = s.authored?.[vProp] || s[vProp];
      const physStart = dir === "rtl" ? "right" : "left";
      // Elementor reads "end" offsets from separate *_end keys.
      o._offset_orientation_h = hProp === physStart ? "start" : "end";
      o[o._offset_orientation_h === "end" ? "_offset_x_end" : "_offset_x"] = /%$/.test(hVal) ? sz(num(hVal), "%") : sz(num(hVal));
      o._offset_orientation_v = vProp === "top" ? "start" : "end";
      o[o._offset_orientation_v === "end" ? "_offset_y_end" : "_offset_y"] = /%$/.test(vVal) ? sz(num(vVal), "%") : sz(num(vVal));
    }
    if (s.zIndex && s.zIndex !== "auto") o[isContainer ? "z_index" : "_z_index"] = num(s.zIndex);

    /* box decoration (widget box = Advanced tab; container = Style tab) */
    if (kind !== "button" && kind !== "image") {
      background(s, P, o, extras);
      borders(s, P, o, extras, isContainer, dir, isContainer ? "border_radius" : "_border_radius");
      const sh = parseShadow(s.boxShadow);
      if (sh) {
        o[`${P}box_shadow_box_shadow_type`] = "yes";
        o[`${P}box_shadow_box_shadow`] = sh;
      } else if (s.boxShadow && s.boxShadow !== "none") extras.push(`box-shadow:${s.boxShadow}`);
    }

    /* container layout */
    if (isContainer) {
      o.content_width = "full";
      if (/grid/.test(s.display)) {
        const cols = splitTop(s.gridTemplateColumns || "", " ").filter(Boolean);
        const colCount = Math.max(1, cols.length);
        o.container_type = "grid";
        o.grid_columns_grid = sz(colCount, "fr");
        const childCount = (n.children || []).length || 1;
        o.grid_rows_grid = sz(Math.max(1, Math.ceil(childCount / colCount)), "fr");
        const rg = num(s.rowGap), cg = num(s.columnGap);
        o.grid_gaps = { unit: "px", row: String(rg), column: String(cg), isLinked: rg === cg };
        const widths = new Set(cols.map((c: string) => Math.round(num(c))));
        if (widths.size > 1) extras.push(`grid-template-columns:${s.gridTemplateColumns}`);
        extras.push("grid-template-rows:none", "grid-auto-rows:auto");
        const gi = (v: string) => (v === "normal" || v === "stretch" || v === "legacy" ? "" : v === "flex-start" ? "start" : v === "flex-end" ? "end" : v);
        if (gi(s.justifyItems || "")) o.grid_justify_items = gi(s.justifyItems);
        if (gi(s.alignItems || "")) o.grid_align_items = gi(s.alignItems);
      } else {
        const flex = /flex/.test(s.display);
        o.container_type = "flex";
        o.flex_direction = flex ? s.flexDirection : "column";
        o.flex_wrap = flex ? s.flexWrap : "nowrap";
        const jc = flex ? s.justifyContent : "flex-start";
        o.flex_justify_content = jc === "normal" || jc === "start" ? "flex-start" : jc === "end" ? "flex-end" : jc;
        const ai = flex ? s.alignItems : "stretch";
        if (ai === "baseline") extras.push("align-items:baseline");
        o.flex_align_items = ai === "normal" ? "stretch" : ai === "start" ? "flex-start" : ai === "end" ? "flex-end" : ai === "baseline" ? "flex-start" : ai;
        const rg = flex ? num(s.rowGap) : 0, cg = flex ? num(s.columnGap) : 0;
        o.flex_gap = { unit: "px", size: cg, column: String(cg), row: String(rg), isLinked: rg === cg };
      }
      const mh = s.authored?.["min-height"];
      const ah = s.authored?.height;
      if (mh && /(px|vh)$/.test(mh)) o.min_height = sz(num(mh), mh.endsWith("vh") ? "vh" : "px");
      else if (ah && /(px|vh)$/.test(ah)) o.min_height = sz(num(ah), ah.endsWith("vh") ? "vh" : "px");
      else if (!(n.children || []).length && s.rect.h > 0) o.min_height = sz(round(s.rect.h));
      if (s.overflow === "hidden" || s.overflowX === "hidden") o.overflow = "hidden";
      if (n.htmlTag && n.htmlTag !== "div") o.html_tag = n.htmlTag;
      if (n.htmlTag === "a" && n.href) o.link = { url: n.href, is_external: "", nofollow: "" };
    }
    return o;
  };

  /* -------- widget-specific settings (content + style) -------- */
  const widgetSettings = (n: any, s: any, kind: string, extras: string[], innerExtras: string[]): Record<string, any> => {
    const o: Record<string, any> = {};
    if (s.display === "none") return o;
    if (kind === "heading") {
      o.header_size = /^h[1-6]$/.test(n.tag) ? n.tag : n.inlineTag || "div";
      o.align = logicalAlign(s.textAlign, dir);
      o.title_color = color(s.color);
      Object.assign(o, typography(s));
      if (n.href) o.link = { url: n.href, is_external: "", nofollow: "" };
      const ts = parseShadow(s.textShadow);
      if (ts) {
        o.text_shadow_text_shadow_type = "yes";
        o.text_shadow_text_shadow = { horizontal: ts.horizontal, vertical: ts.vertical, blur: ts.blur, color: ts.color };
      }
    } else if (kind === "text") {
      o.align = logicalAlign(s.textAlign, dir);
      o.text_color = color(s.color);
      Object.assign(o, typography(s));
    } else if (kind === "button") {
      const pw = s.parentContentW || 0;
      const parentRow = /flex/.test(s.parentDisplay || "") && /^row/.test(s.parentDir || "");
      if (!parentRow && pw && s.rect.w >= pw - 1.5) o.align = "justify";
      else if (!parentRow) {
        const ai = s.parentAlign;
        o.align = ai === "center" ? "center" : (ai === "flex-end" || ai === "end") === (dir === "rtl") ? "left" : "right";
      }
      Object.assign(o, typography(s));
      o.button_text_color = color(s.color);
      background(s, "", o, innerExtras);
      borders(s, "", o, innerExtras, false, dir, "border_radius");
      // Fixed-height buttons: fold the extra height into vertical padding.
      const lh = s.lineHeight === "normal" ? num(s.fontSize) * 1.2 : num(s.lineHeight);
      const inner = s.rect.h - num(s.borderTopWidth) - num(s.borderBottomWidth);
      const vPad = Math.max(num(s.paddingTop), (inner - lh) / 2);
      o.text_padding = box(vPad, num(s.paddingRight), vPad, num(s.paddingLeft));
      const sh = parseShadow(s.boxShadow);
      if (sh) {
        o.button_box_shadow_box_shadow_type = "yes";
        o.button_box_shadow_box_shadow = sh;
      } else if (s.boxShadow && s.boxShadow !== "none") innerExtras.push(`box-shadow:${s.boxShadow}`);
    } else if (kind === "image") {
      o.align = "start";
      o.width = sz(s.rect.w);
      if (s.authored?.height || s.objectFit !== "fill") {
        o.height = sz(s.rect.h);
        if (s.objectFit && s.objectFit !== "fill") o.object_fit = s.objectFit;
      }
      const r = [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomRightRadius, s.borderBottomLeftRadius];
      if (r.some((x: string) => num(x) > 0)) o.image_border_radius = box(num(r[0]), num(r[1]), num(r[2]), num(r[3]));
      const sh = parseShadow(s.boxShadow);
      if (sh) {
        o.image_box_shadow_box_shadow_type = "yes";
        o.image_box_shadow_box_shadow = sh;
      }
    } else if (kind === "icon") {
      o.primary_color = color(s.color);
      o.size = sz(n.tag === "svg" ? s.rect.w : num(s.fontSize) || s.rect.w);
      o.align = logicalAlign(s.textAlign, dir) === "justify" ? "start" : logicalAlign(s.textAlign, dir);
    } else if (kind === "divider") {
      o.style = s.borderTopStyle !== "none" ? s.borderTopStyle : "solid";
      o.weight = sz(Math.max(1, num(s.borderTopWidth) || s.rect.h));
      o.color = color(isTransparent(s.borderTopColor) ? s.backgroundColor : s.borderTopColor);
      o.gap = sz(0);
    }
    return o;
  };

  /* -------- merge viewports into responsive settings -------- */
  const merge = (per: Record<Viewport, Record<string, any> | null>): Record<string, any> => {
    const out: Record<string, any> = {};
    const d = per.desktop || {};
    const eq = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);
    for (const [k, v] of Object.entries(d)) {
      if (k === "hide") continue;
      if (v === "" || v === undefined || v === null) continue;
      if (k === "_flex_size" && v === "none") continue;
      if (k === "width" && v?.unit === "%" && v?.size === 100) continue;
      out[k] = v;
    }
    let prev = d;
    for (const vp of ["tablet", "mobile"] as const) {
      const cur = per[vp];
      if (!cur) continue;
      if (cur.hide !== prev.hide && cur.hide) out[`hide_${vp}`] = `hidden-${vp}`;
      for (const k of new Set([...Object.keys(prev), ...Object.keys(cur)])) {
        if (!RESPONSIVE.has(k) || k === "hide") continue;
        if (cur.hide) continue;
        const a = prev[k];
        const b = cur[k];
        if (eq(a, b)) continue;
        if (b === undefined) continue;
        out[`${k}_${vp}`] = b === "" && k === "_element_width" ? "inherit" : b;
      }
      if (!cur.hide) prev = cur;
    }
    if (d.hide) out.hide_desktop = "hidden-desktop";
    // Elementor forces child containers to width:100% and flex-wrap:wrap on mobile
    // unless mobile values are set explicitly.
    const m = per.mobile;
    if (m && !m.hide) {
      if (m.width && !(m.width.unit === "%" && m.width.size === 100) && out.width_mobile === undefined) out.width_mobile = m.width;
      if (m.flex_wrap && m.flex_wrap !== "wrap" && out.flex_wrap_mobile === undefined) out.flex_wrap_mobile = m.flex_wrap;
    }
    return out;
  };

  /* -------- node conversion -------- */
  const convert = (n: any, isRoot: boolean): any | null => {
    const ref = String(n.pid);
    let kind: string = n.kind;

    if (kind === "unsupported") {
      const decision = decisions[ref] ?? (fallbackDefault === "ask" ? undefined : fallbackDefault);
      if (decision === undefined) {
        res.pending.push({
          ref,
          tag: n.tag,
          reason: n.reason,
          preview: (n.html || "").replace(/\s+/g, " ").slice(0, 200),
          options: n.reason === "inline-svg" ? ["skip", "shortcode", "icon:<fontawesome class>"] : ["skip", "shortcode"]
        });
        return null;
      }
      if (decision === "skip") {
        res.notes.push(`Skipped <${n.tag}> (ref ${ref}) by decision.`);
        return null;
      }
      if (typeof decision === "object" && decision.icon) {
        kind = "icon";
        n = { ...n, kind: "icon", icon: decision.icon };
      } else {
        const id = newId();
        count("shortcode");
        res.blocks.push({ ref, elementId: id, html: `<div class="pa-block-${n.pid}">${n.html}</div>`, css: (D.blockCss[ref] || []).join("\n") });
        pidToId.set(n.pid, id);
        pidKind.set(n.pid, "shortcode");
        return { id, elType: "widget", widgetType: "shortcode", isInner: !isRoot, settings: { shortcode: `__PA_BLOCK_${ref}__` }, elements: [] };
      }
    }

    const id = newId();
    pidToId.set(n.pid, id);
    pidKind.set(n.pid, kind === "text-list" ? "text" : kind);
    count(kind);

    const per: Record<Viewport, Record<string, any> | null> = { desktop: null, tablet: null, mobile: null };
    const extrasPer: Record<Viewport, string[]> = { desktop: [], tablet: [], mobile: [] };
    const innerExtrasPer: Record<Viewport, string[]> = { desktop: [], tablet: [], mobile: [] };
    for (const vp of ["desktop", "tablet", "mobile"] as Viewport[]) {
      const vn = byPid[vp].get(n.pid);
      if (!vn) continue;
      const s = vn.style;
      const extras = extrasPer[vp];
      const innerExtras = innerExtrasPer[vp];
      const st = settingsFor(n, s, kind === "text-list" ? "text" : kind, isRoot, extras);
      if (kind === "icon-list") {
        Object.assign(st, iconListSettings(vn, vp));
      } else if (kind !== "container") {
        Object.assign(st, widgetSettings(n, s, kind === "text-list" ? "text" : kind, extras, innerExtras));
      }
      if (st.hide === false) {
        const un = unsupportedProps(s, kind);
        const textLevel = (d: string) => /^(-webkit-background-clip|background-clip:text|background-image|-webkit-text-fill-color|color|font-feature-settings|white-space)/.test(d);
        const clipText = un.some((d) => /background-clip:text/.test(d));
        if (kind === "container" || kind === "text" || kind === "text-list") extras.push(...un);
        else if (kind === "button" || kind === "image") innerExtras.push(...un);
        else {
          for (const d of un) (clipText && textLevel(d) ? innerExtras : d.startsWith("white-space") || d.startsWith("font-feature") ? innerExtras : extras).push(d);
        }
        // Theme guard: many themes force h1–h6 / text colours and fonts with !important,
        // which silently beats Elementor's own settings. Pin the design's values.
        if (kind === "heading") {
          if (!clipText) innerExtras.push(`color:${s.color}`);
          innerExtras.push(`font-family:${s.fontFamily}`, `font-weight:${s.fontWeight}`);
        } else if (kind === "text" || kind === "text-list") {
          extras.push(`color:${s.color}`);
        }
        // c) text widgets that were flex boxes in the source (pills with a ::before dot, etc.)
        if ((kind === "heading" || kind === "text") && /flex/.test(s.display)) {
          innerExtras.push("display:flex", `align-items:${s.alignItems === "normal" ? "center" : s.alignItems}`, `justify-content:${s.justifyContent === "normal" ? "flex-start" : s.justifyContent}`, `gap:${s.columnGap === "normal" ? "0px" : s.columnGap}`);
        }
      }
      per[vp] = st;
    }
    const settings = merge(per);

    /* content */
    if (kind === "heading") settings.title = n.html;
    if (kind === "text") settings.editor = /^p$|^blockquote$/.test(n.tag) ? `<${n.tag}>${n.html}</${n.tag}>` : `<p>${n.html}</p>`;
    if (kind === "text-list") settings.editor = n.html;
    if (kind === "button") {
      settings.text = n.text;
      settings.link = { url: n.href || "#", is_external: "", nofollow: "" };
      if (n.droppedIcons) res.notes.push(`Button "${n.text}" (ref ${ref}): ${n.droppedIcons} inline icon(s) not carried over; add one in Elementor if needed.`);
    }
    if (kind === "image") settings.image = { url: n.src, id: "", alt: n.alt, source: "url" };
    if (kind === "icon") {
      const lib = /\bfab\b|fa-brands/.test(n.icon) ? "fa-brands" : /\bfar\b|fa-regular/.test(n.icon) ? "fa-regular" : "fa-solid";
      settings.selected_icon = { value: n.icon, library: lib };
    }
    if (kind === "icon-list") {
      settings.view = "traditional";
      settings.icon_list = n.items.map((it: any) => ({
        _id: newId().slice(0, 7),
        text: it.text,
        selected_icon: it.icon ? { value: it.icon, library: /\bfar\b/.test(it.icon) ? "fa-regular" : "fa-solid" } : { value: "", library: "" }
      }));
    }

    /* CSS layer for this node */
    const sel = target(id, kind === "text-list" ? "text" : kind);
    const wrap = `body .elementor ${elSel(id)}`;
    const layerProps: string[] = [];
    const emit = (vp: Viewport, selector: string, decls: string[]) => {
      if (!decls.length) return;
      const rule = `${selector}{${decls.map((d) => d + " !important").join(";")}}`;
      addCss(id, vp === "desktop" ? rule : `@media ${MEDIA[vp]}{${rule}}`);
      layerProps.push(...decls.map((d) => d.split(":")[0]));
    };
    const diff = (vp: Viewport, list: Record<Viewport, string[]>) => {
      if (vp === "desktop") return list.desktop;
      const base = vp === "tablet" ? list.desktop : per.tablet && !per.tablet.hide ? list.tablet : list.desktop;
      const prop = (d: string) => d.slice(0, d.indexOf(":"));
      const changed = list[vp].filter((d) => !base.includes(d));
      const curProps = new Set(list[vp].map(prop));
      // Properties set at a wider breakpoint but not here must be reset explicitly.
      const resets = [...new Set(base.map(prop))].filter((p) => !curProps.has(p)).map((p) => `${p}:unset`);
      return [...changed, ...resets];
    };
    for (const vp of ["desktop", "tablet", "mobile"] as Viewport[]) {
      if (!per[vp] || per[vp]!.hide) continue;
      emit(vp, wrap, diff(vp, extrasPer));
      emit(vp, sel, diff(vp, innerExtrasPer));
    }
    if (kind === "text" || kind === "text-list") addCss(id, `${wrap} p{margin:0}${wrap} p+p{margin-top:${Math.round(num(n.style.fontSize) * 0.9)}px}`);
    if (kind === "icon-list") {
      n.items.forEach((it: any, i: number) => {
        const base = n.items[0];
        const decl: string[] = [];
        if (it.textStyle.color !== base.textStyle.color) decl.push(`color:${it.textStyle.color}`);
        if (it.textStyle.textDecorationLine !== base.textStyle.textDecorationLine) decl.push(`text-decoration:${it.textStyle.textDecorationLine}`);
        if (it.textStyle.fontWeight !== base.textStyle.fontWeight) decl.push(`font-weight:${it.textStyle.fontWeight}`);
        if (it.style.opacity !== base.style.opacity) decl.push(`opacity:${it.style.opacity}`);
        if (decl.length) emit("desktop", `${wrap} .elementor-icon-list-item:nth-child(${i + 1}) .elementor-icon-list-text`, decl);
      });
      // Match the source list's item layout (Elementor centres items vertically by default).
      const li = n.items[0]?.style;
      if (li) addCss(id, `${wrap} .elementor-icon-list-item{align-items:${li.alignItems === "normal" ? "flex-start" : li.alignItems};gap:${li.columnGap === "normal" ? "0px" : li.columnGap}}`);
    }
    if (layerProps.length) res.cssLayer.push({ element_id: id, kind, ref, properties: [...new Set(layerProps)] });
    if (n.strayText) res.notes.push(`Container ref ${ref}: loose text next to block elements was dropped; wrap it in a <p> or <span>.`);

    const el: any = {
      id,
      elType: kind === "container" ? "container" : "widget",
      isInner: !isRoot,
      settings,
      elements: []
    };
    if (kind !== "container") el.widgetType = kind === "text" || kind === "text-list" ? "text-editor" : kind;
    if (kind === "container") {
      el.elements = (n.children || []).map((c: any) => convert(c, false)).filter(Boolean);
    }
    return el;
  };

  const iconListSettings = (vn: any, vp: Viewport) => {
    const items = vn.items || [];
    const first = items[0];
    if (!first) return {};
    const o: Record<string, any> = {};
    const gap = items.length > 1 ? items[1].style.rect.y - (items[0].style.rect.y + items[0].style.rect.h) : 0;
    o.space_between = sz(Math.max(0, round(gap)));
    o.text_color = color(first.textStyle.color);
    Object.assign(o, typography(first.textStyle, "icon_typography"));
    o.icon_color = color(first.style.color);
    o.icon_size = sz(num(first.style.fontSize));
    o.text_indent = sz(0); // spacing between icon and text comes from the CSS gap rule
    return o;
  };

  for (const r of D.roots) {
    const el = convert(r, true);
    if (!el) continue;
    res.elements.push(el);
    if (el.elType !== "container") continue;
    // The site may use the other text direction; keep the design's own.
    addCss(el.id, `body .elementor ${elSel(el.id)}{direction:${dir}}`);
    // A transparent section showed the HTML page background; carry it over.
    const bg = D.bodyBg;
    if (bg && !el.settings.background_background && !isTransparent(bg.color)) {
      el.settings.background_background = "classic";
      el.settings.background_color = color(bg.color);
    }
  }

  /* -------- copied rules (pseudo-elements, hover, inline spans) -------- */
  const groups = new Map<string, { copy: any; items: Set<number> }>();
  for (const c of D.copies) {
    const id = pidToId.get(c.target.pid);
    if (!id) continue;
    const key = JSON.stringify([c.media, c.decl, c.pseudo, c.chain, c.target.pid, c.target.desc, c.target.descSel]);
    if (!groups.has(key)) groups.set(key, { copy: c, items: new Set() });
    if (c.target.item) groups.get(key)!.items.add(c.target.item);
  }
  for (const { copy: c, items } of groups.values()) {
    const id = pidToId.get(c.target.pid)!;
    const kind = pidKind.get(c.target.pid) || "container";
    const chain = (c.chain || [])
      .map((a: any) => (pidToId.get(a.pid) ? `${elSel(pidToId.get(a.pid)!)}${a.pseudo}` : ""))
      .filter(Boolean)
      .join(" ");
    let subject = elSel(id);
    if (c.target.item) {
      const listNode = byPid.desktop.get(c.target.pid);
      const total = listNode?.items?.length || 0;
      if (items.size === total) subject += " .elementor-icon-list-item";
      else {
        for (const i of items) {
          writeCopy(id, chain, `${subject} .elementor-icon-list-item:nth-child(${i})`, c);
        }
        continue;
      }
    } else if (c.target.desc) {
      subject += `${KIND_INNER[kind] || ""} ${c.target.descSel}`;
    } else {
      subject += KIND_INNER[kind] || "";
    }
    writeCopy(id, chain, subject, c);
  }
  function writeCopy(id: string, chain: string, subject: string, c: any) {
    const selector = `body .elementor ${chain ? chain + " " : ""}${subject}${c.pseudo || ""}`;
    const decl = splitDecls(c.decl)
      .map((d: string) => d.trim())
      .filter(Boolean)
      .map((d: string) => (/!important$/.test(d) ? d : d + " !important"))
      .join(";");
    const rule = `${selector}{${decl}}`;
    addCss(id, c.media ? `@media ${c.media}{${rule}}` : rule);
  }

  return res;
}
