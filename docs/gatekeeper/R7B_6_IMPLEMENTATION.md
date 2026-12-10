# R.7B.6 — Visual Identity and Workspace Styling

**Date:** 2026-12-09 · **Scope:** frontend only (`ui/`), purely visual · **Outcome:** complete

The Gatekeeper Workspace now uses the owner-supplied primary logo and the light **Cozeva Green** theme. Layout, tabs, workflow, information hierarchy, accessible names, test selectors, backend contracts and all security, approval and execution controls are unchanged. No Claude session, Azure DevOps call, application browser, browser-check or functional execution took place.

## 1. Visual identity overview

The application is a light internal engineering tool, with these visual elements:

- White content panels on a subtly green-tinted page.
- A white header, marked off by a lime brand stripe, which carries the logo.
- Dark green primary controls and navy headings.
- Unchanged semantic status colours, so status is never shown in brand green.

There are no animations, dark mode, theme switcher, theme setting or new dependencies.

## 2. Logo assets (owner-supplied, unchanged)

| File | Size | Format | Content |
|---|---|---|---|
| `ui/assets/GateKeeper.webp` | 238,594 bytes | 2172 × 724, lossless WebP (VP8L), alpha, not animated, with a C2PA metadata chunk | Lime shield with a gate and check mark; "Gate" `#225F00`, "Keeper" `#01371E`; shield `#73BE02` |
| `ui/assets/GateKeeper_monochrome.webp` | 223,554 bytes | the same | The same layout in navy-black `#040D1A` |

- Both files have a **transparent background**: 85.7% and 84.3% of their pixels are transparent, and the corners have alpha 0.
- They also have **wide transparent padding**. The primary logo's drawn content spans x 224–1954 and y 149–580, which is about 10–90% of the width and 21–80% of the height.
- The SHA-256 of both files is unchanged before and after the milestone (`5aa43c93…ecd57` and `4b44d60f…96410`). They were not renamed, recoloured, re-encoded or copied by hand.
- The earlier references to `assets/gatekeeper.png` were outdated; the current documents now name these files.

## 3. Logo usage decisions

- **The primary (green) logo is the Workspace logo.** It is shown in the header with `alt` set to the product name from `/api/settings` (`Gatekeeper`).
- **No duplicate product heading.** The logo contains the wordmark, so the header shows it beside a small "Workspace" label and a muted subtitle line, "Agentic Quality Assurance Framework · v0.1.0".
  - The subtitle is built from the existing `product` field of `/api/settings`, so it adds no API change.
  - Before R.7B.6 the version and subtitle were not displayed; they are now, as the brief asked to keep product identification. The project display ("Project: SM1") is unchanged.
- **Sizing through CSS only.** The image is 44 px high with automatic width, so it renders 132 × 44 and keeps its 3.000 aspect ratio. A wrapper 30 px high (`overflow: hidden`, with negative margins expressed as fractions of `--logo-h`) crops only the transparent padding and keeps about 2 px of clear space. The visible logo is about 110 × 30 px. The source pixels are 2172 wide, so the image stays sharp at normal and high-DPI desktop scales.
- **The monochrome logo is retained for future use and is not loaded by the Workspace.**
  - The Workspace has a single light theme, and there is no dark or single-colour surface where it would be more suitable.
  - Introducing one just to use the monochrome file was excluded by the brief.
  - It is not imported, so it is not copied into the build.
  - Likely future uses are single-colour contexts such as print or reports.

## 4. Final Cozeva Green palette

The owner's proposed palette was a design direction, not a verified corporate brand specification. It was kept wherever it met the contrast targets, and adjusted narrowly in the following places:

- **Brand accent:** the owner's `#80BC00` was replaced by `#73BE02`, the logo's own shield lime, so the accent matches the logo.
- **Green text on light surfaces** uses the hover green `#3F6212` (7.08:1 on white). `#4D7C0F` text on the secondary surface is only 4.43:1.
- **Two tokens were added:**
  - a strong border for form controls, because `#D9E4CC` is only 1.32:1 against white, too faint for component boundaries;
  - an explicit disabled style.

