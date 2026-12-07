/**
 * pressagent_html_to_elementor
 *
 * Lets an agent design in plain HTML/CSS (where models are strongest) and turns
 * the result into native, editable Elementor widgets. Styling Elementor has no
 * control for becomes a scoped CSS layer (per-element Custom CSS on Elementor Pro,
 * page CSS otherwise). Parts with no native widget stop the conversion and are
 * returned for a user decision (skip / shortcode HTML block / icon) — nothing is
 * written until every such part has a decision.
 */
import { z } from "zod";
import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs";
import os from "os";
import path from "path";
import { WPClient } from "../wp-client.js";
import { paExtract } from "./html-converter/extractor.js";
import { mapToElementor, Decision, ExtractResult, Viewport } from "./html-converter/mapper.js";
import { captureScreenshotInternal } from "./screenshot.js";

const execFileAsync = promisify(execFile);
const OUT_ID = "__pa_extract_out";
const WIDTHS: Record<Viewport, number> = { desktop: 1440, tablet: 1024, mobile: 390 };

function chromiumPath(): string {
  for (const p of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"]) {
    if (fs.existsSync(p)) return p;
  }
  return process.env.PRESSAGENT_CHROMIUM || "chromium";
}

function buildDocument(html: string, direction: "auto" | "rtl" | "ltr", full: boolean): string {
  const dir = direction === "auto" ? (/[֐-ࣿ]/.test(html) ? "rtl" : "ltr") : direction;
  // Run on "load", or 1.5s after DOMContentLoaded if a slow/unreachable resource (image, font) blocks "load".
  const runner = `<script>(function(){var done=false;var run=function(){if(done)return;done=true;(${paExtract.toString()})(${JSON.stringify({ outId: OUT_ID, full })});};` +
    `document.addEventListener("DOMContentLoaded",function(){setTimeout(run,4000);});window.addEventListener("load",run);})();</script>`;
  // Remote stylesheets (e.g. Google Fonts) must not block the extractor when the host is slow or unreachable.
  html = html.replace(/<link\b([^>]*\brel=["']?stylesheet["']?[^>]*\bhref=["']https?:[^>]*)>/gi, (m, attrs) =>
    /\bmedia=/i.test(attrs) ? m : `<link${attrs} media="print" onload="this.media='all'">`
  );
  if (/<html[\s>]/i.test(html)) {
    let doc = html;
    if (!/<html[^>]*\bdir=/i.test(doc)) doc = doc.replace(/<html/i, `<html dir="${dir}"`);
    return /<\/body>/i.test(doc) ? doc.replace(/<\/body>/i, `${runner}</body>`) : doc + runner;
  }
  return `<!doctype html><html dir="${dir}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}</style></head><body>${html}${runner}</body></html>`;
}

async function extractAt(dir: string, html: string, direction: "auto" | "rtl" | "ltr", vp: Viewport): Promise<ExtractResult> {
  const file = path.join(dir, `${vp}.html`);
  fs.writeFileSync(file, buildDocument(html, direction, vp === "desktop"));
  // Headless windows cannot be narrower than ~500px, so each viewport renders in an iframe of the exact width.
  const host = path.join(dir, `${vp}-host.html`);
  fs.writeFileSync(host, `<!doctype html><html><body style="margin:0"><iframe src="${vp}.html" style="width:${WIDTHS[vp]}px;height:1200px;border:0;display:block"></iframe></body></html>`);
  const { stdout } = await execFileAsync(
    chromiumPath(),
    ["--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--allow-file-access-from-files", "--timeout=15000", "--window-size=1500,1200", "--dump-dom", `file://${host}`],
    { timeout: 60000, maxBuffer: 128 * 1024 * 1024 }
  );
  const m = stdout.match(new RegExp(`<pre id="${OUT_ID}">([A-Za-z0-9+/=]+)</pre>`));
  if (!m) throw new Error(`HTML extraction failed at ${vp} (${WIDTHS[vp]}px): the page did not finish rendering. Check the HTML for script errors.`);
  return JSON.parse(Buffer.from(m[1], "base64").toString("utf8"));
}

