---
name: pressagent-html-design
description: >-
  Use when designing or redesigning a WordPress page or section with PressAgent: write the design
  as HTML/CSS and convert it with pressagent_html_to_elementor into native, editable Elementor
  widgets. Covers authoring rules that convert cleanly, the needs_decision flow for parts with no
  native widget (ask the user: skip / shortcode / icon), and visual QA against the original.
---

# HTML-first Elementor design (PressAgent)

Models write much better HTML/CSS than Elementor JSON. So design in HTML, and let
`pressagent_html_to_elementor` produce the Elementor layout. In local tests a hand-written Elementor
JSON attempt broke its layout on the first try. The same design converted from HTML matched the
original on desktop, tablet and mobile, and stayed fully editable in Elementor.

## When to use it

- New sections or pages, and redesigns: **use this tool**.
- Small edits to an existing widget (text, colour, link): use `pressagent_update_widget`.
- Raw Elementor JSON (`pressagent_add_elementor_section`) only for structural tweaks the converter cannot express.

## Workflow

1. Find the page: `pressagent_list_pages` (or create it).
2. Write one self-contained HTML document or fragment with a `<style>` block.
3. Optional dry run: `pressagent_html_to_elementor({ html, mode: "preview" })`.
4. Apply: `pressagent_html_to_elementor({ html, page_id, replace_all: true })`. Get the user's OK before replacing an existing page.
5. If the response has `status: "needs_decision"`, **stop and ask the user** about each item in `pending`
   (show `reason` and `preview`). Then call again with the **same html** plus
   `decisions: { "<ref>": "skip" | "shortcode" | { "icon": "fas fa-..." } }`.
   - `shortcode` keeps that part pixel-exact as an HTML block (`[pressagent_block id=".."]`), but it is
     **not visually editable** in Elementor. Use it only after the user agrees.
   - `{ "icon": ... }` is only for inline SVG icons: it swaps them for a native Font Awesome icon widget.
   - Never pick `fallback: "shortcode"` on your own.
6. Visual QA: open `verification.original_html.*` and `verification.elementor_page.*` (desktop and mobile)
   with your image viewer and compare them. Fix differences in the HTML and re-run with `replace_all: true`.
7. Report what was converted natively, what went into the CSS layer (`css_layer.details`), and any HTML blocks.

## Authoring rules that convert cleanly

| Write this | Becomes |
|---|---|
| `<section>/<div>` with `display:flex` or `display:grid` | Container (flex or grid), responsive gaps/padding |
| `h1`–`h6` | Heading |
| `<p>`, long text | Text Editor |
| short `<span>/<div>` text (badges, labels, prices) | Heading (`div`/`span` tag) |
| `<a>`/`<button>` with padding or background | Button |
| `<ul>` with `list-style:none` | Icon List (one `<li>` per item, plain text) |
| `<ul>` with bullets | Text Editor list |
| `<img>` | Image |
| `<i class="fas fa-star"></i>` or `data-icon="fas fa-star"` | Icon |
| `<hr>` | Divider |

- Use real CSS freely: gradients, shadows, `::before`/`::after`, `:hover`, transitions, `@keyframes`,
  gradient text, `backdrop-filter`. Anything Elementor has no control for goes into a CSS layer that is
  scoped to the element ID. On Elementor Pro it lives in each element's Custom CSS field.
- Use `@media (max-width:1024px)` for tablet and `@media (max-width:767px)` for mobile.
  These are Elementor's breakpoints, so they become `_tablet` / `_mobile` settings.
- Google Fonts by family name, e.g. `font-family: Vazirmatn`. Elementor loads them itself.
- Set `dir="rtl"` on `<html>` for Persian/Arabic. Direction is also auto-detected.
- Keep text in text elements: loose text next to block elements is dropped.
- Avoid what has no native widget: `<form>`, `<table>`, `<iframe>`, `<video>`, `<canvas>`, inline `<svg>`
  (use Font Awesome instead). If you need them, expect a `needs_decision` round.
- Images: use absolute URLs (ideally from the media library). `data:` URIs stay in CSS only.

## What PressAgent fixes automatically (any tool, any agent)

On every Elementor save, the plugin repairs settings that Elementor would otherwise ignore silently.
The fixes are reported in `auto_fixes`:
- A container with `width` but `content_width` ≠ `"full"` → sets `content_width: "full"`. Otherwise the width is ignored and cards stack.
- `_css_classes` on a container → moved to `css_classes`.
- Transform values (`_transform_translateX_effect`, `..._scale_...`, hover variants) → enables the matching `_popover` toggle.

The converter also keeps the design intact on any theme: each root section gets the design's own text
direction (an LTR design stays LTR on an RTL site), a transparent design picks up the HTML page
background, and heading/text colours and fonts are pinned in the CSS layer because many themes force
`h1`–`h6` styles with `!important`.