| Token | Value | Use | Check |
|---|---|---|---|
| `--gk-brand` | `#73BE02` | header stripe, logo-matching accents only; **never behind text** | white on it 2.31:1; navy on it 7.36:1 |
| `--gk-primary` | `#4D7C0F` (owner value) | primary buttons, active tab underline, checkbox accent | white text 4.99:1; 4.99:1 against white as a non-text indicator |
| `--gk-primary-hover` | `#3F6212` (owner value) | hover; green text (secondary buttons, links, active tab label) | white text 7.08:1; as text 7.08:1 on white, 6.59:1 on the page, 6.28:1 on the secondary surface |
| `--gk-navy` | `#0D1B3A` (owner value) | headings, brand label | 17.00:1 on white, 15.84:1 on the page |
| `--gk-text` | `#1F2933` (existing body text) | body text | 14.76:1 on white, 13.75:1 on the page |
| `--gk-text-2` | `#5C6955` (owner value) | secondary text, labels | 5.82:1 on white, 5.43:1 on the page, 5.17:1 on the secondary surface |
| `--gk-bg` | `#F5F8F0` (owner value) | page background | — |
| `--gk-surface` | `#FFFFFF` (owner value) | panels, header, tab bar | — |
| `--gk-surface-2` | `#EDF4E2` (owner value) | table headers, selected rows, hover | body text 13.10:1 |
| `--gk-border` | `#D9E4CC` (owner value) | panel and table lines (decorative) | — |
| `--gk-border-strong` | `#7F8F73` (added) | input, select and textarea boundaries | 3.45:1 on white, 3.22:1 on the page |
| `--gk-focus` | `#3F6212` | 2 px keyboard focus ring | 7.08:1 on white, 6.59:1 on the page |
| `--gk-disabled-bg` / `-ink` / `-line` | `#E3E8DD` / `#5F6A58` / `#C9D2BF` (added) | disabled buttons and fields | ink 4.57:1 on its background |
| `--gk-neutral-bg` / `-line` | `#EEF1F4` / `#D4DAE0` | neutral status badge, code chips | body text 13.02:1 |
| `--gk-code-bg` | `#F6F8F3` | JSON and code blocks | body text 13.80:1 |
| `--ok` / `-bg` / `-line` | `#1E6B3A` / `#E5F3EA` / `#B2DBC0` (unchanged) | success, complete, passed, approved | 5.70:1 |
| `--warn` / `-bg` / `-line` | `#8A5A00` / `#FDF2DC` / `#EFD39A` (unchanged) | warning, incomplete, needs review | 5.34:1 |
| `--bad` / `-bg` / `-line` | `#A02222` / `#FBE7E7` / `#EFB4B4` (unchanged); `--bad-hover` `#7F1B1B` | failed, blocked, errors; danger buttons | 6.44:1; white on danger 7.65:1 |
| `--info` / `-bg` / `-line` | `#1F5F99` / `#E5EEF8` / `#B9CFE8` (unchanged) | information, preview, running | 5.68:1 |

The ratios are WCAG 2.x relative-luminance calculations (AA: 4.5:1 for text, 3:1 for component boundaries and focus indicators).

## 5. CSS token implementation

All of the work is in `ui/src/styles.css`, with no CSS framework, theme engine or runtime switching.

- The palette is a set of `--gk-*` custom properties in `:root`.
- The existing short tokens that every rule already used (`--bg`, `--panel`, `--ink`, `--muted`, `--line`, `--accent`, `--accent-ink`) now map onto the `--gk-*` tokens, so the existing rules follow the theme without being rewritten. One new short token, `--accent-text`, carries green text.
- The status tokens keep their values. Their border colours, previously literals in the badge and alert rules, became `--ok-line`, `--warn-line`, `--bad-line` and `--info-line`. The danger hover became `--bad-hover`.
- The remaining hard-coded literals (table header, JSON, code chips, neutral badge) became tokens.

Rule changes:

- **Header.** It changes from dark navy `#17324d` with light text to a white surface with navy text and a 3 px lime bottom stripe. This also fixes a pre-existing low-contrast "Project: SM1" label (grey on navy, 2.52:1, now 5.82:1).
- **Brand.** Rules for the logo, its wrapper, a divider and the two-line label.
- **Headings.** `h2` and `h3` are navy.
- **Buttons:**
  - primary hover darkens;
  - secondary buttons use green text and a green border, with a tinted hover;
  - links use green text;
  - danger buttons get a darker hover.
- **Disabled controls.** A grey surface with readable grey text replaces `opacity: .45`, which would have produced a pale green that could be mistaken for an enabled control. Disabled tabs stay text-only.
- **Focus.** There is a global `:focus-visible` 2 px green outline, offset by 2 px. Before R.7B.6, only the browser's default 1 px outline was used. Tabs use an inset offset so the tab bar's horizontal scroll container does not clip the ring.
- **Forms.** Inputs, selects and textareas use the strong border with a focus border, and disabled fields have their own style. Checkboxes use the primary accent colour.
- **Tabs.** Hover shows a tinted background with green text and a grey underline. The active tab has green bold text and a green underline; the underline previously followed `--accent`, which is now green.
- **Tables.** Headers use `--gk-surface-2`. The selected row uses `--gk-surface-2` instead of the info-blue tint, because selection is not a status.
- **Narrow screens.** Below 1000 px the story input narrows from 22 rem to 15 rem, so the header keeps two rows beside the wider brand block.

