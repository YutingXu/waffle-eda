# UI library

Build all Waffle UI from these components. Do not create your own controls. If a component is missing, add it here, to the gallery and to the lint in the same change. The [design system](design-system.md) defines the tokens, the motion rules and the native-behaviour policies used by these components.

| Part | Where |
| --- | --- |
| Form controls, tabs, segmented controls, dialogs, popovers, select lists | [`app/shell/ui/controls.css`](../app/shell/ui/controls.css) (eager) |
| Every other family | [`app/shell/ui/components.css`](../app/shell/ui/components.css) (eager) |
| Builders that add roles, state and keys | [`app/shell/ui/kit.js`](../app/shell/ui/kit.js): `await WaffleLazy.need("WaffleUIKit")` (lazy) |
| Dialogs | `WaffleShell.dialog`, `adoptDialog`, `openDialog` ([`app/shell/ui/dialog.js`](../app/shell/ui/dialog.js)) |
| Dropdown lists | native `<select>`; [`shell/ui/select-popup.js`](../app/shell/ui/select-popup.js) opens every one |
| Menus | `WaffleContextMenu.popup` (context menus), `.dropdown` (menu buttons); `WaffleNavCommon.actionMenu` |
| Tooltips and hover cards | `title` or `data-tooltip`; [`shell/ui/tooltip.js`](../app/shell/ui/tooltip.js) |
| Keycaps | `WaffleShortcut.render(binding, {variant})` ([`shell/ui/shortcut.js`](../app/shell/ui/shortcut.js)) |
| Toasts | `WaffleToast.show(text, {kind})` |
| Living gallery | `app/index.html#ui-gallery` or the `ui-gallery` action ([`shell/ui/gallery.js`](../app/shell/ui/gallery.js)) |
| Lint | `python3 -B tests/maintenance/ui-library-lint.py` |
| Regression tests | `node tests/ui/browser-ui-gallery.cjs` (the gallery) · `node tests/ui/browser-ui-snapshots.cjs` (before and after a migration) |
| Where each family is still built ad hoc | [UI inventory](ui-inventory.md) (`python3 scripts/ui-inventory.py --write`) |

## Settled rules

The user has approved these rules. A change to any of them needs the user's approval.

