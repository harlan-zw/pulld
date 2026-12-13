---
name: Pulldemon
description: Gallery-grade Gachapon workbench pairing Warm Chalk, Warm Obsidian, and Hazard Yellow coiled-chenille photography.
colors:
  primary: "#F4C224"
  neutral: "#111316"
  chalk: "#F2EFE8"
  chalkCard: "#FAF8F4"
  obsidian: "#07080A"
  panel: "#0D1016"
  vermilion: "#E03520"
  vermilionAA: "#B8311B"
  mint: "#5BE4A8"
typography:
  display:
    fontFamily: Anton
    fontSize: 7.4rem
    fontWeight: 400
    lineHeight: "0.9"
  heading:
    fontFamily: Bricolage Grotesque
    fontSize: 2.85rem
    fontWeight: 800
    lineHeight: "1.06"
  body:
    fontFamily: Bricolage Grotesque
    fontSize: 1rem
    lineHeight: "1.5"
  mono:
    fontFamily: JetBrains Mono
    fontSize: 0.875rem
    lineHeight: "1.6"
rounded:
  sm: 6px
  md: 12px
  lg: 16px
  pill: 999px
spacing:
  sm: 8px
  md: 16px
  lg: 24px
  xl: 80px
components:
  button-primary:
    backgroundColor: "{colors.neutral}"
    textColor: "{colors.chalk}"
    rounded: "{rounded.pill}"
    padding: 12px
  button-secondary:
    backgroundColor: "{colors.chalkCard}"
    textColor: "{colors.neutral}"
    rounded: "{rounded.pill}"
    padding: 12px
  band-dark:
    backgroundColor: "{colors.obsidian}"
    textColor: "{colors.chalk}"
    padding: 80px
  panel-dark:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.chalk}"
    rounded: "{rounded.lg}"
    padding: 24px
  badge-verified:
    backgroundColor: "{colors.mint}"
    textColor: "{colors.obsidian}"
    rounded: "{rounded.pill}"
  badge-blocked:
    backgroundColor: "{colors.vermilionAA}"
    textColor: "{colors.chalk}"
    rounded: "{rounded.pill}"
  dot-alert:
    backgroundColor: "{colors.vermilion}"
    rounded: "{rounded.pill}"
  link-accent-light:
    textColor: "{colors.vermilionAA}"
---

# Pulldemon Design System

## Design Principle

We prioritize **physical material authenticity and immediate developer clarity over SaaS polish**.
Remove every studio photograph and Layer 1 still holds clean hierarchy, WCAG AA contrast, and working proof controls.

## Two-Layer Split

- **Layer 1 (Timeless Instrument, ~80% of surfaces):** Alternating Warm Chalk (`#F2EFE8`) and Warm Obsidian (`#07080A`) bands, giant condensed `Anton` poster headlines, `Bricolage Grotesque` prose, `JetBrains Mono` CLI and YAML proof, and machined pill buttons.
- **Layer 2 (Mall-Mutant Gachapon World, ~20% of marketing):** 85mm macro DSLR photography of the Hazard-Yellow coiled pipe-cleaner demon (`#F4C224`) inside a clear vented acrylic capsule beside a small retro desktop Gachapon dispenser, plus the single-path `1I` Imp Capsule Silhouette SVG mark.

## Contrast & Colour Budget

- Warm Chalk (`#F2EFE8`) pairs with Pitch Ink (`#111316`, `16.3:1`) and AA Vermilion (`#B8311B`, `5.2:1`). Never set `#E03520` or `#F4C224` as body text on light surfaces.
- Warm Obsidian (`#07080A`) and Dark Panel (`#0D1016`) pair with Chalk (`#F2EFE8`), Signal Mint (`#5BE4A8`), and Hazard Yellow (`#F4C224`).
- One visual pop per viewport. Reserve colour for active controls, blocking findings, and verified sandbox states; keep repeated rows neutral.

## Subtraction & Restraint Rules

- Zero decorative eyebrow labels above headings, zero dot-joined metadata rows, zero fake run counters, zero purple gradients, and zero baked-in AI text on photography.
- Put custom component styles inside `@layer components` in `app/assets/css/main.css` so Tailwind utilities always win.
- Keep body copy at least `16px` (`14px` minimum for dense code/meta) and mobile touch targets at least `44×44px`.

## Motion & Accessibility

- Respect `prefers-reduced-motion: reduce` across every CSS transition and micro-animation.
- Keep focus outlines high contrast (`outline-2 outline-offset-2`) on both Chalk and Obsidian surfaces.

## Voice

All user-visible strings follow [COPY.md](./COPY.md). Canonical product nouns follow [`../GLOSSARY.md`](../GLOSSARY.md).