## 6. Favicon decision

**No favicon was added.** Both supplied files are horizontal shield-and-wordmark logos with wide transparent padding, and neither contains a standalone shield mark. At favicon size the wordmark would be unreadable.

Cropping the shield would mean creating a new derived image, which the brief excludes; an inline SVG crop would duplicate the 238 KB file. The Workspace had no favicon before, so nothing was replaced. A dedicated shield-mark asset from the owner would allow one later.

## 7. Changed files

| File | Change |
|---|---|
| `ui/src/App.tsx` | imports the primary logo; the header brand becomes logo, "Workspace" label and product subtitle and version (`data-testid` `brand`, `brand-logo`, `product-identity`) |
| `ui/src/styles.css` | Cozeva Green tokens and the theme rules (section 5) |
| `ui/e2e/workspace.spec.ts` | the sign-in helper identifies the product by the logo's accessible name and the "Workspace" label instead of the old text; the R.1 branding test also checks the subtitle; one new test (section 11) |
| `docs/gatekeeper/R7B_6_IMPLEMENTATION.md` | this report |
| `docs/gatekeeper/CAPABILITY_STATUS.md`, `AGENTS.md`, `README.md` | milestone record and the corrected logo reference |

Unchanged: the backend (routes, static serving, CSP, session and CSRF), `ui/index.html` (title "Gatekeeper Workspace"), `ui/vite.config.mts`, every other component and tab, the skills, the schemas and all artifacts.

## 8. Asset-loading mechanism

The logo is imported as an ES module asset (`import logoUrl from '../assets/GateKeeper.webp'`), the standard Vite mechanism. The `vite/client` types already declare `*.webp`. The original `ui/assets/` folder is never served directly.

- **Built mode** (`gatekeeper workspace`, and the UI tests):
  - Vite emits a single copy, `ui/dist/assets/GateKeeper-CErJUBdQ.webp`, byte-identical to the source. It is too large to inline.
  - It is served by the existing `express.static(ui/dist)` from the same origin, which the existing CSP `img-src 'self'` allows.
  - No backend change, external host, CDN or remote font is involved, and the repository root is not exposed.
  - The build is self-contained.
  - `buildUiIfStale` already counts `ui/assets` in its staleness check.
- **Dev mode** (`gatekeeper workspace --dev`): the Vite middleware serves `/assets/GateKeeper.webp`.

## 9. Development and production-build verification