- One face for each control family. The library owns the face. A feature stylesheet can place and size a component, but it does not repaint it.
- Buttons use a soft fill with no outline. The high-contrast themes keep outlines. Primary buttons use `--primary`, and only the default action in a row is primary.
- Do not put a box inside another box. Group content with headings and hairlines. Put the actions for a group on its heading row.
- Dialogs are compact rows, like Altium's Output Job dialog. Do not use large cards or extra subtitles.
- The app uses one accent colour, `--accent`. Status uses status tones, not more accents.
- Chrome is drawn on whole pixels (`WaffleWorkbench.wholePixels`, `round()` in CSS).
- The app must not behave like a web page. Focus rings show only during keyboard navigation (`html[data-focus-nav=keys]`). Only real links (`a[href]`) use `cursor:pointer`; one is in the accent ink and underlined under the pointer only. Chrome never uses `cursor:grab`. Chrome text is not selectable. The page cannot zoom or overscroll. See [Native behaviour](design-system.md#native-behaviour).
- Every dropdown opens through `WaffleSelectPopup`.
- Switches animate over `--motion-toggle`.
- Dialogs stay inside the window's safe area. Nothing but a title-bar row draws under the macOS title bar or beside the Windows window controls (see [Window safe area](#window-safe-area)).
- Keycaps come from one shared renderer, and Escape shows as "esc" on the Mac.
- Hover cards are small, never block content and close when the camera moves.
- Touch behaves the same at every density. Touch targets reach 44 px through hit areas, so the visible control can stay compact.
- Icons on icon buttons draw in `--ink`, one icon ink everywhere (2026-11-23). `.tool` and `.ui-icon-button` share the library hover fill, `--button-face-hover`.
- A banner over the canvas is a floating notice (`.ui-notice[data-floating]`): a solid surface under the tone's tint, at `--elev-2`.
- A data colour reaches the page through `--swatch`, never through a face set from script.
- `.ui-tabs[data-strip]` is the standard tab strip for a panel's or a dialog's views.
- A match count lives in its search field (`.ui-search-count`), not in the heading.
- Scrolling never changes layout width (2026-11-23, the user's request). No native scrollbar takes space or paints a track; `shell/ui/overlay-scroll.js` draws a thin overlay thumb on the edge of what scrolls, as on the Mac, while it scrolls or while a mouse or pen is at that edge. Do not set `scrollbar-width` or `scrollbar-gutter` in feature CSS.
- A panel header's buttons and their icons sit on the title row's centre line. `.ui-button` centres its content when a feature lays it out as flex.
- The [settled faces](#settled-faces) keep their approved appearance.
- Surfaces built from library parts line up on two edges and on their capitals ([Edges](#edges), 2026-12-17, the user: "none of them are aligned").

## Using the library

**Markup.** Static markup uses the classes below. Library rules have the specificity of one class. A feature class with a context selector, such as `.my-panel .ui-chip {margin…}`, can place a component. Do not reset or repaint the component's face.

**Builders.** `WaffleUIKit` is lazy, so load it before calling a builder:

```js
const K = await WaffleLazy.need("WaffleUIKit");
panel.append(K.section("Links", {actions:[K.iconButton("plus", "Add link", {run:add})]},
  K.row({title:"Datasheet p. 12", icon:"book", detail:"Rev C", meta:"PDF"})));
```

Eager modules share a strict startup budget (`scripts/startup-budget.sh --static`). They should use the classes directly or load the kit on first use.

**Other documents.** A [tool surface](#tool-surface) can be torn off into its own window, which moves its live DOM into another document. Code that can run inside a tool creates nodes in that document and reads state from it: the builders that make nodes take a `doc` option (`K.field({…, doc})`, `K.iconButton(icon, label, {doc})`, `WaffleUI.nativeButton(text, run, cls, title, {doc})`, `WaffleShell.dialog({…, doc})`), and a tool gets its document and window from `ctx.doc()` and `ctx.win()`. Read `element.ownerDocument` at each use instead of keeping it, and test nodes with `nodeType`, not `instanceof`. `WaffleHostDocuments` lists the open documents and tells shared services when one is attached or detached.

**States.** Use the native or ARIA state attributes: `disabled`, `aria-pressed`, `aria-selected`, `aria-current`, `aria-expanded`, `aria-invalid` and `data-state`. They carry both the appearance and the meaning. Do not add `is-active` or `is-selected` classes.

**Tones.** `data-tone="info|success|warning|danger|accent"` works on badges, counts, dots, notices, status lines and steps. Leave it out for neutral.

**Data colours.** A swatch whose colour is the content (a net, a layer, a theme token, an authored table or text colour) sets the `--swatch` custom property, not `.style.background`: `node.style.setProperty("--swatch", colour)`. The library paints `background:var(--swatch)` on any element that sets it, with the precedence an inline style had, so feature rules for a pressed or empty state still win only where they did before. A feature rule may also read `var(--swatch)` itself. The lint accepts custom properties and `var(--swatch)` and rejects every other face set from script.

**Menu buttons.** A button that opens a menu opens it through `WaffleContextMenu.dropdown(button, entries)` or `WaffleNavCommon.actionMenu(button, commands)`. The helper sets `aria-haspopup` and `aria-expanded`, and the menu toggles: a second press or tap on the button closes it and it stays closed, also in WebKit, where a pressed button takes no focus. Escape closes it and returns focus to the button (to the drawing if a mouse click opened it from the frame: the bars, the tab strips and the status bar, which never keep the keyboard after a click, `WaffleShell.opener`), and a press on another menu button switches menus. `tests/maintenance/ui-library-lint.py` (menu) rejects a menu button that opens some other way, and `tests/editor/browser-menu-toggle.js` presses every menu button twice with the mouse and with touch.

**Touch.** `@media (any-pointer:coarse)` enlarges hit areas. In a builder dialog, an editor that fills a document tab (`.doc-view > dialog`), a `K.popover` or a tool surface the library uses these sizes at every density.

- Buttons, tabs, segmented controls and steppers paint at 28 px (`--field-height`). Their 44 px line includes the transparent hit area (`::before`). Tabs reserve the extra space above the face to stay on the strip's rule. Other controls split it above and below.
- Every row that takes a tap is at least 36 px (`--row-h-touch`), on every surface: the entries of context menus, dropdowns, flyouts, the menu bar and select lists; the list, tree and table rows of dialogs, tools and dock panels; and grid rows. The one owner is `--row-h-min` (style.css): 0 with a mouse, 36 px where a finger may press. A row's height is `max(its own height, var(--row-h-min))`, and a row placed by script asks `WaffleNavCommon.rowHeight(h)`, so no feature writes a touch rule for a row. A table cell that is one check box wraps it in `label.ui-check-cell`, which makes the whole cell its target. A two-line row grows to fit. A lone row glyph has a 44 × 36 px target. Adjacent actions keep their own widths. Rows with fields, selects or steppers are 44 px.
- Property, settings and option rows keep their 44 px minimum. Navigation lists, editor and dock tab strips, hand-built dialogs outside a document tab and the workbench keep their 44 px controls; their rows are 36 px, as above.
- Close buttons keep their own box. If a feature sizes a button below 28 px, set `--ui-touch-room:0px` on it to keep the hit area inside its box.

`:root[data-pointer=touch]` turns off hover-only effects. A control that shows only on hover or focus is hidden with `opacity:0; pointer-events:none` (or `visibility:hidden`, as the diff rows' tools are) under `:where(:root:not([data-pointer=touch]))`, so while hidden it never takes a click meant for what lies under it, and touch always shows it. The same scheme applies at every density.

## Components

The user approved every family as the gallery shows it (2026-11-23), including the badge, notice, progress, row, thumbnail, step, transcript, drop-target and splitter families. Each entry describes when to use the component, its markup or builder, its states and the tokens it uses. The images come from the gallery in the light theme. `node tests/ui/browser-ui-gallery.cjs --docs` regenerates them. Open `app/index.html#ui-gallery` to see every state in light, dark and touch.

<a id="button"></a>
### Buttons

![Buttons](ui-library/button.png)

- **Use** for an action. A dialog has one primary action, its default. Use `quiet` for actions on a toolbar or heading row and `danger` for destructive actions. A lone mode or state in a toolbar is a quiet toggle button (`K.button(label, {variant:"quiet", pressed})`, `aria-pressed`): on, it takes the pressed face every button uses (selection fill, accent edge). That face comes from `aria-pressed=true` alone, whatever the variant, the size or the place, so a toggle only has to set the state. An editor's own tool strip (Symbol and Footprint editors) keeps its face.
- **Markup** `<button class="ui-button" data-variant="secondary|primary|quiet|danger" data-size="sm|md|lg">`. `WaffleUI.button(node, variant, size)` adopts an existing button. `WaffleUI.nativeButton(label, onClick, className, title, options)` constructs one before the kit loads. The kit’s `K.button(label, {variant, size, run, pressed, disabled})` uses the same constructor.
- **States** hover, active, `disabled` (45 % opacity), `aria-pressed=true` (selection fill and accent edge), keyboard focus (2 px inset ring; `--on-primary` on primary). On touch a button in a library frame paints at 28 px in a 44 px line. Elsewhere it paints at 44 px.
- **Hover** changes the fill and keeps the resting border colour. The secondary hover fill uses 16% ink in standard themes. Primary, danger and selected secondary buttons deepen the effect while held. Custom theme fills can lighten to keep the change visible and the label readable. The gallery requires at least a 1.12:1 contrast step between the resting and hovered fills. Hover and press use `--motion-instant`.
- **Tokens** `--button-face*`, `--button-secondary-hover`, `--primary`, `--on-primary`, `--danger-fill`, `--on-danger`, `--chrome-control-radius`, `--ctl-h*`, `--ctl-px`, `--fw-medium`.
- **Primary ink** is white, as on a macOS default button: the theme darkens the accent fill until white reads at 4.5:1 (`WaffleTheme.derive`). Only a light hue (yellow, mint) that would turn muddy keeps dark ink. `tests/editor/browser-appbar-contrast.js` checks every app-bar button and the Share dialog in every theme.
- **With an icon** a button may lead with an icon (`button.prepend(K.icon(name))`). It paints at its size whatever it holds (20, 24, touch 28 in a library frame): its icon and label sit on its centre line, 4 px apart.
- **Menu button** `K.menuButton(label, commands, {variant, size})` is a quiet small button with a down chevron that opens its menu through `WaffleNavCommon.actionMenu` (see [Menus](#menu)).
- **Do** keep labels short and in sentence case, ending with "…" when more input follows. **Don't** draw grey outlined buttons, use a second primary or set button colours in feature CSS.

<a id="icon-button"></a>
### Icon buttons

![Icon buttons](ui-library/icon-button.png)

- **Use** for a toolbar, heading or row action with a well-known icon from the `index.html` icon bank. New symbols follow [Icons](design-system.md#icons). `locate` (a crosshair) shows an object on the board; `book` shows it in the library.
- **Markup** `<button class="ui-icon-button" aria-label="Add" title="Add"><svg class="icon"><use href="#i-plus"/></svg></button>`, or `K.iconButton(name, label, {size, run, pressed})`.
- **States** hover (soft fill, mouse and pen only), `aria-pressed`/`aria-expanded` (selection fill), `disabled`, keyboard focus. Sizes are `sm` 20, `md` 24 and `lg` 28 px. The icon stays 16 px.
- **Keyline** every icon in the bank draws with the same 1.6 stroke on the 24-unit grid and fits one optical size: about 16 units for square shapes (the geometry inside 4–20), at most 18 along the long side of a wide or tall shape, and 14 for open strokes such as plus, grid and the chevron (close stays 12). Scale a new icon to the keyline by its coordinates, never with a transform, so the stroke stays 1.6. The gallery's Icon set shows them side by side.
- **Tokens** `--ink` (one icon ink, as in the Projects panel), `--button-face-hover`, `--button-face-pressed`, `--selection`, `--chrome-control-radius`.
- **Do** give every icon button a label. The label also supplies the tooltip. **Don't** use a text glyph (×, ⋯, ▸) as the icon. Close buttons use `.ui-close`.
- The older `.tool` class (extension tools and other canvas chrome) has the same 24 px size and 6 px radius and the same hover fill, `--button-face-hover`. The canvas Active Bar keeps its own 28 px tools and takes that hover fill too.

<a id="close"></a>
### Close button

![Close button](ui-library/close.png)

- **Use** to close a panel or a dialog that has no footer. If a dialog has a footer, put Close there and let Escape close it too.
- **Markup** `<button class="ui-close" aria-label="Close">×</button>`, or `K.closeButton(run, label)`. The "×" stays in the DOM for assistive technology, and the icon is drawn with `--icon-close`. A feature class beside `.ui-close` sets only its hit size and position. It has no fill at rest, in the older dialogs too, except a × that follows a field in its row: that is the field's own clear or remove control (Sheet templates) and keeps the older dialog's button face.
- `.ui-chrome-action` is the settled face in editor tab and floating dock headings. Tab and inline dismiss controls reuse the same close symbol with `.ui-dismiss-glyph` and may opt into its smaller glyph.
- **States** hover (`--hover` fill, ink), disabled.
- **Tokens** `--icon-close`, `--icon-ink`, `--ctl-h`, `--r-sm`.

<a id="field"></a>
### Text and number fields

![Fields](ui-library/field.png)

- **Use** for typed values. Numbers use the 80 px number width and show their unit beside the field. In a [property row](#prop-row) the number fills the value column and its unit sits inside the field's box, at the trailing edge; the caption never carries the unit.
- **Markup** `<input class="ui-field">`, `<textarea class="ui-field">`, number with unit: `<span class="ui-field-measure"><input class="ui-field" type="number"><span class="ui-field-unit">mm</span></span>`. `K.field({type, value, unit, invalid, disabled, onInput})`. A text box (`textarea.ui-field`) is as wide as what holds it, so one given to a dialog as a body part fills the body. Inside adopted dialogs, popovers and the inspector, plain inputs get the same face. The unit sits inside the field's box, at its trailing edge, in property rows, settings rows, table cells, toolbar fields (`K.toolbarField`), option rows (R15) and where the field is itself a part of a dialog's body. The box is the field's 28 px; it fills the column in property and settings rows and the cell in a table, and holds the number and its unit in a toolbar or option row.
- **States** placeholder, `disabled` (hairline `--line` border, a muted well and `--muted` text), `readonly` (`K.field({readOnly})`: no box line, ink text on a quiet well (a 6% `--ink` tint, so it shows on any surface and theme), still selectable), `aria-invalid=true` or `:user-invalid` (`--error` border), focus (fields always show their ring, as native fields do). The field stays 28 px on touch. A Link URL on editing artwork uses the native paper field face, `data-field-face="paper"`. The row label is the hit target. A rejected edit uses `data-edit-rejected` for its error border, or `data-edit-rejected="ink"` for the border and value ink used in the Library. The field’s numeric validation keeps its own `aria-invalid` state.
- **Matrix values** use `.ui-field-number[data-value-source]` for compact clearance cells. `inherited` shows the faint fallback, `authored` marks a stored constraint, and `override` marks a per-object rule override. Lay the cells out in `table.ui-matrix`: muted column heads (`th[scope=col]`), end-aligned row heads (`th[scope=row]`) and 8 px by 6 px between cells; a lower-triangular matrix leaves the upper cells empty. The Rules dialog's clearance matrix uses it.
- **Tokens** `--field`, `--input-line`, `--field-height`, `--field-number-width`, `--fs-12`.
- **Field with a button** `K.fieldWith(field, control)` (`.ui-field-with`): the field fills and one trailing icon button, button or compact select keeps its width on the field's centre line. When Enter in the field does what the button does, pass that as `{run}`: the row is then a form, which an edited number field submits once its value is taken. A `keydown` handler on the field doesn't see that Enter. A read-only value with a trailing select takes the same shape.
- **Text position** every single-line field (text, number, search, combobox, select, a stepper's value, a number with its unit inside) of one height has the same padding and line, so their text sits on one baseline, the same-row caption's (`--field-text-lift`, [Field text alignment](design-system.md)). A feature rule never sets a field's padding-block or line-height; a field of another height sets `--ui-field-box` (a compact field and the pager's do).
- **Short field** `K.field({short:true})` (`input.ui-field[data-short]`) keeps a code of four characters or fewer (a revision letter, a prefix) at the stepper's width instead of filling its column.
- **Text boxes** in a dialog, popover or tool have no resize grip: the surface sizes the box.
- **Do** use a native `<label>` or `aria-label`. Centre a same-row caption on the field's box and keep a unit on the value's baseline ([Field text alignment](design-system.md)); the shared rows do both. **Don't** turn on spelling or autocorrect in single-line fields. `shell.js` turns them off.

<a id="stepper"></a>
### Steppers

![Steppers](ui-library/stepper.png)

- **Use** for a bounded numeric setting that benefits from quick ± adjustments alongside direct typing (such as intervals, counts, grid pitch or cache size in Preferences and Settings). Use a plain [number field](#field) when numbers are free-form coordinates or matrix cells.
- **Markup** `<span class="ui-stepper"><span class="ui-stepper-value"><input class="ui-field" type="number"><span class="ui-field-unit">min</span></span><button class="ui-button ui-stepper-button" data-variant="quiet" aria-label="Decrease …"><svg class="icon" aria-hidden="true"><use href="#i-minus"/></svg></button><button class="ui-button ui-stepper-button" data-variant="quiet" aria-label="Increase …"><svg class="icon" aria-hidden="true"><use href="#i-plus"/></svg></button></span>`. Build one with `K.stepper({value, min, max, step, unit, label, invalid, disabled, readOnly, onInput, onChange})`, or upgrade an existing numeric input with `K.adoptStepper(input, {unit, label})`.
- **Face** 28 px high (`--field-height`), 132 px default width (`--field-stepper-width`, override via `--ui-stepper-width`), `--chrome-control-radius`, `--field` well and `--input-line` border. The value is end-aligned in tabular figures with its optional `.ui-field-unit` on the same baseline; long translated units wrap cleanly inside the well while both 24 px buttons stretch to the full box height. Each button uses the quiet button face with `--button-face-hover` / `--button-face-pressed`, a leading 1 px `--line` hairline in either text direction, and a centred `#i-minus` or `#i-plus` icon (`--chrome-glyph-dense` in `--ink`).
- **States** `aria-invalid=true` / `:user-invalid` (`--error` border), `data-edit-rejected`, `disabled` (hairline border, muted well, dimmed buttons), `readonly` (quiet well without border, disabled buttons), focus (2 px inset `--focus` ring on the stepper box when the input is focused; keyboard focus ring on each step button). On touch in a library frame the stepper stays 28 px high with 28 px wide step buttons and a 44 px high hit area (`--ctl-h-touch`). Elsewhere it grows to 44 px with 44 px wide step buttons.
- **Tokens** `--field`, `--input-line`, `--line`, `--field-height`, `--field-stepper-width`, `--ctl-h`, `--chrome-control-radius`, `--chrome-glyph-dense`, `--button-face-hover`, `--button-face-pressed`.
- **Do** give both buttons descriptive `aria-label`s ("Decrease …" / "Increase …") and link the unit with `aria-describedby`. **Don't** use raw `"−"` or `"+"` text glyphs in the buttons or paint a custom stepper shell in feature CSS.

<a id="select"></a>
### Selects

![Selects](ui-library/select.png)

- **Use** to choose one of six or more options, or options whose labels are long. Use a segmented control for two to five short modes.
- **Markup** a native single-line `<select class="ui-field">`, or `K.select(options, {value, onChange})`. `shell/ui/dialog.js` routes presses and keys to `WaffleSelectPopup`, which draws `.ui-select-list` with `.ui-select-option` rows. Do not build your own option list. A completion list, such as query, math or rich-text suggestions, reuses `.ui-select-list[data-completion]` and `.ui-select-option`. In a completion list, `aria-selected` marks the active suggestion. It takes the active fill and shows no ✓.
- **States** `disabled`, the open list (`.active` row, ✓ on the chosen row), RTL chevron.
- **Shape** the list, like every menu (`.nav-menu`, `.menu-items`), has the popover radius `--r-lg`; its rows keep `--r-sm`, which nests inside the 4 px padding.
- **Tokens** `--menu-bg`, `--selection`, `--elev-2`, `--r-lg`.

<a id="switch"></a>
### Switches

![Switches](ui-library/switch.png)

- **Use** for a setting that applies immediately. Use a checkbox for a choice that is applied with a form.
- **Markup** `<label class="ui-switch-row"><span>Snap to grid</span><input class="ui-switch" type="checkbox" role="switch"></label>`, or `K.switchRow(label, {checked, onChange, disabled, locked, hideLabel})`; `hideLabel` makes the label the switch's `aria-label` only, for a switch beside its visible caption (a row's meta).
- **States** off, on (`--primary` track), `disabled` (the track fades toward the field, the knob loses its lift, the caption mutes), locked (`data-locked` on the row, `K.switchRow({locked: reason})`: disabled plus a lock on the knob, with the reason as the row's tooltip and accessible description). Use locked only when something else controls the setting. The knob slides over `--motion-toggle`. With Reduced or Off, the switch changes at once.
- **In a property row** the switch has no text of its own and starts at the value column: `<div class="ui-prop-row"><span>Locked</span><label class="ui-switch-row"><input class="ui-switch" type="checkbox" role="switch" aria-label="Locked"></label></div>`. Never nest the switch's label in a label row. On touch its hit area reaches 44 px; the painted switch keeps its size.

<a id="checkbox"></a>
### Checkboxes

![Checkboxes](ui-library/checkbox.png)

- **Markup** `<label class="ui-checkbox-row"><input class="ui-checkbox" type="checkbox"><span>Label</span></label>`, or `K.checkbox(label, {checked, indeterminate})`.
- **Face** the library draws the box (not the platform widget): 14 px, `--r-md`, the field's `--input-line` border; checked and mixed fill with `--primary` and draw the tick (`--glyph-check`) or bar in `--on-primary`. The tick grows in over `--motion-fast` and appears at once with Reduced motion. Forced colours fall back to the platform checkbox. Full-cell grid checkboxes (`[data-checkbox-cells]`) keep their own face.
- **States** checked, indeterminate, `disabled` (hairline border, muted well; a checked one fades its fill), keyboard focus. The row is 44 px high on touch.
- **Beside text** laid out inline (a table cell, a sentence), a checkbox or radio centres on the cap height of the text around it, the capitals and digits it is read with, not on the x-height: `vertical-align:calc((1cap - var(--ui-check-size)) / 2)`, and where the engine lacks the `cap` unit (older WebKit), `calc(.36em - var(--ui-check-size) / 2)`, since the UI fonts' capitals are about .72em tall.
- **With a sentence** `K.checkbox(label, {detail, meta})` puts a muted detail line under the label (it wraps) and one meta, a badge or swatch, at the row's end: `label.ui-checkbox-row[data-detail] > input + .ui-option-text (label, .ui-row-detail) + meta`. The box sits on the label's line, and on the first line of a plain label that wraps.

<a id="radio"></a>
### Radio buttons

The `.ui-choice` label paints checked borders or halos around its native radio. The tinted variant also paints selection in the start and recovery choices. Use `.ui-choice-focus` when keyboard focus needs an outline around the card.

![Radio buttons](ui-library/radio.png)

- **Use** for two to five exclusive options that need a sentence each. Use a segmented control when the labels are short.
- **Markup** `<fieldset class="ui-radio-group"><label class="ui-radio-row"><input class="ui-radio" type="radio" name="side"><span>Top side</span></label>…</fieldset>`, or `K.radioGroup(options, {value, onChange})`.
- **Face** drawn with the checkbox: a 14 px circle with the field line; checked fills with `--primary` and grows an `--on-primary` dot over `--motion-fast`, at once with Reduced motion. A group with nothing chosen paints every circle empty.
- **With a sentence** an option may be `{value, label, detail, meta, disabled}`: the same shape as a checkbox with a detail.

- **Canvas choices** use `.ui-choice.ui-choice-tinted` on a native button. Markers add `.ui-choice-marker` and use `role=radio` and `aria-checked`. Touch modifiers use `data-size=touch` and `aria-pressed`. Their caller owns selection and grouping.

<a id="slider"></a>
### Sliders

![Sliders](ui-library/slider.png)

- **Use** for a continuous bounded setting such as opacity, zoom speed, section plane position, or fold sequence.
- **Markup** `<input class="ui-slider" type="range">`, or `K.slider({value, min, max, step, label, disabled, onInput, onChange})`. Bare `input[type=range]` inside adopted dialogs, popovers and `#inspector` shares the same face.
- **Face** 4 px hairline track (`--line-strong`, `--r-pill`), 14 px circular thumb (`--primary` with a 2 px `--surface` rim and `--elev-1`). 24 px desktop hit height, 44 px on touch (`--ctl-h-touch`), keyboard focus ring and `forced-colors` fallback.
- **With its value** `K.slider({output})` returns `.ui-slider-row` (with `.input`): the slider and an `<output>` of 5ch tabular figures at its end that follows it. `output` is `true` or a function that formats the number (`v => v + " %"`). The output is as wide as its widest value (the range's ends, plus 1ch), so "100 %" never overflows and the track never moves.

<a id="color-well"></a>
### Color wells

![Color wells](ui-library/color-well.png)

- **Use** to pick a custom colour directly beside a field or swatch list (such as solder mask colour, board colour, or theme tokens).
- **Markup** `<input class="ui-color-well" type="color">`, or `K.colorWell({value, label, disabled, onInput, onChange})`. Visible `input[type=color]` inside adopted dialogs, popovers and `#inspector` shares the same face; hidden anchor pickers (`aria-hidden=true` or `tabindex=-1`) are unaffected.
- **Face** 28 × 28 px (`--field-height`, stays 28 px on touch inside 44 px rows), `--field` well, `--input-line` border, `--chrome-control-radius`, 2 px inset padding, and an inner swatch framed by `--swatch-edge`.
- **No colour** `K.colorWell({empty:true})` (`data-empty`): the same well with no fill and a dashed edge, until a colour is picked.

<a id="segmented"></a>
### Segmented controls

![Segmented controls](ui-library/segmented.png)

- **Use** for two to five exclusive modes or filters.
- **Markup** `.ui-segmented[role=radiogroup]` around `button.ui-segment[role=radio]` with `aria-checked`, or around labels that wrap native radio buttons. `K.segmented(options, {value, onChange, size})` returns the group with `select(value)`, which chooses from code without `onChange`. It is one tab stop, the chosen segment; ←/→ (↑/↓ too), Home and End move the choice wherever the control sits, in a dialog, a toolbar band, a tool, a popover or a docked panel (`shell/ui/dialog.js` handles them on every document). A group of independent toggles is not a segmented control: use quiet toggle buttons.
- **States** a soft track with the chosen segment raised on it (`--segment-on`: white in a light theme, in a dark one a grey clearly lighter than the track, 1.5:1 at least), hover, disabled, keyboard focus. High contrast keeps outlined segments.
- **Status tones** individual segments may carry `data-tone="off|warning|danger"` (plus `data-strong` on `danger` for fatal/solid fill), e.g. `K.segmented([["off","Off","off"], ["warn","Warn","warning"], ["err","Error","danger"], ["fatal","Fatal",{tone:"danger",strong:true}]], {value, size:"sm"})`.
- **Motion** a pointer change slides the raised face from the old segment to the new one over `--motion-toggle` (crossfading its status colour alongside the slide), like the switch knob. `shell/ui/kit.js` adopts every `.ui-segmented`, built by the kit or in feature markup, once the kit has loaded (lazy.js prefetches it at idle); before that a change applies at once. Keyboard changes, Reduced motion, Off and high contrast change at once.
- **In a property row** the control fills the value column with equal segments, as Properties' Side does. Set `data-fill` on a standalone group for the same layout.

<a id="tabs"></a>
### Tabs

![Tabs](ui-library/tabs.png)

- **Use** to switch between views of the same object. Do not use tabs for steps in a process.
- **Markup** `.ui-tabs[role=tablist]` containing `.ui-tab[role=tab]` with `aria-selected` and a roving `tabindex`. Use `.ui-tab-wrap` when a tab has a close button. `K.tabs(items, {value, onChange})`; the returned node's `select(value)` selects a tab from code without calling `onChange`. Pass `panel` (the element that shows the selected view) to make it the `role=tabpanel`, labelled by the selected tab and named by each tab's `aria-controls`.
- **States** selected (ink and one 2 px `--accent` indicator), hover, keyboard focus.
- **Underlined** `data-underline` on `.ui-tabs` shares the existing unfilled hairline band used for result tabs and the Symbol Editor.
- **Strip** `data-strip` on `.ui-tabs` (`K.tabs(items, {strip:true})`) puts the tabs on a `--panel-head` band with a hairline under it. It is the standard tab strip (approved 2026-11-23): use it for a panel's or a dialog's view switcher. The band is 32 px (`--chrome-tab-height`), and it scrolls sideways when the tabs overflow. A feature does not paint its own band.
- **Editor strip** `.ui-editor-tab-strip` gives document, split and Dock tabs their shared alignment, height and scrolling. The `data-tab-strip` mode retains the original fills and divider for documents and split panes. A dock strip (`data-tab-strip=dock`) has one face for every dock group, docked or floating, on any side (approved 2026-12-01): the document strip's 32 px height on `--surface` with a hairline under it, its tabs `.editor-chrome-tab`. No panel or group picks another face. `.ui-document-tab` supplies the document selection and hover.
- **Closable tab** `.ui-tab-wrap` holds the `.ui-tab` (its name in `.ui-tab-label`) and its close button, `.ui-tab-close` (approved 2026-12-01). The close takes no room: a tab is its label and its padding, the same width with or without a close, and it never changes width. The close shows over the end of the label only on hover and keyboard focus, the selected tab included, so every label reads at rest; the label's end fades out under it (Safari, Xcode), and the close sits on the label's centre line. Hidden, the close takes no pointer, so a press on the tab at rest selects it. Delete on a focused tab closes it; on touch, with no hover, the selected tab shows its close. A tight tab (`data-tight`, approved 2026-12-19) is one whose close, where it is drawn, would cover the tab's centre or leave its label less room than the close itself (List, Nets and Filter at their natural width); its owner marks it once the widths are set (`dock.js`). It shows its close only when it is the selected tab under a pointer, never on touch, so a press anywhere on it selects it; Delete on the tab and Window › Panels still close it. Dock tabs use it. Document and split-pane tabs keep their own settled close inside a wider tab (`.document-tab-close`).
- **Counted overflow button** `.ui-icon-button.ui-overflow-button` (`K.overflowButton(count, {run})`, approved 2026-12-01) is the » icon (`#i-chevrons`) and how many tabs a strip has no room for. It opens their list through the shared dropdown; choosing one brings it to the front. A dock strip short of room first shrinks its tabs (labels end in an ellipsis and show their full name as a tooltip) down to about eight characters of the tab's font plus its padding (about 80 px, `--dock-tab-min` in `dock.css`), or a tab's own width if less; only then do the last tabs leave for this button, which sits before the strip's ⋯ (the group's panels). The selected tab never leaves the strip.
- **Overflowing editor strip** A document or split-pane strip with more tabs than fit says so ([`shell/ui/tab-overflow.js`](../app/shell/ui/tab-overflow.js), `WaffleTabOverflow.watch(strip)`; the editor's strips are watched for you). Each side with tabs beyond it fades (`data-overflow="start|end"`), and a ⋯ icon button after the tabs (`.ui-tab-overflow`, shown only while the strip overflows) lists every tab, the shown one ticked, through the shared dropdown menu. The selected tab scrolls whole into view whenever the selection moves to it, and a mouse wheel turned over the strip scrolls it sideways. Controls that end a strip which is not itself the tablist (a split pane's split and close buttons) go in `.ui-tab-strip-end`, which stays in view while the tabs scroll; the ⋯ goes first there. Dock tab strips shrink their tabs, then hand the rest to the counted overflow button (`dock.js`, below).
- **Boxed** `data-boxed` keeps the settled compact tab face in existing editable grids such as Bill of Materials and Constraint Manager. It uses the same tab controls and keys.

<a id="chip"></a>
### Chips

![Chips](ui-library/chip.png)

- **Use** for filter toggles, scope tokens and selected values in a query or picker.
- **Markup** toggle: `<button class="ui-chip" aria-pressed="false">Wires</button>`. Token: `<span class="ui-chip"><span class="ui-chip-label">net:GND</span><button class="ui-chip-remove" aria-label="Remove net:GND">×</button></span>`. Group: `.ui-chips`. `K.chip(label, {pressed, onToggle, onRemove, invalid})`.
- **States** off (hairline `--line`, `--muted` text), on (`--raised` fill, no border, ink), hover (mouse and pen, soft fill for either toggle state), `disabled`, `data-invalid` (`--error`), keyboard focus (2 px accent outline). On touch the hit area grows by 2 px on each side.
- **Size** `--chrome-pill-height` (22 px), `--chrome-control-radius`, `--fs-11`, `--fw-medium`.
- **Don't** use pill chips, accent fills or tinted chips. A status label is a badge, not a chip.

<a id="badge"></a>
### Badges, counts and dots

![Badges](ui-library/badge.png)

- **Use** a badge for a state label (Draft, Stale, Offline), a count beside a label or tab, and a dot for a live or connection state beside text.
- **Markup** `<span class="ui-badge" data-tone="warning">Stale</span>`, `<span class="ui-count">12</span>` (`data-tone="danger" data-strong` gives the solid red count), `<span class="ui-dot" data-tone="success" data-pulse>` (`data-pulse` adds a still halo for a live state; `data-size="sm"` is the compact 6 px status-bar dot; `data-tone="insight"` is the Design Insights violet for hint-tier problems). `K.badge(text, tone)`, `K.count(n, {tone, strong})`, `K.dot(tone, {pulse, size, label})`.
- **Tokens** status ink on its tint (`--success` on `--tint-success`, and so on), `--r-pill`, `--fs-11` (`--fs-10` for counts).
- **Outline** `.ui-badge[data-outline]` is the compact outline label for fabrication profiles. In a selected row it follows the row's selection ink, and filled `.ui-badge` and non-strong `.ui-count` pills switch to a transparent, selection-ink outlined face so they stay readable over `--selection`.
- **In a property row** a badge is as wide as its word, at the start of the value column.
- **Don't** use a badge as a button, nor beside a control that says the same.

<a id="avatar"></a>
### Avatars

![Avatars](ui-library/avatar.png)

- **Use** for a person's initials in collaboration presence and for an extension's monogram. An avatar is an identity, not a status: use a badge or a dot for state.
- **Markup** `<span class="ui-avatar" data-hue="2" role="img" aria-label="Ada has this open">A</span>`, or `K.avatar(text, {hue, size, shape, state, label})`. `data-hue` 0–4 gives ink on its tint (accent, info, success, insight, danger); pick it from a stable hash of the person's or extension's id. Without a hue the avatar is neutral (`--raised`).
- **Sizes** 24 px by default, `data-size=sm` 14 px (beside a document row), `data-size=lg` 32 px (an extension card). Round with a hairline `--line-strong` ring; `data-shape=square` is a monogram with `--r-md` corners and no ring.
- **States** `data-state=active` rings it in its own ink (editing), `away` softens it to a dashed ring without fill (viewing, keeps full text contrast), `stale` fades and strikes it (a lock left behind).
- **Tokens** `--raised`, `--line-strong`, `--tint-*`, `--r-pill`, `--r-md`, `--fw-semibold`.

<a id="overlay-label"></a>
### Overlay labels

![Overlay labels](ui-library/overlay-label.png)

- **Use** for a short label drawn over artwork, such as a template's layer count on its thumbnail.
- **Markup** `<span class="ui-overlay-label">4L + flex</span>` inside the positioned artwork box, or `K.overlayLabel(text)`. It sits 6 px in from the artwork's end corner, on the solid floating surface `--overlay` so it reads over any drawing, and it ignores the pointer.
- **Tokens** `--overlay`, `--ink`, `--r-pill`, `--fs-11`, `--fw-semibold`.
- **Don't** use it for a status; a state on a list row is a badge. An artwork close button uses the same solid face through `.ui-close[data-fill=overlay]`.

<a id="search"></a>
### Search fields

![Search fields](ui-library/search.png)

- **Use** to filter a list or to find text in a panel. The command palette has its own larger search bar.
- **Markup** `.ui-search` containing `svg.icon` (search), `input.ui-field[type=search]`, `.ui-search-count` and a `.ui-icon-button.ui-search-clear`. Build one with `K.search({placeholder, label, value, count, onInput})`. To build the shell before the kit loads, use `WaffleUI.searchField(input, {cls, type, accessory})`. To upgrade an input that is already in static markup, use `K.adoptSearch(input, {label, count, onInput})`. It wraps the input in place, or keeps its `.ui-search` parent, and adds the magnifier, the clear button and the count. Both return the wrapper, with `.input` and `.setCount(text)`. An empty text hides the count. Escape clears the field first, then closes its surface.
- **Glyph** the magnifier's ink is centred in its 16 px box, so it sits on the cap-height centre of the field's text.
- **States** empty (no clear button), with text, match count (`aria-live`; the query never runs under it), no matches. Show the no-match message as an empty state in the list. Put a count wherever results are counted, such as "12 of 40" or "3". The count goes in the field, never in the panel heading: put a static `span.ui-search-count` in the `.ui-search` markup and set it with `.setCount` once the kit has adopted the field (Nets, Navigator and Signals do this).

<a id="keycap"></a>
### Keycaps and shortcuts

![Keycaps](ui-library/keycap.png)

- **Markup** `WaffleShortcut.render(binding, {variant:"keycap"|"inline"|"inline-keycap"})`. Take the binding from the keyboard map. Do not type it out. The Mac shows "esc", ⌘ and ⇧ glyphs, and other platforms show words. The style check rejects raw keycap markup.
- **Where** keycaps for a key on its own, a sequence (`"Mod+K Mod+S"`, one keycap per key) and command palette rows; inline (muted, no caps) at the end of menu rows and in tooltips (`data-tooltip-shortcut`); inline keycaps in running prose. The gallery shows each.
- **Size** a cap is 20 px high (`--keycap-size`; inline keycaps 16 px). A cap with one glyph (P, W, ⌘, ⏎, 1) is an exact square of that size whatever the glyph's width (the renderer marks it `data-single`), so end-aligned shortcuts form one column (approved 2026-12-01). Longer keys (esc, F10, Space) keep their side padding. Every cap is 4 px from the next, within a chord (⌃W) and between the steps of a sequence of single keys (P, then W), so those shortcuts have one width and line up (approved 2026-12-01). A sequence that contains a chord (⌘K, then ⌘S) keeps 8 px between its steps so it never reads as one chord. Caps use tabular figures. A surface that needs smaller caps sets `--ui-keycap-size` on the `.ui-shortcut`, not the cap's width. `tests/editor/browser-shortcut-labels.js` checks the squares and the palette's columns.
- **Shortcut editor** (Preferences › Keyboard Shortcuts) a binding is `.ui-chip.ui-shortcut-chip` holding a `button.ui-shortcut-edit` with the inline shortcut, then `.ui-chip-remove`. A conflict sets `data-invalid=true` on the chip (error border and ink) and puts the reason in the key button's title and accessible description. While recording, `.ui-shortcut-recorder` shows the keys so far and how to finish or cancel. A command with no key shows `.ui-shortcut-none` "Not set". Add and reset are small icon buttons (`plus`, `undo`), never text glyphs.

<a id="section"></a>
### Section headers

![Section headers](ui-library/section.png)

- **Use** to group content in panels, inspectors, dialogs and settings.
- **Markup** `<section class="ui-section"><div class="ui-section-head"><h3 class="ui-section-title">Net Classes</h3><div class="ui-section-actions">…</div></div>…</section>`, optional `.ui-section-note`. `K.section(title, {count, actions, note, quiet, collapsible, open, foot}, ...content)`. Pass a number or a `K.count` node for the count after the heading. `data-quiet` removes the hairline when a property list follows.
- **Actions** an action on the whole section (Add, Clear, Copy all) is a quiet small button on its heading row. `foot` takes the actions on the selected rows of the list or table above: small buttons in `.ui-section-foot`, 8 px under it, start-aligned.
- **Collapsible** `collapsible:true` (closed with `open:false`) draws `details.ui-section > summary.ui-section-head` with the library's disclosure chevron, never the native marker; a closed section has no hairline. The section and its toggle take their accessible names from the heading, excluding the actions.
- **Bleed** `data-bleed` on the head draws the full-width divider of a docked panel. It reaches the panel's edges through the panel's side padding, `--ui-panel-pad` (8 px unless the panel sets it; Properties sets 12 px).
- **Tokens** `--fw-semibold`, `--fs-12`, `--head-ink`, `--line`.
- **Don't** put the section in a bordered card, and don't put its actions in a separate row.

<a id="prop-row"></a>
### Property rows

![Property rows](ui-library/prop-row.png)

- **Use** for a caption and a value or control in Properties, inspectors and compact settings.
- **Markup** the markup is the contract, so an eager module writes it directly:
  - a field or select: `<label class="ui-prop-row"><span>Width</span><input class="ui-field"></label>`; the row is the field's label, so a press on the caption focuses the field.
  - a number with its unit: `<label class="ui-prop-row"><span>Width</span><span class="ui-field-measure"><input class="ui-field"><span class="ui-field-unit">mm</span></span></label>`.
  - read-only text: `<div class="ui-prop-row" title="SOT-23-5"><span>Package</span><span class="ui-prop-value ui-selectable">SOT-23-5</span></div>`.
  - a switch: `<div class="ui-prop-row"><span>Locked</span><label class="ui-switch-row"><input class="ui-switch" type="checkbox" role="switch" aria-label="Locked"></label></div>`.
  - a segmented control: `<div class="ui-prop-row"><span>Side</span><div class="ui-segmented" role="group" aria-label="Side">…</div></div>`.

  An error uses `.ui-prop-error`; one sentence about one field is `.ui-prop-help` in the same slot, under the field (an error replaces it). Help and error start on the value's text edge, whatever the value is: a field, read-only text or a headline. They work the same under a stacked value (`data-stacked`), and after a field with no caption (R21: a dialog that asks for one value), as a sibling after the field. `K.propRow(caption, control|text, {error, help, stacked, clip, top, headline, code})` builds the same rows; `WaffleNavCommon.appendPropertyRow`, `appendSwitchRow` and `measure` build them in eager code. In `data-stacked` rows the caption sits above the value.
- **Value column** Set `data-label-width="96"`, `"120"` or `"160"` on a tab surface to share a dialog’s caption widths. By default the caption takes `--ui-prop-label` (42 % by default; the docked Properties sets `min(84px, 42%)`: 84 px from a 224 px dock, narrower below it, so every row's value starts on the same line at any dock width. There a caption that does not fit ends in an ellipsis, its full text in its tooltip). Every control and read-only value starts on that column. Text fields, selects, textareas, numbers and segmented controls fill it, so their end edges line up too; a switch keeps its natural width. Read-only text wraps, which suits a sentence such as a reason. A caption beside a `K.checkbox` toggles the box, even when the input has an explicit accessible name. A row whose value is a short name or number sets `data-clip` (`K.propRow(caption, text, {clip: true})`; `appendPropertyRow` sets it) to keep it on one line.
- **States** read-only text (regular weight, inset to line up with the text inside fields; with `data-clip`, one line ending in an ellipsis, the full text as the row's tooltip), editable, a number with its unit inside the box (the focus ring, `aria-invalid` and `data-edit-rejected` borders, and the disabled and read-only faces are on the box), invalid (with its message under the value), and a switch at the start of the value column. Every row is as tall as a field row (28 px plus 2 px above and below), so read-only text keeps the same rhythm as editable values. Rows are 44 px high on touch; a field stays 28 px and a switch's hit area reaches 44 px.
- **Value faces** `headline` (`.ui-prop-value[data-headline]`) is a 20 px semibold result with no fill; `code` (`[data-code]`) is a read-only code value in 11 px mono.
- **Alignment** a value that stacks several lines and starts with a field (a field over a checkbox, a field over a select) sets `data-top` (`top:true`): the caption sits on that field's centre line. Otherwise the caption is centred by its cap height when the value is a single-line control: a field, a select, a number with its unit, a segmented control, a switch, or a group of fields ([Field text alignment](design-system.md)). Beside anything else (read-only text, code, badges, a textarea, a list box) it shares the value's first baseline, so it stays on the value's first line.
- The PCB and schematic Properties panel (`#inspector`) uses `.ui-prop-row` for every object's rows, with 12 px side padding.

<a id="settings-row"></a>
### Settings rows

![Settings rows](ui-library/settings-row.png)

- **Use** in settings dialogs and windows (Preferences, Project Options, Symbol Styles, AI Integration) where each row carries a caption, optional help sentence, and a trailing control separated by hairlines rather than boxes.
- **Markup** `<section class="ui-settings-group"><div class="ui-settings-group-head"><h3 class="ui-settings-group-title">Heading</h3><div class="ui-section-actions">…</div></div><div class="ui-settings-row" data-modified><label class="ui-settings-label">Caption</label><span class="ui-settings-help">Help text.</span><div class="ui-settings-control">…</div><button class="ui-button ui-settings-reset" data-variant="quiet" data-size="sm">Reset</button></div></section>`, or `K.settingGroup(title, {actions, note}, ...rows)` and `K.settingRow(caption, control, {id, help, modified, onReset, badge, fit, depends, stack})`.
- **States** `data-modified` shows a 6 px `--accent` dot in the start gutter and reveals `.ui-settings-reset` on row hover or focus. `data-note` spans a full-width reference row without a trailing control column.
- **Slots** `actions` puts quiet small buttons on the group's heading row. `badge` (`[text, tone]`) is a state badge after the caption. The control column fits a lone switch, checkbox or button (`data-fit`, set by the builder; `fit:true` for any other control). `depends` (`data-depends`) indents a row that applies only when the row above is on, with no hairline between them. `stack` (`data-stack`) puts a field and its button (`control: [field, button]`) under each other, the button at the end.
- **Preferences pages** have a 16 px page title, 13 px group titles, and their one page action, Restore defaults…, as a quiet small button at the end of the title row. The current page in the sidebar takes the pale selection fill, as every list does.
- **Tokens** `--ui-settings-control-width` (240 px default), `--ui-settings-gap`, `--ui-settings-title-size`, `--line`, `--accent`, `--accent-text`.

<a id="row"></a>
### List and tree rows

![Rows](ui-library/row.png)

- **Use** for every list of documents, results, links, history entries, windows, saved views, macros and similar items.
- **Markup** `.ui-row` (grid: `.ui-row-icon`, `.ui-row-text` > `.ui-row-title` + `.ui-row-detail`, `.ui-row-meta`, `.ui-row-actions[data-reveal]`). A tree row adds `.ui-tree-row`, a leading `.ui-disclosure`, `aria-expanded` and `--ui-depth`; one whose lead is wider than a 16 px icon gives the width in `--ui-row-lead`. Put rows in `.ui-list[role=listbox|tree]`. `K.row({title, detail, icon, meta, actions, selected, current, depth, expanded, state, run})`, `K.list(rows, {role})`. Pass an icon name or an element (such as `.ui-row-icons` with dense 14 px icons and `data-absent` for missing geometry) for `icon`; a glyph is 16 px, anything else (a dot, a thumbnail, a keycap) keeps its size. `lead` puts a checkbox or a status dot in the icon's place, at its own size: `K.row({title, lead:checkbox})`. The icon's place is 16 px square for a glyph or a feature's own mark (a step number); the library's parts with a size of their own keep it there (a dot, a thumbnail, a keycap). Check rows (`checked`) wrap the title and detail. Other rows ellipsise both. Set `data-wrap` on a list to wrap its row titles. `aria-disabled=true` on a table row or a property row dims its text and fields (0.45) without hiding them: an ignored column, an excluded part.
- **States** hover (mouse and pen), `aria-selected`/`aria-current`/`aria-pressed` (selection fill; `aria-current` in any of its values, `true`, `step` or `page`), `aria-checked=true` for a radio-like choice (`role=radio` rows in a `role=radiogroup` list, `K.row({checked})`; selection fill), `disabled`, `data-state="broken"` (error ink, struck through: what the row points at is gone, such as a deleted view or a command this build does not have. It never means a failure: a row that failed, or needs a repair, keeps plain text with a red dot, `K.dot("danger")`, as its icon or a badge as its meta), `data-state="pending"` (muted, with a spinner as its meta), and actions that appear on the selected row, on hover and on focus, and always on touch. Rows are 24 px high, and 36 px on touch.
- **Columns** a list built by `K.list` (`data-columns`) lends its columns to its rows (`grid-template-columns:subgrid`), so meta and actions line up from row to row, whether or not a row has actions: text meta and badges end on one line. With no actions in any row there is no actions column, so the meta ends on the trailing edge. In it, a row with nothing before its text (no icon, box or handle) starts the text on the row's 8 px inset, under a section head's text. A reorderable `K.list` shares all its columns, the handle's included, with the rows' own 6 px gaps, so each title stays where its row puts it and only the meta lines up. A tree `K.list` shares its meta and action columns and keeps its depth: the disclosure, icon and text sit where a tree row puts them (8 px plus 16 px a level). A list a feature builds by hand keeps its own layout.
- **Keys** a `K.list` of choices (role `listbox`, the default, or `radiogroup`) is one tab stop: the selected or checked row, else the first; only that row's actions take Tab, and leaving the list puts the stop back on the selected row. Rows added or removed later join the order on the next microtask (focus a new row after an `await`, or let the list's keys do it). A `list`, a `tree` and a `group` keep their own keys.

  | Key | radiogroup | listbox | listbox with `onSelect` (picker) | listbox with `multi` |
  |---|---|---|---|---|
  | ↑ / ↓ | choose the next row (wraps), by its click | move the focus | move the focus | select that row alone |
  | Home / End | choose the first or last | focus the first or last | focus the first or last | select the first or last alone |
  | Shift+↑ / ↓, Home, End | — | — | — | extend from the anchor |
  | Ctrl or ⌘+↑ / ↓ | — | — | — | move the focus only |
  | Space | choose the focused row | click the row | pick the row | toggle the row |
  | Enter | — (the dialog's) | click the row | pick the row | — |
  | Ctrl or ⌘+A | — | — | — | select all |
  | Click | check the row | the row's own | pick the row | the row alone; Shift: the range; Ctrl or ⌘: toggle |

  A pick moves `aria-selected` to the row and runs `onSelect(row)`; with `multi` (`aria-multiselectable`, as a native `<select multiple>`), `onSelect(rows)` gets the selected rows after each change. A radiogroup's choice clicks the row, so its `run` or `press` fires as a click's. The keys are read on the document after the list's and the rows' own handlers, so a feature that handles a key itself (it calls `preventDefault`) keeps it and the two never both step. A list the caller makes focusable itself (an active-descendant list) and a reorderable list keep their own keys. A row being named keeps its keys in its field; keys on a row's own controls are theirs; the context-menu key still opens a row's menu. With `followFocus:true`, the arrows, Home and End choose the row they reach. Use this for a single selection that drives a detail view. Pass the search input as `search` so ArrowDown enters the list and typing on a row returns to the input with the typed character. Space still picks.
- **Context menu** `K.row({menu})` opens the row's commands on a right-click, a touch hold, the menu key and Shift+F10 (see [Menus](#menu)).
- **Pressable rows** `K.row({run, press:true})` (`data-press`) is a row that runs a command (Open the board): its title is in the accent text ink, with the row's hover fill. Rows that show information stay in ink.
- **Fixed height** `K.list(rows, {fixed:true})` (`data-fixed`) is a picker's list: eight rows high, scrolling inside a plain dialog's body; its rows keep their own height.
- **In a dialog or popover** lists are flush: a row reaches 8 px past the text edge, so its text sits on the text edge (see [Dialogs](#dialog)).
- **Tokens** `--chrome-row-height`, `--hover`, `--selection`, `--selection-ink`, `--chrome-control-radius`.
- **Flush lists** use `.ui-list[data-layout=flush]` for full-width rows whose metadata or graph needs a feature-defined layout. The default row is a flex line. The library draws the selection and hover and gives a focusable list its inset focus outline.
- **Illustrated rows** use `.ui-card-row` inside a flush list. `data-select-on-focus` keeps the border on the chosen card and draws the selection fill only when the list has focus, as in the Clipboard panel and picker.
- The Projects tree shares selection and hover with list rows. Its `.ui-project-row` keeps the settled document, disclosure and collaboration columns.
- **Stacked lists** use `.ui-list[data-layout=stacked]` with `.ui-row-subtitle` for the second line. Existing compact lists may set `--ui-row-pad`, `--ui-row-hover`, `--ui-row-marker` and `--ui-row-selected-meta`. Use `data-row-focus` for an inset ring on individually focusable rows.
- A framed native disclosure uses `.ui-disclosure-card` on its summary. It shares the inset card outline with a 44 px native hit target.
- A disclosure in a flex heading uses `.ui-disclosure-marker` on the native summary or on the toggle button with `aria-expanded`. It uses the same chevron as tree rows.
- **Do** keep the selection and focus on stable IDs when a list refreshes. Page long lists through `WaffleWindowedTable` or a "Show more" row.

<a id="table"></a>
### Tables

![Tables](ui-library/table.png)

- **Use** `.ui-table` for a read-only list with columns. The editable grids, such as Bill of Materials and Constraint Manager, share [`shell/ui/spreadsheet.css`](../app/shell/ui/spreadsheet.css) (`.ui-sheet-body`, `.ui-sheet-wrap`, `.ui-sheet-grid`, `.ui-sheet-sort`, `.ui-sheet-resize`, `.ui-sheet-filter`) under `.ui-dialog[data-grid]`, and the toolbar band over them, `.ui-sheet-toolbar` (components.css, as a dialog's toolbar). Every such grid has the same density in every host: 23 px rows (36 px on touch), a 27 px head of sorting buttons that fill it, text 8 px inside its cell, numbers on the right in the head and the cells; it fills a dialog's body from edge to edge. A feature sets widths and what a cell shows, never these. For narrow pin or pad columns, `data-tight` on the table keeps the outer edges and gives interior cells 2 px of side padding. Use the 28 px `.ui-field` in dialog cells. A field with a unit reserves space for its number and suffix. Tables with inline pin editors use `.ui-sheet-fields`: a cell field fills its cell from side to side, and its text starts on its column's head (a `data-tight` table keeps the field's own inset). A text field takes its column's width (its header, or a minimum the feature sets for a short value column such as the pin table's Len) and scrolls longer text inside itself; a select's widest option is its column's minimum, so it shows whichever option is chosen. In a fixed `.ui-sheet-grid` the header sets every width. Add `data-checkbox-cells` when checkboxes occupy the full cell. Large tables use `WaffleWindowedTable`.
- **Accessible name** `K.section`, dialogs, popovers and tools name tables from the visible heading when building their content. An inner heading, a native caption or an explicit label takes precedence. For tables rebuilt separately, use `WaffleUI.labelBy(heading, table)` with the current heading or tab.
- **Cell editor** an active `.ui-field[data-grid-editing]` fills its cell and draws the focus border. The grid owns the editing and commit policy.
- **Severity editing** Put `data-severity="none|warning|error|fatal"` on a matrix button with `.ui-severity-cell` or a legend swatch with `.ui-severity-swatch`. Use status-toned [segmented controls](#segmented) for rule severity choices, and name the severity in each control's accessible label.
- **Analysis results** Use `K.analysisTable(columns, rows, renderRow, {wrapClass, tableClass, labelledBy, empty, emptyClass})` for scoped headers and a full-width empty state. Pass the heading or tab element as `labelledBy` for a table rebuilt on its own. Keep result limits and row actions in the caller.
- **Caption column** `table.ui-table[data-caption]`: a change or members table whose first column is a caption (muted, like a property row's) puts its second column's text on the dialog's caption line, where a property row's value text stands, so facts, fields and table values line up.
- **Markup** `<table class="ui-table">`. The sticky `thead th` uses `--panel-head`, muted `--fs-11` and `--fw-medium`. Use `td.is-number` for numbers, `tr[aria-selected=true]` for a selected row, `td[data-state=error]` (an error bar at the start of the cell) and `td[data-state=stale]`.
- **Rows** (settled 2026-12-19) in a dialog, a popover or a tool the header and a text row are 28 px, and a row that holds a field, select or stepper is 36 px (the field is 28 px, 4 px inside the row), the hairline included, on whole pixels; every row of a table is as tall as the others unless it holds something taller than a field. A checkbox, badges, keycaps, row actions and small buttons fit a 28 px row. A table whose rows are a title over a real detail line puts K.row's `.ui-row-text` (`.ui-row-title`, `.ui-row-detail`) in the cell and has 36 px rows. Each cell's text is centred on its row by its capitals (E5), a cell of controls by its controls' boxes. On touch in library frames the header stays 28 px, body rows are 36 px and a row containing a field, select or stepper is 44 px. A table in a dock panel or the Inspector keeps its compact rows.
- **One line** a cell never wraps: long text ends in an ellipsis and the cut-text tooltip shows all of it (a cell's own `title` wins). A feature stylesheet sets column widths only, never row height, padding, wrapping, line height or alignment: fixed widths with `table-layout:fixed`, or a column that takes the rest of the row and cuts its text (`inline-size:100%;max-inline-size:0` on its cells), so a table fits its dialog without scrolling sideways. Where the other columns alone are wider than a narrow window, that column also has a floor, `min-inline-size:160px`: the table scrolls there anyway, and without the floor the column shrinks to a few letters.
- **Row actions** a cell's `.ui-row-actions[data-reveal]` follows the list row's rule: small, shown on the selected row, on hover and on keyboard focus (Tab reaches them), always on touch.
- **Do** attach an error to the affected cell and keep the authored value visible.

<a id="toolbar"></a>
### Toolbars

![Toolbar](ui-library/toolbar.png)

- **Markup** `.ui-toolbar[role=toolbar]` with icon buttons, quiet buttons, `.ui-toolbar-sep`, `.ui-toolbar-spacer` and a search field. `K.toolbar(items)`, where `"|"` is a separator and `"->"` is a spacer. Buttons keep their width and one line, here and in a dialog's toolbar band (`.ui-sheet-toolbar`); fields and the search give way first. A band checkbox with a detail takes the remaining width and wraps, and a band too narrow for its controls takes a second line (4 px apart). A dock panel's toolbar stays one line; the Views panel's scrolls sideways in a dock too narrow for it.
- **A row of actions in a body** (start-aligned small buttons that belong to neither a section head nor selected rows) is a `K.toolbar`: `K.toolbar([K.button("Add pad", {size:"sm"}), K.button("Renumber", {size:"sm"})], {label:"Pads"})`. In a builder dialog's body, a popover or a tool's content it is not a bar: its first button's box starts on the content edge.
- **Captioned field** `K.toolbarField(caption, field)` (`label.ui-toolbar-field`): a muted caption before its field, for a field that belongs to the whole surface.
- **Wrapping** `K.toolbar(items, {wrap:true})` (`data-wrap`) lets the items flow onto further lines, 4 px apart, where the row is too narrow, and stays one line wherever it fits. A quiet button at the start of a new line keeps its text on the leading edge. Use it for a controls row in a dialog or a Preferences page that must fit a 390 px window (Preferences › Toolbars, the table editor's cell toolbar); a canvas or panel toolbar stays one line.
- **Note formatting** `K.toolbar(items, {floating:"editing"})` uses the editing palette face. The text editor positions its palette next to the note. Formatting selects use `K.select(options, {native:true})`.
- **Compact actions** `.ui-toolbar-actions` shares the 20 px action face: the small soft-fill button (`--button-face`, `--chrome-control-radius`, medium weight) for buttons and native menu summaries. Use `data-feature-actions` when the first of several actions needs the outlined emphasis.
- **Table header** use `.ui-toolbar[data-table]` for the compact panel title and controls. `.ui-compact-field` (20 px also inside a dialog) is the 20 px field for the Nets and PCB List headers: the control radius, a 6 px text inset and, on a select, the library chevron. The shorter search uses `.ui-search[data-size=compact]`.
- **Layer controls** `.ui-layer-action` uses the menu button’s `aria-expanded` or the layer’s `aria-pressed` to draw the state. A non-copper drawing layer uses `aria-current` for the inset mark.
- The canvas Active Bar (`.active-bar .tool`) is a settled surface with its own 28 px tools. Do not copy it into panels. Its buttons are customisable (`app/shell/workbench/bars.js`): a command without an icon, and an extension button without one, shows its short title (`.tool-text`, approved 2026-11-27): the same 28 px tool with its height, radius, hover, pressed and focus states, widened with `--s-8` padding, `--fs-12` type on one line, at most four tool widths with an ellipsis, and the full name in the tooltip. Tools that do not fit move into a "⋯" flyout.
- **Floating** (proposed component, 2026-11-23) `data-floating` (`K.toolbar(items, {floating:true})`) lifts the toolbar onto `--overlay` with `--elev-2` and `--r-lg`, for the presentation bar over the canvas. `data-idle` fades it out over `--motion-base` (no slide under Reduced motion) until the pointer moves, a key is pressed or focus enters it. `.ui-toolbar-title` holds one line of title text. Use it only for a mode the user started, never for chrome that appears on its own.

<a id="menu"></a>
### Menus

![Menus](ui-library/menu.png)

- **A row's context menu** `K.row({title, menu})` gives a row the panel context menu: a right-click or a touch hold opens it at the pointer, the menu key or Shift+F10 under the row, headed by the row's title, and Escape or a command returns the focus to the row (a row that is not focusable takes `tabindex=-1` for it). `menu` is the entries (as for `dropdown`) or a function that returns them, read when the menu opens. A menu or submenu with no enabled entry still takes the focus (the menu itself), so Escape closes that menu and only that menu. An entry's `title` (in `popup`, `dropdown`, `actionMenu` and `K.menuButton`) is its tooltip, shown on hover and on keyboard focus, and its description, unless it only repeats the label (then there is neither). Only a menu entry shows a tooltip beside its whole label this way (`data-tooltip-describe`, which context-menu.js sets; it does nothing elsewhere): `{label:"Report (HTML)", title:"Every change with its before and after.", run}`. A list's item commands (Rename…, Duplicate, Delete) live there, not as glyphs on the row: `K.row({title:"Low cost", meta:"5 fitted", menu:() => [{label:"Rename…", run:rename}, {label:"Duplicate", run:duplicate}, "-", {label:"Delete", run:remove}]})`. A menu looks the same wherever it opens: inside a dialog, popover or tool its items take no button face of their own, only the active item's highlight.
- **Labelled menu button** `K.menuButton(label, commands)`: a quiet small button with a down chevron, the one sign of a menu. Every labelled button that opens a menu is one, so its label has no ellipsis. An icon button that opens a menu (⋯, +) carries no sign.
- **Use** `WaffleContextMenu.popup(ctx, entries, heading, x, y, focus, {pointer})` for a panel's context menu. `ctx` is `{host}`, `heading` names the menu, and Escape or a command returns focus to `focus`. Pass `{pointer:true}` when a right-click or touch hold opened the menu at the pointer: it then starts 2 px up and left, so the pointer lands inside it. A keyboard menu (Shift+F10, the menu key) passes the element's corner and no `pointer`, so it sits flush. Use `WaffleContextMenu.dropdown(button, entries)` or `WaffleNavCommon.actionMenu(trigger, commands)` for a "⋯" or "Options…" button.
- **Entries** are `{label, run, enabled, checked, radio, action}`, enabled unless `enabled:false`. Use `checked` for an on/off command. It exposes `menuitemcheckbox` and the current state, as in Comments → Show pins on the canvas. A submenu is `{sub:label, items}` and `"-"` is a separator. A command without `run` dispatches its `action`, and its keycap comes from that action's binding in the keymap. The menu bar uses `.work-menu > .menu-items`.
- **Header triggers** `.ui-chrome-action[data-hover=raised]` shares the menu bar hover and open faces. A button-only export list uses `.ui-menu-buttons`. Use `.ui-menu-picks` for browsable native command buttons with a preview selection. A native group disclosure can use `.ui-chrome-action-compact` for its radius and `data-fill="soft"` for the group header.
- **Selection face** the library styles the active choice in a menu bar or context menu. A menu with custom placement uses `.ui-menu-item` for the same highlight; the Quick Search Actions menu (⌘K), which lives in its dialog, uses the menu row `.nav-menu-item`.
- **States** hover and keyboard (selection fill), disabled (faint), checked (✓), submenu (›). Shortcuts sit at the end and are drawn by `WaffleShortcut`.
- **One active item** a menu has one highlighted row. While focus is in a `[role=menu]` (a key opened it, or arrows moved in it), a mouse or pen moving over an enabled `[role^=menuitem]` moves focus to it (`shell/ui/dialog.js`, for every menu), and hover lights only the focused row; a menu that does not hold focus (opened by the mouse) lights the row under the pointer. A pick list (`.ui-menu-picks`) likewise lights only its chosen row while one is chosen. Give a new menu `role=menu` and `role=menuitem` rows in the library row classes and it follows the rule; do not add a hover face of its own.
- **Don't** let the web view's own context menu appear. `workbench.js` cancels it.

<a id="popover"></a>
### Popovers, tooltips and hover cards

![Popovers](ui-library/popover.png)

- **Tooltips** set `title` or `data-tooltip`, with `data-tooltip-shortcut` for a key. The tooltip does not appear while the control's own label is fully visible. Text the library cuts short with an ellipsis (a control's label, a row's title or detail, the window's status message, a status line, a property row's caption or value, a table cell, a section title, a stat's label or value, a panel's hint, a command's name in the shortcut reference, a closed select's value) shows its full text as the tooltip when it has no tooltip of its own, on hover and keyboard focus (`tooltip.js`); a tooltip of its own always wins, so do not give a control whose text can be cut one that only says what the control is for (that is its accessible name). Keyboard focus includes the active row of a list that keeps the focus itself (`aria-activedescendant`): the tooltip follows that row, also when the key scrolls it into view, and waits while the key is held. The last input decides: a key that moves to a row whose text fits leaves no tooltip, and what a key brings under a resting pointer shows its tooltip when the pointer moves. A key that stands in a sentence is part of the text; the shortcut at the end of a menu entry or button is not. On touch, a hold shows cut text only on dock tabs, a dialog's status line, property rows and hosts marked `data-cut-tooltip-hold` (Library rows, Constraint Manager cells, channel override rows); elsewhere a hold belongs to the surface. A surface that has no hover pop-ups sets `data-no-cut-tooltip` on its root, which keeps the cut text in it and its descendants quiet (Messages, Board Revisions, Pour Manager, the library source dialogs, Timeline confirmations, collaborator faces, BOM hint strips). Do not add a tooltip that only repeats the text. Tooltips, hover cards and problem cards share the popover radius, `--r-lg`.
- **Hover cards** (canvas objects) are `WaffleTooltip` cards. They are small, they never block the object under the pointer, they close when the camera moves and they never appear on touch.
- **Problem cards** (problem markers on sheets and boards, `app/problem-hover.js`) are the same `.ui-tooltip.is-card` face with a heading (`.ui-tooltip-head`: a severity `.ui-dot`, the title in `strong`, the severity in `.ui-tooltip-meta`), a detail line, a short `.ui-tooltip-list` for a marker that stands for several problems (`data-wide` lets it grow to 380 px; each row keeps its title and `.ui-tooltip-value` whole on line 1 and wraps the rest to two lines at most), and `.ui-tooltip-actions` with small quiet buttons. `data-interactive` lets the pointer reach the buttons; the card still never takes the focus. They show after a 350 ms rest, sit beside the marker and its objects (never over them) and close on pointer leave, camera change, Escape, a press elsewhere, an edit, and during drags, routes and placement. On touch a tap on a marker shows the card.
- **Popovers** are `.ui-popover`, a small floating form anchored to a button with `--overlay`, `--r-lg` and `--elev-2`. Close it with Escape and with a click outside it. Build one with `K.popover({title, badge, body, headActions, actions, footStart, status, table, labelWidth, onClose})` (`labelWidth`, 96, 120 or 160, is its property rows' caption column, as in a dialog; a tool takes the same `labelWidth` in `openTool`): every popover has the same head, its title and × (`.ui-section-head.ui-popover-head`; the × and Escape run `onClose`; without one they remove the popover and give the focus back to its opener), so there is one way out of every popover. The head keeps its place when the popover is short and scrolls. It is 340 px wide at most, inset 8 px above and 12 px at the sides and foot; `table:true` lets a popover whose body is a table grow to 480 px (anything wider is a dialog). Pass a `K.badge` node as `badge` to show state after the title. A popover that commits ends in the footer groups 12 px under its body, utilities (`footStart`, an array of nodes) and status at the start and its buttons at the end, never a Cancel; one that only shows or toggles has no footer. Lists and tables in it are flush. The feature places it, through `WaffleLayer.placed`, which places it again when the window changes size. A popover still built by hand keeps its own inset.
- **Canvas cards** (the channel cards, Selection Memory, View Configuration) are `.ui-popover` cards in the canvas stage, placed by `WafflePaneHost.placeCard`: beside what they are about, or at the stage's top end (top right, top left in right-to-left), clear of the Active Bar, Insert at pointer and the touch modifiers, and clear of the minimap where the stage has room. A card that does not fit scrolls its body; it is never shorter than 160 px, so in a very short pane it covers what it must. A card the user drags keeps its place in the stage. Selection Memory and View Configuration belong to the active pane: they move with the Active Bar when another pane becomes active or their pane closes.

<a id="dialog"></a>
### Dialogs and sheets

![Dialog](ui-library/dialog.png)

- **Use** `WaffleShell.dialog({title, body, actions, status, footStart, size, frame, badges, meta, headActions, close, tabs, toolbar, labelWidth, height, form, modeless, initialFocus, scope, place, className, label, onClose, doc})` for every modal dialog. It builds the frame, the body nodes you pass and the footer, opens the dialog modal, returns focus to the opener and removes the dialog when it closes. `adoptDialog` and `openDialog` adopt markup that is still built by hand; `tests/maintenance/ui-library-lint.py` (dialog) fails a new hand-built `<dialog>` or Library `ui.dialog`; its list of the existing ones may only shrink ([Dialog inventory](dialog-inventory.md)). The extension console uses `modeless:true` to keep the workbench available. Use a [tool surface](#tool-surface) for a canvas-coupled tool. A dialog surface hosted in an editor tab instead (the Library's Symbol and Footprint Editors) adopts its action row with `WaffleUI.adoptActions`. Dialogs are compact rows in the Output Job style. A dialog's title is sentence case, does not repeat the command name, names its object after " · " ("Layer stack manager · Sensor board") and has no subtitle.
- **Sizes** `size` is `"small"` (470 px, `.ui-sheet`; `sheet:true` is the same), `"medium"` (560 px, the default), `"large"` (880 px, `[data-size=large]`) or `"workspace"` (the window's safe area, `[data-size=workspace]`). Heights fit the content up to `min(78vh, 720px)`; `height` (px) fixes the block size, for a tabbed dialog whose tabs must not change it or a stackup-like table editor. `labelWidth` (96, 120 or 160) sets the caption column of the body's property rows (`--ui-dialog-label`), and captions then wrap between words; a dialog without it keeps the rows' 42 % column until its callers move to the standard.
- **Frames** The **plain** frame is the title (`h2.ui-dialog-title`), each body node as a `.ui-dialog-body` and the footer (`.work-actions.ui-dialog-actions`), for confirmations, forms, reports and pickers whose body never needs to scroll. The **banded** frame (`.ui-split-dialog`) is a head band (`header.ui-split-head`), the strip tabs, the toolbar, one body region and a foot band (`footer.ui-split-foot`). Its body region scrolls with a 16 px inset; a split layout passed as the only body node (`.ui-split-manager`, `.ui-split-workspace`, `.ui-split`) fills it edge to edge. `frame` is banded by default when the dialog has `tabs`, a `toolbar`, a split body or a large or workspace size; pass `frame:"banded"` for a medium dialog whose body can outgrow the maximum height or whose main content is a table.
- **Body rhythm** (2026-12-28) the library spaces the parts of a dialog, a tool, a popover and a section, so a feature gives them no margin. A section stands 12 px from the part before and after it, and so do two boxes in a body: a list, a table, a picture, a text box or a group a feature builds. A box stands 8 px from the field, the row or the note next to it, and inside a section from any box. Rows follow one another as one group, and a sentence keeps its own margins. A feature's own margin for its part still wins; use one only where the parts belong together more or less closely than that.
- **Flush lists and tables** a `.ui-list` or `.ui-table` in the body, in either frame, reaches 8 px past the text edge, so its rows' text sits on the text edge. One that is a banded body's only content fills the body edge to edge, its text 16 px in. A split layout's panes keep their own insets. A list in a detail section lines up with its heading.
- **Head** `badges` are state badges after the title, `[[text, tone]]` or nodes, in both frames; in the plain frame the title and its badges sit in `.ui-dialog-head`. In the banded frame `meta` is one muted line (`.ui-split-meta`) and `headActions` quiet or secondary buttons (at most one select) at the head's end. A dialog without action buttons has a × in its head (`close` defaults to that; a footer holding only a status line or `footStart` still has it); a dialog with action buttons has none.
- **Tabs and toolbar** `tabs: {items, value, onChange}` draws strip tabs (`.ui-tabs[data-strip]`) under the head; an item is a value, or `[value, label, count]` with the count drawn by `K.count`. The body region is the tabs' panel; `onChange(value)` replaces the body with `d.update({body})`. Tabs need `WaffleUIKit` loaded (`await WaffleLazy.need("WaffleUIKit")`). `toolbar` is a list of nodes for the band under the tabs (`.ui-sheet-toolbar[role=toolbar]`), where `"|"` is a separator and `"->"` a spacer; its buttons keep their width and one line.
- **Actions** each is `{label, role, variant, size, title, default, focus, disabled, value, run}`. `role` places it: `"primary"` (one; `primary:true` is the same), `"dismiss"` (one: Cancel or Close, or a "Keep …" that names what closing keeps), `"primary dismiss"` (one action in both roles, a lone Resume: drawn once in the primary's place with its face, and both Enter and Escape run it), `"alternative"` (the default: another answer, such as Don't save), `"utility"` (Preview, Reset, Export…) and `"back"` (a stepper's Back). The footer's start group holds `footStart` (options that govern the primary, such as a checkbox or a format select), the utilities, then the status line; its end group holds the alternatives, the dismiss, Back and the primary, so the primary is at the far right on every platform. A lone dismiss in the end group is the primary (Close; utilities do not count) unless it sets its own `variant`, as a lone Cancel that stops running work does (`variant:"secondary"`), so Enter never stops work. The primary is the default: Enter in a single-line field presses it (`default:false` turns that off and `default:true` makes another action the default). A `variant:"danger"` primary holds the primary's place, is not the Enter default, and focus starts on the dismiss. An action without `run` closes the dialog. `run(d, signal)` returning `false` keeps the dialog open (Apply, Refresh). `action.button` is the button built for the action, for a caller that enables, disables or relabels it; the dialog never changes `disabled` itself. The default actions are one Close primary.
- **Refusals** the builder throws an Error naming the dialog's title for what the standard forbids: two primaries or two dismisses, `close:true` with action buttons, `meta`, `headActions`, `tabs` or `toolbar` in the plain frame, and an unknown size, frame, role or `labelWidth`.
- **Busy** a `run` that returns a promise holds the dialog until it settles: every action with a `run` is inert, so none starts twice, and the action row is `aria-busy`. The dismiss is never held: it, and Escape, stop the run (its `signal` aborts) and then do their own work. The actions without a `run` stay live too, and the body's fields stay editable. An action that `update` adds during the run is held like the others. Any close during a run aborts the run's `signal`, and the dialog resolves as that close would; pass the signal to the work (a fetch, a worker job) so it stops too. A run that resolves `false` or rejects leaves the dialog open with its actions live again. Work that cannot stop partway (a write to Git or the project) runs to its end after a close, and its result is not lost: if it fails, or resolves `false` after changing the status line, the dialog puts that text on the app's status line (`WaffleNavHost.info`). A run that stops on the abort reports nothing.
- **Enter** in a text field or a select runs the dialog's default action; a checkbox outside a form, a radio, a text area, a combobox, a query filter and a list row do not pass Enter on (a picker list's Enter picks its row). A number field's Enter commits its value and goes no further, unless the dialog has `form:true`. There is no default action with `defaultAction:false` (a dialog whose select must not commit on Enter sets it), with `default:false` on the primary, or while the primary is unavailable.
- **Form** `form:true` gives the dialog the form a hand-built `<form>` dialog had: its fields belong to a form (outside the frame, tied by their `form` attribute, later fields too), so a number field's Enter commits the value and then submits it. Enter on a checkbox runs the same default action. Submission runs the default action as a click on it does (its busy hold; not with `default:false` or while it is unavailable). Set it when the dialog you migrate was a `<form>` on main, where one Enter after typing a number applied it; leave it off when it was not, where that Enter only committed the number (Align objects, Positional re-annotate PCB). An Enter pressed before the number-field code has loaded behaves the same way, as on main: the value commits once the code arrives, then the form is submitted if there is one (lazy.js). Until the owner settles on one rule, both behaviours stay.
- **Height** `height` sets the dialog's height; a docked dialog (`data-docked=true`) keeps its own.
- **Progress and holds** `d.update({title, body, actions, status, meta, badges})` replaces those parts in place (`meta` and `badges` redraw a banded dialog's head line), so progress and its result share one frame (a run that shows its result this way returns `false`). A status alone swaps only the status line, the buttons stay unless `actions` is given, and the head changes only when its × comes or goes or meta or badges change; it keeps its ×, so a focused × stays focused. Focus stays where it was, or moves to the start point (below) when its part went. Updating the title also renames its tab strip and toolbar. An update the builder refuses changes nothing. `actions: []` with `close:false` is a blocking hold: no footer, no ×, and Escape does nothing; its body says what it waits for, and its owner ends it with `update` or `close()`.
- **Result** `d.done` resolves once, with the pressed action's `value`, or its label when it has none. Escape, and any other close request, run the dismiss action as its button would (its `run`, its `value`); with the dismiss disabled, Escape closes the dialog and resolves `null`. A dialog without a dismiss resolves `null` on Escape and on its ×, as does a dialog that closes because its project or draft was left (Scope, below). Do not give an action `value:null`: it cannot be told apart from Escape. `onClose(result)` gets the same.
- **Scope** a dialog belongs to the project and draft that are in front when it opens. When they are left (another project, or another draft opened here, by Undo or by another window) it closes, resolving `null`, aborting a running action's signal and dropping text that was not applied, and the status line says so. An Undo, a mirror refresh or another tab keeps it. A mirror refresh, after an edit in another window, brings the same project as new objects: read `project`, `doc` and `defs` from the dialog's command (`WaffleProjectSession.command`) where they are used, and keep ids. A dialog that writes back a whole value (the stackup, the rules) refuses when that value changed underneath (`WaffleProjectSession.holdValue`). Pass `scope:"app"` only for a dialog that is not about the open project (preferences, help, choosing what to open), or that follows the project in front itself (Board revisions). `adoptDialog`, `openDialog` and `confirm` take the same option.
- **Place** a picker that opens at the pointer (Clipboard history) passes `place`, a function that sets its `left` and `top`: it runs as the dialog opens and again when the window changes size. Every other dialog is centred.
- **Focus** starts on `initialFocus` (an element, or a function of the dialog that returns one, called just before it opens), else on the action marked `focus:true`, else on the first focusable control in the body (a field, checkbox, link or button, in document order), else on the primary, or the dismiss when the primary is `danger`; never on a utility. (Actions without roles keep the older last step: the first action that is neither primary nor danger.) A start point in the body is scrolled into view as the dialog opens.
- **States** the default action (`data-ui-default`), a safe initial focus for destructive choices, a status line in the footer's start group (`status`: a string, or a `WaffleUIKit.statusLine(text, {tone})`; it is announced (`role="status"`), ends in an ellipsis and shows its full text as a tooltip when it is cut off (tooltip.js reads the live text), and takes the `danger` or `warning` tone for an error), busy (the held actions dimmed, `aria-busy` on the action row) and sticky actions (`.ui-sticky-actions`). The footer keeps one row: the status line gives way first, down to nothing, while the utilities and the end group keep their width and one line. Only an end group that cannot fit by itself (long translated labels in a small dialog) wraps, so no action is ever cut. Every footer follows the same rule: a hand-built action row, a banded foot, a tool's foot and a popover's foot. Dialogs centre in the safe area (`--dialog-safe-top`, `--dialog-avail-*`).
- **Return focus** If a refresh removes a nested dialog’s opener, focus returns to its parent modal.
- **Stacking** (settled 2026-12-15): only the topmost modal paints a backdrop, so stacked modals dim the window once. The dialog owner keeps each document's modals on a stack and marks the ones under the top `data-ui-covered`, whose backdrop is transparent; closing the top modal gives the one under it its backdrop back.

### Window safe area

The macOS app draws the page under a transparent title bar. The window controls sit over the top-left of the page. The host publishes the band as `--macos-caption-height` and `--macos-caption-inset` (`native/macos/main.swift`). On Windows the page draws the title bar itself (`native/windows/window-caption.js`): the host removes the system caption, the window controls sit at the top right of the page, and the band is `--windows-caption-height` with `--windows-caption-right-inset` beside the controls. Detached windows load the same page and get the same values.

- `--window-caption-height` is the height of that band (0 in a browser). Only title-bar rows draw in it: the app bar and `.ui-fullwindow-bar`. Their content starts after `--macos-caption-inset` and ends before `--windows-caption-right-inset`.
- **The blank caption** is the app bar's `[data-caption-drag]` spacer. It moves the window on both platforms; keep it in the app bar's leading row.
- **A mode that hides the app bar** (the slide and saved-view presentation, `shell/navigation/docs-family.css`) hides it only where there is no title bar. In the native apps the app bar stays as a blank title-bar row, `--window-caption-height` tall, with only the blank caption in it.
- **Full-window surfaces** (the component gallery) use `.ui-fullwindow` for the surface and `.ui-fullwindow-bar` for its top bar. The bar takes the app bar's caption insets and height. Use it instead of `position:fixed; inset:0`. Set `--ui-bar-inset` and `--ui-bar-height` if the bar's own padding or height differs from a toolbar's.
- **Everything else pinned to the top** (banners, floating panels, notices) starts at `var(--window-safe-top)`, which is below the title bar and the app bar. Modal dialogs use `--dialog-safe-top`.
- **Script-placed popovers** (menus, hover cards, tooltips, select lists, floating panels) clamp their top edge to `--window-caption-height` plus their margin, never to 0.
- **Checks.** `tests/maintenance/ui-library-lint.py` (titlebar) fails a fixed rule pinned to the top without these. `tests/editor/browser-titlebar-safe-area.cjs` simulates the title bar (`--windows` for the Windows caption), opens every action, menu and context menu, and fails if anything other than a title-bar row draws in the band, or if anything at all covers the window controls. `tests/editor/browser-windows-caption.cjs` checks the Windows caption's controls, moving, resizing and window menu.

<a id="edges"></a>
### Edges

Settled 2026-12-17 (the user: "For most of them, glyphs make sense but none of them are aligned"). In what the library builds (a builder dialog in either frame, `K.popover`, a tool surface, and a manager's side list made of a `K.list`), a surface composed from library parts lines up without feature CSS. A hand-built surface keeps its layout until it migrates; a builder dialog's split panes keep their own insets. A table lines up in every dialog, popover and tool, a split pane's included (2026-12-19): its header and first column start on the text edge of the heading above it, through the box that holds it alone (a scroll wrap) if there is one.

- **E1, one leading edge.** The dialog title, section titles, table header text, first-cell text, list row titles, property-row captions and the status line start on the content edge.
- **E2, one trailing edge.** What ends a row ends on the content edge: the footer's last button, a heading-row action, a table row's last action, a list row's last action, an end-aligned number column that is the last column.
  - A control with a fill at rest (secondary, primary) puts its box on the edge.
  - A control with no fill at rest (a quiet button, an icon button, the close) puts its ink on the edge. It is outdented by `--ui-edge-outdent`, the distance from its box to its ink: a quiet button's padding and border; an icon button's inset around its 16 px icon plus `--ui-glyph-inset` (2.4 px: the bank's glyphs keep 2.1 to 2.8 px inside their box by the keyline, so a "+" ends 0.4 px inside); the close's inset around its × (`--ui-close-ink-inset`, 5.2 of 24 units). Its hover fill reaches into the inset.
  - The leading edge mirrors it: a toolbar that starts on the text edge (in a body, a popover, a dock panel, a tool or a dialog toolbar band) outdents its first control, so a quiet first control's ink starts on the title's text edge. A quiet button that ends or starts with a glyph (a menu button's chevron) is outdented a glyph inset further. A `K.toolbar` inside a manager bar takes no inline padding of its own, so Variant management's Actions chevron ends on the footer's edge.
  - A tool's edges are its title's text edge on both sides. A docked or windowed tool shows its title in its own head, 12 px in (8 px when narrower than 600 px), and its body, toolbars and foot keep that edge. A floating tool's title is its window strip's tab, 12 px in at every width, so its body and foot start there; its trailing edge is 16 px, clear of the window's resize corner beside the foot's last button. A tool whose body is a split layout keeps its panes' own insets.
  - The same holds for a workspace stage or section head, a field-with's last control, a body toolbar's last control and a library panel's head and toolbars (`K.panel`).
- **E3, one x per column.** A table's actions cell is as narrow as its actions and ends them on the cell's end. A list row's actions end on the actions column's end. So a glyph has the same x in every row, and a row with fewer actions ends on the same edge. A `K.list`'s meta column ends on one line, a badge as a count does. Nothing moves between rest, hover and selection, because hidden actions keep their place.
- **E4, fills.**
  - A list's and a table's rows (their hover and selection fill, a table's header band) reach 8 px past the text edges on both sides, the rows' own inline padding.
  - A list or table that is a banded body's only content bleeds to the dialog's edges, its text still on the content edge.
  - A section's head rule runs from content edge to content edge.
  - A manager's side list keeps its own inset: its heading, its groups' headings, titles, counts and glyphs share the list's text edges.
- **E5, capitals.** Text a control is centred against is trimmed to its capitals (`text-box:trim-both cap alphabetic`, padded back so its line keeps its exact height): row titles, details and meta, option labels, switch rows, read-only values, the status line, table cells beside row actions, as well as button, tab, badge, chip and section titles already. A name edited in place (`K.nameRow`) stands on the trimmed title's baseline.
  - What it buys: exact in layout (a glyph, box or knob within 0.1 px of the text's cap centre, was 0.3 to 0.4). On screen, a lower average: over eight sub-pixel positions at scale 2, the row glyph goes from 0.38 to 0.31 px, the checkbox and the switch from 0.38 to 0.25 px. The worst case stays 0.75 px, because the engine paints boxes and text on whole pixels, each on its own. Verified in Chromium only.
  - Where the engine lacks `text-box` (Safari before 18.2, including macOS 13's system WebKit, and older WebKitGTK) the old rule applies: within 0.5 px.
  - The search glyph renders on its field text's capitals (0.00 px at every scale and position). A select's chevron renders 0.25 px below them: it is a background image, which the text rule cannot move.
- Settled designs keep their own layout: the dock and tool strips and the Preferences sidebar.

The kit test measures each rule on the same specimen in a plain and a banded dialog, a popover, a tool and a manager's side list, in light and touch, at device scale 1 and 2, and the touch rules with real taps. The gallery shows the specimen in a popover and a side list ("Edges").

<a id="toast"></a>
### Toasts and status lines

![Toasts](ui-library/toast.png)

- **Toasts** `WaffleToast.show(text, {kind:"info"|"ok"|"warn"|"error"})` give brief feedback after an action. One toast (`.ui-toast`) shows at a time. It never takes focus and pauses while the window is hidden. Its kind shows as a status dot, as on a notice (info, success, warning, danger). There is no coloured edge.
- **Status lines** `.ui-status-line` (`K.statusLine(text, {tone, busy})`) show one muted line of state inside a surface, such as counts, "Counting matches…" or "Saved 2 minutes ago". The window status bar is `.statusbar`.

<a id="notice"></a>
### Notices

![Notices](ui-library/notice.png)

- **Use** to show a surface's state at the top of that surface: stale, offline, read-only, partial, denied, or waiting for consent.
- **Markup** `.ui-notice[data-tone]` with `.ui-dot`, `.ui-notice-text` (`.ui-notice-title` and text) and `.ui-notice-actions`. `K.notice({tone, title, text, items, actions, live})`. Pass an array of strings as `items` for a list of warnings, one per line.
- **Floating** `data-floating` (`K.notice({floating:true})`) is a banner over the canvas, such as the read-only revision banner or the recovery warning. It lays the tone's tint over a solid `--surface` at `--elev-2`, so the drawing never shows through. `WaffleToast.notice(node)` puts it in the one place the library owns: centred at the foot of the editing area, so it never covers the layer bar, the bottom dock or an editor's action band. One shows at a time: a danger or a warning before the others, else the newest; the other returns when that one closes. `WaffleToast.notice(null, node)` takes one away (`notice(next, node)` replaces it). The keyboard in a notice that goes or is covered moves to the notice now shown, not onto one of its commands, or to the drawing. The feature sets no place, layer or face.
- **Don't** add a border or stack notices. Use one notice per surface and put the most severe state first.

<a id="empty"></a>
### Empty states

![Empty states](ui-library/empty.png)

- **Use** when a list, panel or result has nothing to show. Say what is missing, why, and offer the one action that fills it.
- **Markup** `.ui-empty` with an optional `.ui-empty-title`, `<p>` and `.ui-empty-actions`. `K.empty({title, text, actions, centred})`. Keep an empty authored value separate from a query that returned no rows. It sits at the top of what it describes, on the text edge: in a section, a settings group, a popover, a dialog body or a tool's content its text starts on the content edge; in a list, on the rows' text. It keeps its own 8 px margin only in a pane a feature builds without an inset, where the rows' text starts there too; a pane that has an inset sets that margin to 0. A feature's own margin for it (Compare's choose-revisions list) wins over these. Centred only in a well or a whole empty pane of a window, not in a docked panel. Leave out a command that the panel's toolbar already shows.
- **A drawing in a well** An image directly inside `.ui-cad-well` fits the available width and height without cropping. An `svg` or `canvas` at any depth in the well takes the face's ink as `--ink`, `--muted` and `currentColor` (`--canvas-ink`, or `--sheet-ink` on paper) and its accent and status colours as `--accent`, `--info`, `--success`, `--warning` and `--danger` (`--canvas-accent`, `--sheet-accent` and so on), so a symbol, a footprint, their marks and their labels read in every theme. A drawing uses the plain names and never the theme's own colour on the canvas. The well is positioned: append `K.overlayLabel(text)` to it for a label in its end corner, which keeps the theme's ink on its own surface.
- **In a well** an empty state inside a `.ui-cad-well` takes the well's ink, title and line alike: `--canvas-ink` on the canvas face and `--sheet-ink` on the paper face (`data-face=paper`), so it reads in every theme. A missing preview is an empty well of the preview's size with a centred `K.empty`.
- **Tokens** `--muted`, `--fs-12`, `--lh-loose`. Older module classes (`*-empty`) share the face through the list in `polish.css`.

<a id="progress"></a>
### Progress and spinners

![Progress](ui-library/progress.png)

- **Use** a bar when progress can be measured, such as an export, a transfer or a check. Use a spinner for a short wait that cannot be measured, and `.ui-skeleton` in place of a page or thumbnail that is still rendering.
- **Markup** `.ui-progress[role=progressbar]` with `--ui-progress` (0–1) or `data-indeterminate`, usually inside `.ui-progress-row` with a label and value. `K.progress({value, label})` returns a node with `.set(value, text)`. Use `.ui-spinner` (`K.spinner()`) and `.ui-skeleton`. For a background job, `K.jobProgress(statusLine, job, words, from)` shows the spinner and then the row with Cancel, at the times and in the place given under [Progress or a long-running job](#composition-guide). It moves the keyboard from `from`, the button that started the job, to Cancel, and the function it returns gives it back. `K.statusJob(job, words)` shows the same in the window's status bar, for a command without a surface of its own; in a window of 1000 px or less it takes the place of the rest of the bar. The gallery runs both.
- **Motion** loading indicators are the one exception to the [300 ms rule](motion.md): the spinner turns and the indeterminate bar sweeps until the wait ends. With Reduced motion they stay still (a still arc and a still third), and Off stops them. `tests/editor/motion.cjs` allows a loop only on these two. Show elapsed or remaining text when a wait is long.

<a id="thumb"></a>
### Thumbnails

![Thumbnails](ui-library/thumb.png)

Print and report previews share `.ui-page-art`. Page tiles keep their lighter paper shadow and `.ui-page-zoom` gives the enlarged page its original deeper shadow.

- **Use** for PDF pages, slides, history steps and saved views. Render only the visible thumbnails.
- **Markup** `.ui-thumbs` grid of `.ui-thumb` (`.ui-thumb-art` around an img or canvas, `.ui-thumb-label`). `aria-current` gives the accent outline, `data-state="pending"` shows a placeholder fill and `data-state="failed"` gives an error outline. `K.thumb({label, art, current, state, face, run})`; `face:"print"` (`data-face=print`) is a printed page, white paper in every theme. The page label wraps under its thumbnail.
- **Strip** (proposed component, 2026-11-23) `data-strip` on `.ui-thumbs` makes one scrolling line: a column for a side rail (PDF pages, slides), `data-strip="row"` for a filmstrip. `--ui-thumb-size` and `--ui-thumb-ratio` size the tiles. The datasheet reader, the slide deck and the saved views use this one strip. Render art only for tiles in view, and keep the current tile in view while stepping.

<a id="pager"></a>
### Pagers

![Pagers](ui-library/pager.png)

- **Use** (proposed component, 2026-11-23) wherever the user steps through an ordered set: PDF pages, search matches, slides, saved views in a presentation and history steps. It is the one stepping control, so these surfaces behave alike.
- **Markup** `.ui-pager[role=group]` containing a previous `.ui-icon-button`, `output.ui-pager-position` ("3 of 12") and a next `.ui-icon-button`. `K.pager({index, count, unit, label, onStep, onJump, editable})` returns the group with `.set(index, count, text)`; `onStep(delta)` gets ±1, or ±Infinity for Home and End. Passing `editable: true` sets `data-editable` and renders `<input class="ui-field ui-pager-input" type="number">` before `/ N`, validating `1..count`, setting `aria-invalid` while out of range, jumping via `onJump(index)` (0-based) on `Enter` or valid blur, and reverting on invalid blur. `Escape` reverts an uncommitted edit and keeps the focus in the field with the number selected; with nothing to revert it is not the field's, so it reaches the surface (one Escape closes a dialog), as every library field that reverts does: a number field and a stepper revert an edit only, a search field clears its text only. `K.nameRow` is a mode, not a revert: its Escape always ends the naming and gives the row the focus. The field is the pager's own compact size (`--ctl-h-sm`, 20 px, the height of its step buttons).
- **States** both ends disable their button; `data-state="end"` inks the position on the last item; no items shows "–" with both buttons disabled. ←/→ and Page Up/Page Down step while focus is in the group (mirrored in RTL).
- **Tokens** `--muted`, `--fs-11`, tabular figures; the buttons are small icon buttons.

<a id="commit-graph"></a>
### Commit graph

![Commit graph](ui-library/commit-graph.png)

- **Use** (proposed component, 2026-11-23) beside a history list: branches and merges as lanes, uncommitted work as a dashed lane into the current commit. Project History is its first user. It replaces the per-row SVG cells of the Git picker and Project History when approved.
- **Markup** one `<canvas aria-hidden="true">` over the leading edge of a virtual `.ui-list`, with each row padded by the graph's width. [`shell/ui/commit-graph.js`](../app/shell/ui/commit-graph.js) (lazy, `WaffleCommitGraph`): `lanes(commits)` assigns lanes (pseudo entries are dashed), `width(rows)` sizes the column, and `paint(canvas, {rows, first, last, top, rowHeight, width, height, nodes})` draws only the rows in view. Rows stay real `.ui-row`s, so selection, hover and focus are the library's.
- **Nodes** `commit` (solid; hollow when the commit changed nothing in the design), `merge` (a ring), `working` (an accent ring), `step` (a small dot for an undo step or a snapshot); `current` adds a halo (HEAD, or unsaved work).
- **Tokens** lane 0 is `--accent`; further lanes take the avatar identity hues `--success`, `--insight`, `--info` and then `--muted` (green and violet first, so a second lane never reads as the first in a blue-accent theme). Lanes are identities, so `--warning` and `--danger` are never lane colours. Edges are 1.5 px, nodes 3.5 px, with a `--surface` rim.
- **Icons** (proposed with it) `history` (a clock with a return arrow), `branch` and `more` (⋯), added to the icon bank by `WaffleCommitGraph.icons()` until approved for `index.html`.
- **Don't** draw a graph per row (cost grows with rows), or colour a lane by status.

<a id="steps"></a>
### Steps

![Steps](ui-library/steps.png)

- **Use** for an ordered list of work, such as macro steps, job stages or replay.
- **Markup** `ol.ui-steps > li.ui-step[data-state=pending|running|done|skipped|failed]` with a title and a `.ui-step-result`. `K.steps(items)`.

<a id="diff"></a>
### Before and after

![Diff](ui-library/diff.png)

- **Use** for proposed edits (AI, macros), previews and compare views. `.ui-diff` contains `del.ui-diff-before`, an arrow and `ins.ui-diff-after`. `K.diff(before, after)`; with no before value (`null`, empty or "—") it shows the after value alone with its tint, never a struck "—". A removal with no after value shows only the struck original. Use `.ui-error-span` for a located error in query or formula text, and `.ui-code` for inline source. Add `data-plain` for monospaced text without the fill or padding, such as a Gerber file extension.
- **Code and logs** `K.codeBlock(lines, {wrap})` (`pre.ui-code-block`): one `--soft` well with no border, 11 px mono, outdented 8 px so its text sits on the text edge. The surface fixes its height and it scrolls; `wrap` breaks long lines. It replaces read-only text areas and bordered `<pre>`. It keeps its face whatever legacy rule styles a dialog's `pre`, and in a property row's value its outdent is not clipped.

<a id="mention"></a>
### Mentions

Inline `@reference` chips for design objects (`<button type="button" class="ui-mention">`) and inert collaborator or unresolved handles (`<span class="ui-mention">`).

![Mentions](ui-library/mention.png)

- **Use** in review comments and text surfaces where `@part`, `@net`, `@sheet`, or `@person` appears inline. Resolved targets use `<button type="button" class="ui-mention">` so keyboard focus and jump actions work cleanly; unresolved handles stay a plain `<span>`.

<a id="transcript"></a>
### Transcript

![Transcript](ui-library/transcript.png)

- **Use** for AI requests and answers. `.ui-transcript` contains `.ui-turn[data-role=user|assistant|tool]`. The answer text is selectable. `.ui-cite` is a numbered citation button that opens the source. Tool evidence goes in a muted `tool` turn. `K.turn(role, body)`, `K.cite(n, {run})`.

<a id="recording"></a>
### Recording indicator

![Recording](ui-library/recording.png)

- **Use** while a macro or capture records. `.ui-recording` contains a danger `.ui-dot` with a halo and a short state, such as "Recording · 4 steps". `K.recording(text, {size})`; `size:"sm"` gives the compact status-bar dot. Put it in the status bar.

<a id="viewport"></a>
### Design viewport

- `.ui-viewport` fills the editor surface and keeps gestures in the canvas. Use `data-interaction="design"` for a drawing canvas or `data-interaction="orbit"` for an absolutely positioned orbit surface in `.ui-viewport-layer`.
- The active and orbit toolbars share `.ui-canvas-tools`. The center and right placements keep their original shadows and button states.
- The orbit surface and the 2D pan tool share the grab and grabbing cursors. Tool mode and drag thresholds stay with each editor.

<a id="splitter"></a>
### Splitters

![Splitter](ui-library/splitter.png)

- **Markup** `.ui-splitter[role=separator][aria-orientation]`, which is 1 px wide with a 4 px hit area (16 px on touch). It lights `--focus` on hover, during a drag and for keyboard focus. `K.splitter({orientation, onResize})` handles pointer and arrow keys. Dock sashes (`dock.css`) are a settled surface with the same behaviour.

<a id="drag"></a>
### Drag handles and drop targets

![Drag and drop](ui-library/drag.png)

- **Handles** `.ui-drag-handle` shows six dots and keeps the arrow cursor. Do not use a grab hand on chrome. Lifted rows use `shell/ui/spatial-motion` (`.ui-drag-lift`).
- **Targets** `.ui-drop-target[data-drop=ready|over|denied|busy]` (`K.dropState(node, state)`) draws an inset ring and a tint above the content. Cells and geometry stay readable. Put a denied target's reason in the status line. `.ui-drop-line` marks an insertion point.
- **Reorderable lists** (approved 2026-11-27; Preferences → Toolbars) `K.reorderable(list, {onMove, canMove})` adds behaviour to the ordinary `K.list` of `K.row`s: each row gets a `K.dragHandle` (`.ui-list[data-reorder]` puts the handle before the row's own columns with the row's column gap, as the Handle specimen does, and keeps the icon column at the icon's width, so titles line up whether or not a row has an icon; a tree row keeps its disclosure column, and its depth indents the disclosure, icon and title while the handles stay in one column), and rows move by keyboard (Alt+↑/↓ moves the focused row, ↑/↓ move focus), mouse, pen and touch (the handle has the 44 px touch hit area, `--ctl-h-touch`). Row actions follow the row rule: they show on hover or focus, and always on touch. Focus rings are the rows' own. The lifted row uses `.ui-drag-lift`, the target an insertion line, and a refused target `data-drop=denied`. `onMove(from, to)` redraws the rows in the same list and may return the moved row's index in the redrawn list (when rows around it change, as a tree's expanded children do); focus follows it. Also offer Move Up and Move Down in the row's menu.

<a id="panel"></a>
### Panels and list-detail

![Panel](ui-library/panel.png)

- **Markup** `.ui-panel` contains `.ui-panel-head` (`.ui-panel-title` and actions), `.ui-panel-body` (scrolls, `overscroll-behavior:contain`) and `.ui-panel-foot`. For a list-detail view, use `.ui-split` (list, `.ui-splitter`, detail), or `.ui-split[data-orientation=vertical]` with a horizontal `.ui-splitter` when the detail sits below the list. `K.panel({title, actions, body, foot})`. Dock panels keep the dock's `.pane-heading`, and the dock tab names the panel: in a docked panel the header's title (`h2`), its count and its × are hidden (the strip shows no count, the × is the tab's, a visually hidden `h2` per dock group keeps the outline), and whatever controls are left stay as the panel's toolbar row, start-aligned on `--surface` with a hairline under it. A header with nothing left goes. A panel's own views stay tabs (tab in tab: History, Signals, Query, Ask AI): their row starts with the tabs, with no title repeating the panel's name. Dock panels do not collapse. An overlay pane uses `.ui-drawer` and its responsive layout sets `--ui-drawer-shadow` to `--elev-workspace-drawer` or `--elev-sheet-drawer` while it overlays the content.
- **Standardized 2-column dialogs** Full-bleed 2-column dialogs use `.ui-split-dialog` (with `.ui-split-head` and `.ui-split-foot`, plus `data-docked=true` for a `--window-safe-top` right-docked tool sheet) and pick one of two archetypes:
  - **Master-Detail Manager** (`.ui-split-manager`): `240 px` `--chrome` sidebar (`.ui-manager-side` containing `.ui-manager-side-list`, optional `.ui-manager-side-sep` and, for a list-wide commit only, a pinned `.ui-manager-side-foot`) beside `.ui-manager-main` (`.ui-manager-bar` header/filter row and `.ui-manager-table-wrap` holding a flush `.ui-table[data-flush]`). The side list's heading is `K.section(noun, {quiet, actions:[+]})` with the side's 8 px top inset outside it, so it keeps the library head's height, with or without an action (a quiet family sub-head inside the list keeps it too). Counts in rows without an action end where the heading's + ends. A filter above the list is a `.ui-search` directly in the sidebar. Multiple sections stand 12 px apart and scroll together. A lone section scrolls its list under the heading. Headings and row text start 16 px in. A section note there starts on the rows' text. In a main pane with a `.ui-manager-bar`, the library parts after the bar (a `K.section`, a property row, a settings group, a `K.list`) start their text on the bar's 16 px edge, 12 px under the bar; a band a feature builds and pads itself keeps its place, and `.ui-manager-detail` provides a scrolling pane with a 16 px inset, either below the bar or on `.ui-manager-main` itself. Used for Design Rule Sets, Component Classes and Variant Management. The side list sits under its heading: `K.section(noun, {quiet:true, actions:[K.iconButton("plus", "New variant", {size:"sm", run})]}, list)` placed in `.ui-manager-side`, the noun ("Variants") muted as a sidebar's group label and lined up with the rows' text, the + at its end. The + appends a `K.row` and names it in place with `K.nameRow` (below), prefilled with a default name ("Variant 4"): a name creates and selects the item; a cancel removes the row and returns focus to the +. A rename uses the same `K.nameRow` on the item's row. Renaming, duplicating and removing an item are commands in its row's context menu (`K.row({menu})`). The pinned `.ui-manager-side-foot` holds only a commit for the whole list (Rule sets' Save to library), never the creation of an item.
  - **Naming a row in place** `K.nameRow(row, {value, label, validate})` turns a row's title into a field holding `value` (the title by default), focused with its text selected; the field's text sits on the title's x and baseline and the row keeps its height. Enter, or leaving the field, commits a name; Escape or an empty name cancels. `validate(name)` returns the reason a name is refused (taken, too long): Enter then keeps the field open with `aria-invalid` and the reason on the field's error line under it, inside the row (the row grows by that line while it shows), as the field's description; leaving a refused name cancels, and so does a list that is drawn again without its row. The field ends where the title's column ends, so it never covers the row's meta. It resolves with the name, or `null`, and gives the row back its title (the name, or the old title).
  - **Live PCB & Analysis Workspace** (`.ui-split-workspace`): strict single-rail parameter column (`.ui-workspace-controls` with hairline-separated `.ui-workspace-sec` / `.ui-workspace-sec-hd`) beside a live stage (`.ui-workspace-stage` with `.ui-workspace-stage-hd`, `.ui-cad-well` dark-CAD preview surface and `.ui-stat-grid` / `.ui-stat-cell` metric strip). Used for Via Fencing, PDN Analyzer, Thermal Analysis, Board Shape, Panelize and Signal Integrity. The rail is 420 px (`--ui-workspace-side`) on every surface. Its heads take the section title's face (12 px semibold, sentence case). A symbol or drawing preview is the well's paper face, `.ui-cad-well[data-face=paper]` (the sheet colour in every theme).

<a id="tool-surface"></a>
### Tool surfaces

![Tool surfaces](ui-library/tool-surface.png)

- **Use** `WaffleShell.openTool(spec)` for interactive, canvas-coupled CAD tools that float inside the viewport, dock into `WaffleDock` (`left`, `right`, `bottom`), or tear off into an OS utility window (`window`). The spec and the `ctx` a tool builds against are in [Tool surfaces and tear-off windows](design/tool-surface-and-tearoff.md).
- **Markup** `<section class="ui-tool-surface">` (the containers `ui-tool` and `ui-split`) containing `.ui-tool-head` (`.ui-tool-badge`, `.ui-tool-head-actions`, `.ui-tool-controls` with Float, `#i-popout` and a quiet **Dock back** button), `.ui-tool-content` and an optional `.ui-tool-foot`. Do not build this markup by hand: `openTool` owns it, and the gallery shows the same code through `WaffleToolSurface.specimen(...)`. A tool that uses a split layout, or whose content is an editable grid, adds `ui-split-dialog` to the root through `spec.className`: the content then fills the tool without padding and does not scroll, and the panes or the grid scroll inside it.
- **The dock tab strip** A tool is a dock panel like any other, so it always has its tab: the tab names the tool and carries its close, and a floating window's tab strip is its title bar (drag it, or move and resize it from the keyboard). The strip is the tool's title bar, so it also carries the tool's chrome, in two slots `WaffleDock` provides and the surface fills for the front tool: `.ui-tool-strip-end`, before the strip's own Dock and ⋯, takes **Float** (in a side or bottom bar; a floating window's strip has the dock's own **Dock**) and **Pop out**; where the strip is wide (a floating window, the bottom bar) it also takes the header actions, and `.ui-tool-strip-lead`, after the tabs, takes the status badge, which gives way to the tabs when the strip is short of room. The badge takes the room the tabs can spare above their minimum widths, so a long tab name ends in an ellipsis before the status is cut. While a tool's chrome is in it the strip is a `ui-tool` container as well, so a tool's own `@container ui-tool` rules (a header action that drops its label below 419 px) apply there unchanged. A floating tool therefore has one bar and no header row. A side bar has no room beside its tabs, so there the badge and the header actions keep a slim header row under them, and the row hides when a tool has neither. `.ui-tool-title` and `.ui-tool-close-btn` stay in the markup, hidden, as the surface's accessible name. A tool behind another tab, and a tool torn off into a window, take their chrome back into the header.
- **Host attributes** `WaffleDock` stamps `data-dock-host="float|left|right|bottom|window"` and `data-dock-tabbed="true|false"` on the root. `data-dock-tabbed` is `true` in a dock and in a float; in a torn-off window (`data-dock-host="window"`) the OS title bar carries the title, with the project and document added, and the close.
- **Container queries** Layout follows the surface's own width, never the viewport. A split follows the container `ui-split`, which is a tool or a large or workspace dialog's body: `@container ui-split (max-width: 719px)` stacks workspaces and managers into one column that scrolls as one. `(max-width: 754px)` is a dialog or tool in the smallest window (770 × 500): a workspace keeps its rail beside the stage, and a workspace inside a manager, like a feature's own inner columns, stacks. In a tool, `ui-tool` `(max-width: 599px)` tightens the header and content padding, and `(max-width: 419px)` tightens the footer. A feature's own stylesheet uses the same widths, or the width its columns need. Canvas previews repaint from `spec.onResize`.
- **States** floating or in the bottom bar (one bar: tab, badge, header actions, Pop out, and Dock or Float), in a side bar (Float and Pop out in the strip; the badge and header actions in a row under it), and torn off (no strip: the header shows the badge, the header actions and **Dock back**). Escape closes a floating tool; in a docked tool it returns the keyboard to the editor.
- **Behaviour** A tool is not modal, so the design changes under it. Read the document at each use, follow the host's `change`, `replace` and `document` events, and return `false` from `onReuse` when a second open is for another board so the surface rebuilds in place. Keys typed inside a tool stay in the tool. Opening another project closes every tool.
- **Do** put the primary action in the footer, set the status with `ctx.setBadge` and tool-wide commands with `ctx.setHeaderActions` (small `.ui-button`s; the surface places them and gives them the strip's control height), and let the tab's × close the tool. **Don't** repaint the header, the badge or the controls in a feature stylesheet, style header actions through an ancestor selector (they move between the header and the strip), add a Close to the header or the footer (the tab has it), or branch layout in script on where the tool is hosted.
- **Tokens** `--surface`, `--ink`, `--head-ink`, `--panel-head`, `--divider`, `--line`, `--s-*`, `--fs-12`, `--fw-semibold`, `--ctl-h`, `--ctl-h-sm`, `--ctl-h-touch`, `--chrome-control-radius`, `--chrome-tab-height`.

## Composition guide

Build modern, sleek surfaces with the rules above. These are the house conventions.

**Spacing rhythm.** Use the 4 px grid (`--s-*`). Put 4 px between related controls in one group, 8 px between controls in a row and between a list or another box and the field next to it, 12 px between sections and between the parts of a window (the library sets both: Dialogs, Body rhythm), 16 px of panel and dialog padding (24 px inline in dialogs), and 24 px between major regions. Do not mix values off the scale.

**Hierarchy.** A surface has one title (`--fs-14` semibold in dialogs, `--fs-12` semibold in panels). Sections use semibold `--fs-12` headings. Body text is `--fs-12` and secondary text is `--muted` `--fs-11`. Use weight and colour for emphasis, not size. Put a group's actions on its heading row, use hairlines (`--line`) rather than boxes, and use one primary action for each surface.

**Density.** Desktop rows are 24 px (`--chrome-row-height`), controls are 24 px (`--ctl-h`), fields are 28 px and chips are 22 px. A table's rows in a dialog are 28 px, 36 px with a field (see [Tables](#table)). On touch, hit areas grow (`--ctl-h-touch` 44 px), with 36 px list and table rows and 44 px field rows in library frames. Prefer compact rows, as in Altium's Output Job dialog, to cards. Tables use tabular figures.

**Motion.** Use the tokens only ([Motion](design-system.md#motion)). Use `--motion-instant` for hover, press and hover-triggered reveals. Use `--motion-fast` for other reveals, indicators and popovers, and `--motion-base` for panels and dialogs. Animate opacity and transform. Exits are faster than entrances, and an animation never holds input. Reduced keeps fades and removes movement. Off is instant. An exit never holds the document either. It ends when its animation ends or by its own clock (its delay and duration plus two frames), whichever comes first, and at once when it cannot run (the window hidden, its animation cancelled); what it closed then leaves the document (`shell/ui/motion.js`, the one exit path of menus, popovers and dialogs through `shell/ui/surface-motion.js`). A closing menu or popover is out of the accessibility tree while it fades, and its exit ends at once when a dialog opens above it or another menu or popover opens beside it, so one menu with its entries is ever in the document. An entrance only pauses.

Hover keeps the resting border colour across the app. The UI library lint checks authored stylesheets for hover border changes and timing. Its reviewed exception is the layer colour swatch, whose fill represents the exact authored colour.

**Building a panel.** `K.panel({title, actions})`. Put a toolbar or search under the heading only when the list needs one. The body is a `.ui-list` of `.ui-row` or a set of `.ui-section`s. Put state in a `.ui-notice` at the top (stale, offline, read-only) and counts in a `.ui-status-line` or the footer.

**Building an inspector.** Use one `.ui-section` for each group, with `data-quiet` when property rows follow. The docked Inspector shares the section heading layout with the full-width divider used by `.ui-section-head[data-bleed]`. Make each value a `.ui-prop-row`. Edits apply on Enter or blur as one undo step. Show an error under its value with `.ui-prop-error`. Put Add actions and other object actions as icon buttons on the section heading (Properties' "Show in schematic"). Show linked items as `.ui-row`s inside the section, not as cards. In Properties, rows from several modules share one object: `editor.js` creates the object's named groups (a placed component's Placement, Show on board, 3D body and Parameters; a track's Mask expansion) in a fixed order, and a contributor adds its rows through `group(key)` on the context it receives, so the order never depends on which lazy module loads first. A lazy module that fills the object's own section reserves its place with `WaffleLazy.appendOnLoad`.

**Lists in lazy modules without eager bytes.** A list needs no builder. Its markup is the contract, and `components.css` is eager: `<div class="ui-list" role="listbox">` with `<div class="ui-row" role="option" aria-selected>` rows (`.ui-row-icon`, `.ui-row-text` > `.ui-row-title` + `.ui-row-detail`, `.ui-row-meta`, `.ui-row-actions`). A lazy module may also `await WaffleLazy.need("WaffleUIKit")` in its own code, which costs no eager bytes. Do not add the kit to a module's `deps` in `lazy.js`, because `lazy.js` is eager. The kit is prefetched at idle, so `globalThis.WaffleUIKit` is usually there already. A list declared in HTML keeps its role and accessible name before the lazy renderer arrives. The renderer supplies the `.ui-row` options. Keyboard movement and the active row stay with the feature.

**Building a list-detail view.** Use `.ui-split`: the list on the inline start (`.ui-list`, selection by stable ID, keyboard arrows), a `.ui-splitter`, and the detail as an inspector. With nothing selected, the detail shows `.ui-empty`. With several items selected, it shows the shared properties and a count.

**Drawing a surface again.** A control that is drawn again under the keyboard takes the focus with it, and the next key goes to the canvas. Draw through `K.keepFocus(container, rebuild)`: the focus stays on the same control, else goes to the one now in its place, else to the container. Give rows a stable `data-key` (or `data-command`) and controls a label that says what they do, since that is how the same control is found. A choice that opens another view moves the focus itself, to what was chosen. A surface with text fields in it draws through `K.redraw(container, draw, subject)`, from its first paint on: this is the one place that waits for what is being typed, so do not write another. `subject()` returns what the fields are for: a name made of IDs, then the objects their handlers write to or read (`() => [doc.id + item.id, project, doc]`). While text is half typed there and those objects are the same, the draw is owed and runs once the value is given, cancelled or left. When the project was only read again (the same name, other objects), it draws at once and the text is typed again in the new field. When the name is another, or the units have changed, the text goes with its field. Fields that wait for a button of their own go in a `<form>`: `K.redraw` keeps what they hold until the button's command calls `form.reset()`. A draft that outlives its surface (a reply) and a length belong in the feature's state, which `draw` reads; the length is kept there in mm, not as its text.

**Opening after a wait.** A surface that opens after its code or its data arrived takes the keyboard only if it has not moved: take `host.watchFocus()` before the first `await`, and pass it on as `focusMoved` (`WaffleShell.openTool`) or ask it before you focus. A modal dialog always takes it.

**Empty state.** Use one sentence for what is missing and why, and one action that fills it. Use a title only when the whole panel is empty. Keep "nothing authored" separate from "nothing matched" and from "not available" (offline, denied), which is a `.ui-notice`.

**Progress or a long-running job.** Under 1 s, show nothing. From 1 to 3 s, show a `.ui-spinner` in the surface's status line. Longer or measurable work gets a `.ui-progress-row` with a label, a value and a Cancel button (quiet). In a tool or dialog with a footer, the row and Cancel take the place of everything in the footer, which keeps its height, and the buttons come back when the job ends (`K.jobProgress`). A dialog gives its `status` as a `K.statusLine`, calls `K.jobProgress(statusLine, job, words)` in its action's `run` and awaits `job.done` there; its own Cancel or Close is covered meanwhile, so it cancels the job when it closes, as Escape does. The editor stays usable while the job runs. When the job finishes, replace the bar with the result, such as a receipt row, warnings as a `.ui-notice` or a toast if the surface has closed. Partial results keep the last good rows and mark what is missing.

## Migrating a family

1. Run `node tests/ui/browser-ui-snapshots.cjs --app <base>/app --out /tmp/before` on the base commit.
2. Replace the feature's class with the library class in its JS. Delete the feature CSS that drew the face, and keep only placement.
3. Run `node tests/ui/browser-ui-snapshots.cjs --out /tmp/after --compare /tmp/before`. A settled surface must match pixel for pixel and style for style. A difference you intend needs the user's approval. Pass it with `--allow <surface>` and record it in the commit.
4. Run `python3 scripts/ui-inventory.py --write`, then remove the class from the lint allow-list.

## Migrated in this pass

| Family | Change | Evidence |
| --- | --- | --- |
| Close buttons | Fifteen feature close buttons now use `.ui-close`: BOM, Constraints, Find and Replace, Library dialog and panel, Nets, Messages, PCB List, Navigator, Filter, Scripting, View Configuration, Selection Memory, Minimap, Variants, Clipboard and History. The shared rule moved from `polish.css` and `ui/history-close.css` into `shell/ui/components.css`. The feature classes keep only placement. | `tests/ui/browser-ui-snapshots.cjs`: identical pixels and computed styles on every surface in light, dark and touch. |
| Chips | The Properties Selection Filter, the settled chip face, now uses `.ui-chip`. Its private rules in `pcb-edit.css` are gone. | Identical pixels and computed styles on the PCB and schematic editors in light, dark and touch. `browser-editor-chrome.js` passes. |
| Editor chips, badges and close buttons | Decision 3: the PCB multi-selection kind chips, Signals kinds, tags and parts, naming chips, key-binding chips and generic-part gates are `.ui-chip`. Decision 4: Constraint Manager Pass/Fail, naming status, the default-stack note, via-stack defaults, stale via fences, the DRC Fix tag, pour states and the problem inspector's severity are `.ui-badge`. The problem inspector, Insights card, MCAD panel and placement hint close with `.ui-close`, and the inspector's arrows are `.ui-icon-button`. | Snapshots: the PCB editor, Constraints and Nets change only where a decision applies. |
| Editor search fields | Decision 7: Nets, Messages, Navigator, Constraint Manager, Online DRC, the rule editor's finders, Signals, Keyboard Shortcuts, the swap picker and the calculation sheet's reference finder are static `.ui-search` markup that `WaffleUIKit.adoptSearch` completes. | Snapshots: Nets, Messages, Navigator and Constraints gain only the magnifier. |
| Editor rows, notices, fields and empty states | Decision 8: the autorouter's unrouted list and the swap picker are `.ui-row`s; the drawing check and approximate rule sets are `.ui-notice`; drawing inspector fields are `.ui-field`; eight editor empty states are `.ui-empty`. | Surfaces outside the snapshot suite. |

| Toasts | `WaffleToast` draws `.ui-toast` (moved from `nav.css` into `shell/ui/components.css`). Its kind is a status dot, and the coloured left stripe is gone (decision 2). | Gallery and toast captures in light, dark and touch: only the stripe and the dot differ. |
| Loaders | `.ui-spinner` turns and the indeterminate `.ui-progress` sweeps, and both hold still under reduced motion (decision 1). The status bar's opening progress is now `.ui-progress` (`editor-files.js`). | Reduced-motion captures are unchanged. The status bar track now uses the library's soft fill instead of `--line-strong`. |
| Icon buttons | `.tool` is 24 px with the control radius (decision 5). The Library dialog's close button and the extension panel's close button are `.ui-icon-button`. | The Library close button is unchanged (23 × 23, 6 px radius). |
| Search fields | The Library dialog's search and the Change table's search are `.ui-search`. The kit adopts static `.ui-search > input` markup on focus, adding the clear button, the count and Escape. The Change table counts its matches (decision 7). | The Library dialog's magnifier moves inside the field, and a clear button appears once there is text. |
| Badges | The Change table's severity labels (`.rev-sev`) are `.ui-badge` (danger for electrical, warning for layout, neutral for cosmetic) (decision 4). Its export buttons lose their grey outline and take the soft-fill `.ui-button` face. | Not covered by the snapshot surfaces. The Change table needs a Git history. |
| Project chips | `.bom-chip`, the BOM hint chip, `.lib-chip` (Library panel filters, symbol and gate toggles), `.eco-chip`, the Visual Diff severity and change-type filters, the Review Changes filters and the collaboration peer chips are `.ui-chip` (decision 3). A status that the old tint carried is a `.ui-dot` inside the chip. Small actions that were drawn as chips are small `.ui-button`s. | Project surfaces in light, dark and touch: only chip faces changed. |
| Project badges | `.ext-chip`, `.ext-pill`, the Developer and Installed badges, `.gp-chip`, `.mg-chip`, `.revisions-chip`, `.bom-badge`, `.bomopt-tag`, the `.lib-badge` state marks, `.cat-tag`, `.eco-badge-*`, `.rel-chip`, `.rc-badge`, `.clip-badge` and the start page's recent-project badge are `.ui-badge` with a tone (decision 4). `.cat-badge`, `.dv-badge` and the Library panel's placement and issue counts are `.ui-count`. | Only the badge faces changed: no outline, 16 px, status ink on its tint. |
| Project search fields | Preferences, the start page, Clipboard History, the Git picker, Visual Diff, the Library panel, BOM, Variants, ECO, Review comments, the theme editor and the shortcuts sheet use `.ui-search`; the kit adopts them. Clipboard History, Visual Diff and the theme editor count their matches (decision 7). | The private search boxes (`.prf-search-box`, `.sp-filter`) lose their own face. |
| Clipboard buttons | Clipboard History's Pinned filter and Paste are small soft-fill `.ui-button`s (decision 6). | The grey outline is gone. |
| Project progress | The welcome checklist meter and the Visual Diff comparison bar are `.ui-progress`. | The bar no longer eases between values. |
| Switcher | The Ctrl+Tab document switcher is a `.ui-popover` (`--elev-2`, was `--elev-3`) with `.ui-row` options. The welcome page's selects are `.ui-field`. | Rows family (decision 8). |
| Fab tab strip | Fabrication Outputs' view tabs use the library strip (`.ui-tabs[data-strip]`); `.fab-tabs` keeps only its margin. | The strip gains the `--panel-head` band. |
| Second decisions (2026-11-23) | 1: the read-only revision banner and the recovery storage warning are `.ui-notice[data-floating]`; the dead compatibility banner rules are gone. 2: presence badges and extension monograms are `.ui-avatar`; the template layer count is `.ui-overlay-label`. 3: `.ui-icon-button` draws in `--ink`; the Projects actions and Clipboard History's item buttons are `.ui-icon-button`. 4: net, layer, theme, logo, welcome, VS Code import, rich-text and table colours set `--swatch` (cell borders `--swatch-<edge>`); the lint accepts `var(--swatch)` and now also catches `.style.setProperty` faces. 5: `.tool` hovers with `--button-face-hover`. 8: the Nets, Navigator and Signals counts are in their search fields. | Before and after captures in light, dark and touch for each surface. Only the faces the decisions name changed; a docked Nets or Signals heading that held only its title and close button now hides under the dock tab. |
| Editor strips, lists and completions | The Board Shape, Layer Stack, Signal Integrity, Signals, via fence and View Configuration switchers are `.ui-tabs[data-strip]`. The autorouter strategies are `.ui-row[aria-checked]` radios. Fourteen selection lists (component classes, swap picker, part matches, placeholder candidates, layer sets, pours, board and library rule sets, rule classes, impedance profiles, via templates) follow the lazy-list markup contract, and the math, design-field and package suggestions are `.ui-select-list[data-completion]`. `tests/maintenance/ui-library-lint.py` now accepts a listbox built on that contract and self-tests both kinds. | Snapshots: View Configuration and Rule Sets change only in the strip and list faces. |
| Properties rows (2026-11-27) | Properties (`#inspector`) builds every row from `.ui-prop-row`: the shared builders in `editor.js` and `nav-common.js` and the rows of the PCB selection, part, pad, via, text, board-drawing, bus-route, support-placement, schematic object, part text, sheet, document and drawing inspectors. One caption column (84 px, shrinking on a dock narrower than 224 px); fields, selects, numbers and segmented controls fill the value column; units sit inside the number's box (`(mm)` and `(°)` left the captions, the field names keep them); read-only values are one regular-weight line with the full text as a tooltip; checkboxes for immediate settings are switches at the column start; 12 px side padding (`--ui-panel-pad`). A placed component and a track are grouped (component: its designator with Show in schematic as an icon button, Placement with a Top/Bottom segmented Side, Show on board, 3D body, Parameters; track: Track, Mask expansion). Rows keep a fixed order whichever lazy module loads first. The `#inspector .field-row`, `.property-row` and checkbox-row rules are gone. | Gallery specimens for the unit inside the field, a segmented control, switches at the column start and a truncated value. Not yet captured in the running app. |
| Dock strips and panel headers (2026-12-01) | Approved: every dock strip has one face, the editor chrome strip (`components.css`); the per-group switch to it (`editor-chrome-tabs`, keyed on the startup panels) is gone, so Navigator, Nets, Messages and the rest match Properties. Panel headers no longer repeat the tab: one rule in `dock.css` hides each docked panel's header title, count and ×; the strip shows no counts (the user's decision: Components, Comments and Clipboard counts are not shown; Clipboard's pin badges stay). What is left is the toolbar row (Components' Place component, Clipboard's Clear, PCB List's selects). History, Signals, Query and Ask AI keep their views as tabs in a row under the dock strip, starting with the tabs. The per-panel rules for Messages and Calculators are gone, and so is the collapse of Projects and Components from their old title bars (`shell.js`). | `browser-panel-chrome.js` (one strip face, headers, no counts), `browser-ui-gallery.cjs`; snapshots change in the dock strips and the panels' first rows. |
| Closable tabs and the counted overflow (2026-12-01) | Approved: a dock tab's × takes no room (`.ui-tab-close` in `controls.css`): tabs are as wide as on 0.8.3 (Properties 85 px, Components 98 px) and never change width; the × shows over the label's end only on hover and keyboard focus (touch: on the selected tab), so every label reads at rest. A strip short of room shrinks its tabs to an ellipsis (about eight characters, ≈80 px), then moves the last ones behind the counted overflow button (`.ui-overflow-button`, `#i-chevrons`); the ⋯ menu lists only the group's panels. | `browser-panels-menu.js` (widths at rest, on hover and selected; shrink; the counted overflow), the gallery's dock strip specimens. |
| Dock tabs for every group (2026-12-01) | Approved: a panel alone in its group gets the same tab strip as a group of several (a normal-width tab, its ×, the ⋯ at the end; dragged by its tab), and a heading that only repeats the tab's name hides (`dock.css`; Messages hides its repeated title in every width). Projects is titled by its tab (the editor chrome face, medium weight), like Properties and Components. A floating window's tab strip is its only title bar: Dock before the ⋯, its empty space moves the window, arrows and Alt+arrows still move and resize it from the keyboard; the separate `.dock-float-bar` is gone. Projects, Properties and Components close like every panel (tab ×, Delete, Window › Panels), reopen from Window › Panels and the Projects panel / Properties panel / Components panel commands, and the saved layout lists the closed ones. Each group carries a visually hidden `h2` naming its front panel for the outline. | `tests/editor/browser-panel-chrome.js` (lone tabs, the floating title row), `browser-panels-menu.js` (closing and reopening the startup panels), `dock.cjs` (the layout model and the old Default's migration); snapshots change only in the dock strips. |
| Tool chrome in the dock strip (2026-12-04) | Approved: a tool's dock tab strip is its title bar and carries its chrome, so a floating tool has one bar. `WaffleDock` gives every strip two slots, empty for any other panel: `.ui-tool-strip-lead` after the tabs and `.ui-tool-strip-end` before Dock and ⋯ (`components.css`). The front tool's Float and Pop out sit in the end slot; in a floating window and in the bottom bar the status badge sits in the lead slot and the header actions in the end slot, and the tool has no header row. A side bar keeps the badge and the header actions in a row under its tabs. The tool header's own Dock icon is gone (a float's strip already has Dock). Float and Pop out count against the strip's room, so a narrow side bar moves a tab behind the counted overflow sooner while a tool is in front. The badge gives way before a tab drops below its minimum width, and the strip answers the tool's `ui-tool` container queries while it holds a tool's chrome. Header actions are as tall as the strip's other controls (`--ctl-h-sm`, no block padding), whatever they hold: ECO's Sync Settings, an icon beside a label, was 28 px in a 32 px strip. | `tests/ui/browser-tool-surface.cjs` (one bar in a float and in the bottom bar, the row in a side bar, nothing left behind by a hidden or closed tool), `browser-tool-window.cjs` (the chrome follows the tool into its window), the gallery's tool surface specimens; snapshots do not change (the slots are empty without a tool). |
| Messages face (2026-11-23) | The Problems domain filters (Schematic, Layout, Fab sign-off, Waived) are `.ui-chip` toggles. The view tabs, the class counters, the time and number columns and the net-pair rows use the UI font (`--font-ui`, tabular figures for numbers) instead of the monospace face, so every source's rows and the panel's head read in one face. | `tests/editor/browser-messages-fonts.js`: one family in the panel; one message, detail and number font across sources. Captures in light, dark and touch. |
| Shared sheet, tool and dock classes | Renamed `.bom-*` / `.cm-*` editable grid shell classes to `.ui-sheet-*` (`shell/ui/spreadsheet.css`), `.pdn-*` / `.thm-*` analysis panel classes to `.ui-tool-*` (`shell/ui/analysis-panels.css`), and `.panel-clip` / `.panel-history` / `.panel-rc` dock list-panel classes to `.ui-dock-*` (`shell/ui/history-panels.css`), deleting the duplicate legacy selectors. | `css-tokens.py`, `ui-library-lint.py`, `single-owner.py`, `startup-budget.py`, and browser surface comparisons across all seven surfaces. |
| UI font order and rename leftovers (2026-11-27) | `--font-ui` lists the macOS system faces first (`-apple-system`, `BlinkMacSystemFont`, then `"Segoe UI"`), so a Mac or Linux machine with Segoe UI installed still gets its native face; Windows keeps Segoe UI, and `system-ui` stays after it so Chinese, Japanese and Korean Windows locales keep Segoe UI. Keycaps use `--font-ui` (the separate `--shortcut-font` copy is gone). The Constraint Manager toolbar is `.ui-sheet-toolbar`; the Comments panel's empty state and close button are `.ui-dock-empty` and `.ui-close.ui-dock-close`, like Clipboard and History. | `css-tokens.py`, `ui-library-lint.py`, `single-owner.py` (its dock-shell guard now watches `.ui-dock-panel`), computed-style comparison of the Constraint Manager and Comments against `main`. |
| Properties history control (2026-11-26) | "Who changed this?", a `<button>` drawn as monospace link text, is now "Show history": a small quiet `.ui-button` with the `history` icon. It shows only when the project's file is in a Git repository (a yes is remembered per history binding; a no for 15 s, so a first commit shows it; a failed read is asked again); opening any Altium or KiCad file binds it for history, so the old gate also showed it outside Git. The revision and History links inside the credit sentence stay inline links. | `tests/history/blame.cjs`; `tests/real-repos/git-workflows.js` and the macOS harness press the new control. |
| Library redesign (2026-11-26) | Added `#i-filter` to `index.html`, vertical `.ui-split[data-orientation=vertical]` and `.ui-row-icons` to `components.css`, and composable `icon` support in `kit.js`. Migrated the docked Library tab, shared rows, parameter facets popover and shared inspector (`library-ui.js`), Library workspace editor tab (`library-workspace.js` on `WaffleDocViews` + `WaffleWindowedTable`), Quick Place (`#palette` `library` scope), Place › Component (`catalogue.js`), and Symbol/Footprint editors (`symbol-editor.js`, `footprint-editor.js`) to shared UI library components. | `css-tokens.py`, `ui-library-lint.py`, `startup-budget.sh --static`, `headless-inventory.py`. |

## Still to migrate

These sites still draw their own face. They differ from the settled face, so moving them would change how they look and needs the user's approval. The [UI inventory](ui-inventory.md) lists every class.

| Family | Sites | Difference from the library |
| --- | --- | --- |
| Chips | `.thp-chip` (a colour swatch, not a chip) and others | Many are pills (`--r-pill`), several use accent or tint fills when on (`--tint-accent`, `--selection` with an accent border), and heights vary from 16 to 24 px. |
| Avatars and overlay labels | The collaboration roster and toolbar faces (`.collab-face`, `#collab-more`, 24 px with a `currentColor` border) and Clipboard History's kind label (`.clip-kind`, over the thumbnail) | Same families as `.ui-avatar` and `.ui-overlay-label`, but not named in the 2026-11-23 decisions (proposal). |
| Icon buttons | `.dv-tool` | Their own sizes and radii; `.ui-icon-button` is 24 px with a 6 px radius. |
| Empty states | 14 module `*-empty` classes listed in `polish.css`, plus about 20 more (`inventory`) with their own margins | Margins and font sizes (11 or 12 px) differ. New code uses `.ui-empty`. |
| Search fields | `.sheet-overview-search` | Without the library field: no clear button or match count. |
| Progress | `.tut-meter` | Radius and track colour differ from `.ui-progress`. |
| Section headers | 55 `*-head`/`*-heading` classes | Sizes and weights vary. Some sit in bordered boxes. |
| List rows | 67 `*-row`/`*-item` classes. The Projects tree (`style.css`) and Library rows (`.lib-row`) are settled. | Heights with a mouse (20–28 px), selection fills and hover rules vary. |
| Data swatches | Datasheet display and worker sources | The lint checks the authored `.mjs` inputs and verifies the generated, ignored `datasheet-worker-source.js` bundle. PDF.js annotation colours stay in the pinned vendor source. |
| Editable grids | `.cm-cell`, `.cm-editor`, `.rules-matrix input.is-set`, `.erc-matrix` buttons, `.erc-level` selects | Cell editors and the ERC matrix. `shell/ui/spreadsheet.css` does not cover them yet. The ERC severity colours are theme tokens (`--erc-*`), not data, so they stay in CSS rather than `--swatch`. |

## Settled faces

The user kept these appearances on 2026-11-23. Their shared library recipes preserve the established geometry and interaction. The UI lint tracks any explicit exceptions in `tests/maintenance/ui-library-legacy.json`.

| Surface | Sites | Settled behavior |
| --- | --- | --- |
| Editor chrome | Dock tabs and their close (`.dock-tabs`, `.dock-tab-close`), pane tabs and their close (`.pane-tabs`, `.pane-close`), the split button (`.split-button`), the view-tab close (`.view-tab-close`), the layer tab's drawing mark (`.layer-tab.is-drawing`) | Settled chrome, covered by `browser-chrome-pixels.js`; 20 px close buttons with a 2 px radius. |
| Tool bars on content | The 3D view bar's buttons (`.v3d-btn`) and the rich-text tool buttons (`.rn-tools`) | Text and tool buttons drawn over the 3D view and over a text frame. |
| Boxed tab strips | Constraint Manager's `.cm-tabs` and the BOM's `.bom-tabs` | Boxed strips in settled dialogs. New tab strips use `.ui-tabs[data-strip]`. |
| Class selects | The Nets panel's class select (`.nets-tools select`) and the PCB List's selects (`.pl-head select`) | Compact selects in dense panel toolbars. |
| Change table rows | The Board Revisions change table's rows | 38 px rows with two lines (the object and its change), not 24 px `.ui-row`s. |