async function screenshotHtml(dir: string, html: string, direction: "auto" | "rtl" | "ltr", width: number, name: string) {
  const file = path.join(dir, `shot-${name}.html`);
  const doc = buildDocument(html, direction, false).replace(/<script>\(function\(\)\{var done=[\s\S]*?<\/script>/, "");
  fs.writeFileSync(file, doc);
  const out = path.join(os.tmpdir(), `pressagent_html_${name}_${Date.now()}.png`);
  try {
    await execFileAsync(
      chromiumPath(),
      ["--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--timeout=10000", `--window-size=${width},2400`, `--screenshot=${out}`, `file://${file}`],
      { timeout: 60000 }
    );
    return out;
  } catch {
    return null;
  }
}

/** Render the HTML at all three breakpoints (exported for tests). */
export async function extractAllViewports(html: string, direction: "auto" | "rtl" | "ltr" = "auto") {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "pa-h2e-"));
  try {
    const [desktop, tablet, mobile] = await Promise.all((["desktop", "tablet", "mobile"] as Viewport[]).map((vp) => extractAt(work, html, direction, vp)));
    return { desktop, tablet, mobile };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const decisionSchema = z.union([z.enum(["shortcode", "skip"]), z.object({ icon: z.string().min(3) })]);

export function registerHtmlConverterTools(tools: any[], handlers: Map<string, (args: any) => Promise<any>>, client: WPClient) {
  tools.push({
    name: "pressagent_html_to_elementor",
    description: `Design in HTML/CSS, get native editable Elementor widgets. Preferred way to build new sections or pages.

Write one self-contained HTML document or fragment with a <style> block (flex/grid, gradients, shadows, pseudo-elements, :hover, keyframes and Google Fonts are fine). PressAgent renders it in headless Chromium at desktop/tablet/mobile and maps it to containers, heading, text-editor, button, image, icon, icon-list and divider widgets with responsive settings. Styling Elementor has no control for becomes a scoped CSS layer (Elementor Pro: per-element Custom CSS, editable in the editor; otherwise page CSS).

Authoring tips: h1–h6 → heading; <p> → text-editor; <a>/<button> with padding/background → button; <ul> without bullets → icon-list; Font Awesome icons via <i class="fas fa-star"></i> or data-icon="fas fa-star" (inline <svg> has no native widget). Avoid forms, tables, iframes, video and canvas.

Unsupported parts: by default nothing is written and status "needs_decision" lists them (ref, reason, preview, options). ASK THE USER what to do with each, then call again with the same html plus decisions: {"<ref>": "skip" | "shortcode" | {"icon": "fas fa-star"}}. "shortcode" stores that part as an HTML block rendered by [pressagent_block] (not editable visually) — use it only with the user's consent.

mode "preview" converts without writing; "apply" (default when page_id is given) saves, purges cache and returns screenshots of the original HTML and the Elementor result — compare them and fix gaps.`,
    inputSchema: {
      type: "object",
      properties: {
        html: { type: "string", description: "Full HTML document or fragment including its <style> block." },
        page_id: { type: "number", description: "Target page. Required for mode apply." },
        mode: { type: "string", enum: ["preview", "apply"], description: "preview: convert and report only. apply: save to the page (default when page_id is set)." },
        replace_all: { type: "boolean", description: "Replace the page's existing Elementor layout (default false = append)." },
        decisions: {
          type: "object",
          description: 'Per-ref decisions for unsupported parts, from a previous needs_decision response: "skip", "shortcode" or {"icon":"fas fa-..."} (inline SVG only).'
        },
        fallback: {
          type: "string",
          enum: ["ask", "skip", "shortcode"],
          description: 'What to do with unsupported parts that have no decision. Default "ask" (stop and return them). Use "shortcode" only if the user agreed to it for all parts.'
        },
        direction: { type: "string", enum: ["auto", "rtl", "ltr"], description: "Text direction when the HTML does not set one (auto detects Persian/Arabic/Hebrew)." },
        verify: { type: "boolean", description: "After apply, capture screenshots of the original HTML and the Elementor page (default true)." }
      },
      required: ["html"]
    }
  });

  handlers.set("pressagent_html_to_elementor", async (args) => {
    const p = z
      .object({
        html: z.string().min(1),
        page_id: z.number().optional(),
        mode: z.enum(["preview", "apply"]).optional(),
        replace_all: z.boolean().optional().default(false),
        decisions: z.record(decisionSchema).optional().default({}),
        fallback: z.enum(["ask", "skip", "shortcode"]).optional().default("ask"),
        direction: z.enum(["auto", "rtl", "ltr"]).optional().default("auto"),
        verify: z.boolean().optional().default(true)
      })
      .parse(args);
    const mode = p.mode || (p.page_id ? "apply" : "preview");
    if (mode === "apply" && !p.page_id) throw new Error('mode "apply" needs page_id.');

    const work = fs.mkdtempSync(path.join(os.tmpdir(), "pa-h2e-"));
    try {
      const [desktop, tablet, mobile] = await Promise.all(
        (["desktop", "tablet", "mobile"] as Viewport[]).map((vp) => extractAt(work, p.html, p.direction, vp))
      );
      const mapped = mapToElementor({ desktop, tablet, mobile }, p.decisions as Record<string, Decision>, p.fallback);

      const summary = {
        widgets: mapped.stats,
        css_layer: {
          elements: mapped.cssLayer.length,
          rules: [...mapped.css.values()].reduce((n, r) => n + r.length, 0) + mapped.globalCss.length,
          details: mapped.cssLayer.slice(0, 40)
        },
        notes: mapped.notes
      };

      if (mapped.pending.length) {
        return {
          status: "needs_decision",
          message: `${mapped.pending.length} part(s) have no native Elementor widget. Nothing was written. Ask the user how to handle each one, then call again with the same html and "decisions".`,
          pending: mapped.pending,
          option_help: {
            skip: "Leave the part out.",
            shortcode: "Keep it pixel-exact as an HTML block via [pressagent_block] — visible on the page but not editable in Elementor's visual editor.",
            "icon:<class>": 'Inline SVG only: replace with a Font Awesome icon widget, e.g. {"icon":"fas fa-bolt"}.'
          },
          ...summary
        };
      }

      if (mode === "preview") {
        const out = path.join(os.tmpdir(), `pressagent_html2elementor_${Date.now()}.json`);
        fs.writeFileSync(out, JSON.stringify({ elements: mapped.elements, css: Object.fromEntries(mapped.css), global_css: mapped.globalCss }, null, 2));
        return { status: "preview", elementor_json_path: out, ...summary };
      }

      const pageId = p.page_id!;
      const kit: any = await client.getElementorKit().catch(() => ({}));
      const pro = Boolean(kit?.elementor_pro);

      // HTML blocks for user-approved fallbacks.
      let json = JSON.stringify(mapped.elements);
      const blocks: any[] = [];
      for (const b of mapped.blocks) {
        const saved = await client.saveHtmlBlock(b.html, b.css, `PressAgent block (page ${pageId}, ref ${b.ref})`);
        json = json.replace(`__PA_BLOCK_${b.ref}__`, JSON.stringify(saved.shortcode).slice(1, -1));
        blocks.push({ ref: b.ref, element_id: b.elementId, ...saved });
      }
      const elements = JSON.parse(json);

      // CSS layer.
      let cssTarget: string;
      if (pro) {
        const byId = new Map<string, any>();
        const walk = (els: any[]) => els.forEach((e) => { byId.set(e.id, e); walk(e.elements || []); });
        walk(elements);
        for (const [id, rules] of mapped.css) {
          const el = byId.get(id);
          if (el) el.settings.custom_css = rules.join("\n");
        }
        if (mapped.globalCss.length && elements[0]) {
          elements[0].settings.custom_css = [mapped.globalCss.join("\n"), elements[0].settings.custom_css || ""].join("\n").trim();
        }
        cssTarget = "elementor_pro_custom_css";
      } else {
        const css = [...mapped.globalCss, ...[...mapped.css.values()].flat()].join("\n");
        await client.setPageCss(pageId, css, p.replace_all ? "replace" : "append");
        cssTarget = "page_css";
      }

      const saved: any[] = [];
      if (p.replace_all) {
        saved.push(await client.addElementorSection(pageId, { _replace_all: true, elements }));
      } else {
        for (const el of elements) saved.push(await client.addElementorSection(pageId, el));
      }
      await client.purgeCache("all").catch(() => {});

      let verification: any = null;
      if (p.verify) {
        // Elementor builds the page CSS on the first view after a save; warm it up so the
        // screenshots don't catch an unstyled page.
        const base = (process.env.PRESSAGENT_WP_URL || "http://localhost:8000").replace(/\/$/, "");
        await fetch(`${base}/?p=${pageId}`, { redirect: "follow" }).then((r) => r.text()).catch(() => {});
        const [origDesktop, origMobile, elDesktop, elMobile] = await Promise.all([
          screenshotHtml(work, p.html, p.direction, 1280, "desktop"),
          screenshotHtml(work, p.html, p.direction, 375, "mobile"),
          captureScreenshotInternal({ page_id: pageId, viewport: "desktop", full_page: true, wait_ms: 3000 }),
          captureScreenshotInternal({ page_id: pageId, viewport: "mobile", full_page: true, wait_ms: 3000 })
        ]);
        verification = {
          original_html: { desktop: origDesktop, mobile: origMobile },
          elementor_page: {
            desktop: elDesktop.success ? elDesktop.image_path : null,
            mobile: elMobile.success ? elMobile.image_path : null
          },
          instruction: "Open both pairs with view_file and compare. Fix remaining gaps by editing the HTML and re-running with replace_all, or with pressagent_update_widget."
        };
      }

      return {
        status: "applied",
        page_id: pageId,
        css_target: cssTarget,
        html_blocks: blocks,
        auto_fixes: saved.flatMap((s) => s?.auto_fixes || []),
        ...summary,
        verification
      };
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  });
}