| Check | Result |
|---|---|
| `npm run gatekeeper:ui:build` (alias of `sm1:ui:build`) | succeeded; outputs `GateKeeper-CErJUBdQ.webp` (238.59 kB), CSS 11.38 kB, JS 352.78 kB |
| Built Workspace, real backend on 127.0.0.1 | logo `200 image/webp` from `/assets/GateKeeper-CErJUBdQ.webp`; complete; natural size 2172 × 724 |
| Dev Workspace (`--dev`, Vite middleware) | logo `200 image/webp` from `/assets/GateKeeper.webp` (plus Vite's module wrapper for the import) |
| Fixture server (UI tests, built `dist`) | the logo response is asserted in the new test |

## 10. Rendered Workspace inspection

Rendered with headless Chromium on 127.0.0.1 only, in the real Workspace, with existing story 203219 and run `20261209T022713Z-ff5c84`, through read-only GETs only.

- Every request to another host, to `/api/ado/` or with a non-GET method (other than the local `POST /api/story/resolve` input parser) was aborted and counted. The count was 0 in every pass.
- Only the tabs, the Settings button and Close were clicked. Nothing was edited, approved or started, and no review workspace was created.
- Screenshots stayed in the local temporary folder, outside the artifact tree and outside the repository, and are not attached here because they show real story content.
- Diagnostic output contained measurements and statuses only.

The passes were: before the change (built), after the change (built), after the narrow-header correction (built and dev). Each covered **1440 × 900** and **820 × 1000**, and visited Overview (including design readiness), Analyze, Generate, Review & Approval, Coverage, Publish, Execute, Results and the Settings drawer.

| Observation | Before | After |
|---|---|---|
| Header | dark navy, text brand, 93 px at both widths | white, logo and lime stripe, 88 px at both widths |
| "Project: SM1" | barely readable (2.52:1) | readable (5.82:1) |
| Primary buttons, active tab | blue `#1F5F99` | green `#4D7C0F` / `#3F6212` |
| Focus ring (first Tab stop) | browser default, 1 px | 2 px solid `#3F6212` |
| Disabled buttons (for example "Generate Execution Plan", "Record") | faded colour | grey surface, grey readable text, not-allowed cursor |
| Status badges (complete, incomplete, preview, approved, created, minor, unresolved, Read-only) | green / amber / blue / grey | unchanged tones and labels |
| Horizontal overflow, any tab, both widths | none | none |
| Logo | — | 132 × 44 rendered, ratio 3.000 (= natural), 30 px visible crop, no distortion or clipping of drawn content |

During the inspection, the first post-change pass showed the header growing to **three rows (126 px) at 820 px**. The narrow-width story-input rule (section 5) corrected this, and the final pass measured 88 px.

## 11. Accessibility and responsive validation

- **Contrast:** all text and control pairs meet WCAG AA (section 4). Lime appears only as a decorative stripe and in the logo itself.
- **Status:** colour is never the only signal. Every badge keeps its text label, the existing status labels are unchanged, and the semantic colours are distinct from each other and from the brand green.
  - Pipeline `complete` still uses the success badge.
  - Approval progress ("0 of 9 approved"), publication ("not published") and design readiness keep their own labels and sections, so pipeline COMPLETE stays visually separate from publication readiness.
  - Blocked items stay red or amber, never green.
- **Keyboard:** the focus ring is visible on every control, and on tabs it is drawn inside the scroll container. No keyboard behaviour changed.
- **Accessible names:** the logo `img` has alt "Gatekeeper" and the visible label is "Workspace". The page title is still "Gatekeeper Workspace". All roles, accessible names and `data-testid`s used by the tests were preserved.
- **Responsive:** checked at 1440 and 820 px. The header wraps cleanly to two rows, there is no overlap or clipped label, and there is no horizontal page overflow; wide tables scroll inside their own sections as before.
- **Automated checks:** the new UI test asserts the following, with no pixel comparison:
  - the logo request (200, `image/webp`, hashed path) and its accessible name;
  - the aspect ratio within 0.02, a height between 30 and 64 px, and that the visible crop box contains the drawn content;
  - the theme tokens and the page and header backgrounds;
  - five mutually distinct status tones, with success not equal to brand green;
  - a disabled primary control differing from the enabled one.
- **Coverage elsewhere:** the existing tests continue to cover navigation, design readiness, approvals and their restrictions.

## 12. Automated regression results

| Suite | Before | After |
|---|---|---|
| `typecheck` | pass | pass |
| `gatekeeper:ui:build` | — | pass |
| `gatekeeper:ui:test` | 13/13 | **14/14** (one new test; two existing tests use the logo's accessible name instead of the old text) |
| `gatekeeper:test` | 246/246 | 246/246 |
| `gatekeeper:core:test` (= `sm1:test`, counted once) | 261/261 | 261/261 |
| `ado:test` | 35/35 | 35/35 |
| **Total** | **555** | **556** |

## 13. Historical snapshot comparison

| Check | Result |
|---|---|
| `doctor --artifacts` | PASS; 1,761 checks; 107 PASS, 33 INFO, 0 WARNING, 0 FAIL; 0 external operations, 0 local writes (unchanged) |
| Story artifact snapshot | 336 entries (249 files, 87 dirs), aggregate `cb5d47c3…c3d1`: **identical**, 0 added, changed or removed |
| Browser-check artifacts (`artifacts/playwright`, 22 files) | SHA-256 per file: **identical**, nothing added |
| Publication `4c4fbd` | approved and never applied (unchanged) |
| Historical execution plans | untouched |
| Logo source files | SHA-256 unchanged |

No analysis, generation, publication or execution artifact was created.

## 14. Remaining visual limitations

- **No favicon** (section 6). It needs an owner-supplied shield-mark asset.
- **The logo file is 238 KB** for a header image of about 110 × 30 px. It loads from the local server and is cached, but a smaller owner-supplied export would be lighter. The file was intentionally not re-encoded.
- **Both logos carry a C2PA metadata chunk.** It is kept unchanged and is not displayed.
- **The monochrome logo is unused** in the Workspace (section 3).
- **The Settings drawer overlays the sticky header.** This is pre-existing stacking behaviour and was not changed.
- **The header still wraps to two rows**, as it did before, because of the wide story and run selectors. Reducing it further would mean layout changes beyond this cosmetic scope.
