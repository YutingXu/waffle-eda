# Dialog inventory

Each row names the source that owns the surface. Several workflow outcomes can use the same construction site. The **Sites** column counts code or markup locations, including the shared constructors.

Modal forms can submit with Enter where the workflow supplies a default action. Modeless dialogs and anchored popovers keep the canvas available. Confirmations and action footers end with the primary action on every platform. Find and Replace keeps its commands grouped in workflow order. OS-owned alerts and file pickers keep their host layouts and keyboard conventions.

Design Rule Check results appear in the Messages dock. The Dock surface inventory covers that panel.

## Dialog and popover construction

| Source | Kind | Sites | Surface |
| --- | --- | ---: | --- |
| app/shell/workbench/about.js | modal | 1 | About Waffle EDA and Licenses and notices |
| app/packages/ai-assistant/ai.js | modal | 1 | AI integration and proposed edit review |
| app/packages/import-export-altium/altium-project-export.js | modal | 1 | Export Altium project |
| app/packages/annotate/annotate.js | modal | 1 | Annotate schematics |
| app/packages/pcb-placement/autoplace.js | modal | 1 | Auto Place proposal and Plan Power Planes |
| app/packages/pcb-autorouter/autorouter.js | modal | 1 | Autorouter |
| app/packages/schematic-authoring/blocks.js | modal | 1 | Layout blocks, Save layout block and Place layout block |
| app/packages/pcb-editing/board-shape-ui.js | modal | 1 | Board perimeter |
| app/packages/bom/bom.js | shell | 1 | Bill of materials |
| app/packages/pcb-routing/bus-route.js | modal | 1 | Interactive bus routing |
| app/packages/calculations/calculation-sheet.js | modal | 1 | Apply calculation to a part, Place calculation and Edit calculation |
| app/packages/schematic-authoring/channels.js | popover | 2 | Repeat as channels card and channel group card |
| app/packages/editor-tools/clip-history.js | modal | 1 | Clipboard history |
| app/packages/collab-ui/collab-presence.js | modal | 2 | People here, Collaboration, save before joining, local network access, Live Session and host restore progress |
| app/packages/editor-tools/command-bar.js | modeless | 1 | Coordinate entry |
| app/packages/library/component-swap.js | modal | 1 | Swap component, library replacement and variant picker |
| app/packages/drc/constraints.js | modeless | 1 | Constraint Manager |
| app/packages/datasheets/datasheet-reader.js | popover | 1 | Datasheet snip preview |
| app/packages/review/design-review.js | modal | 1 | Export Design |
| app/packages/history-diff-merge/diff-view.js | popover | 1 | Comparison display options |
| app/packages/drawings/drawing.js | modal | 1 | New drawing, drawing view or table, and place or edit drawing text |
| app/packages/drc/drc-fixes.js | popover | 1 | Suggested fixes |
| app/packages/schematic-authoring/dynamic-symbol.js | modal | 1 | Dynamic Connector Pins |
| app/packages/eco-netlist/eco.js | modal | 1 | Sync Settings |
| app/shell/project-io-staging/editor-files.js | modal | 1 | Import report, text prompt and file compatibility confirmation |
| app/shell/commands-keymap/editor-key-dialogs.js | modal | 1 | Grid picker |
| app/packages/erc/erc.js | modal | 1 | Project options |
| app/shell/extension-host/extension-dev.js | modal | 1 | Set up an extension development server |
| app/shell/extension-host/extension-dev.js | modeless | 1 | Extension development console |
| app/shell/extension-host/extension-registry.js | modal | 1 | Extension gallery |
| app/shell/extension-host/extensions.js | modal | 2 | Extension UI prompts and extension manager |
| app/shell/extension-host/extensions.js | modeless | 1 | Extension-contributed dialogs |
| app/packages/fab-outputs/fab-outputs.js | modal | 1 | Fabrication outputs |
| app/packages/fab-outputs/fab-presets.js | modal | 1 | Fab preset |
| app/packages/fab-outputs/fab-profiles.js | modal | 1 | Fab profiles |
| app/packages/pcb-autorouter/fanout.js | modal | 1 | Fanout |
| app/packages/editor-tools/find-replace.js | modeless | 1 | Find and Replace Text |
| app/shell/project-io-staging/foreign-draft-ui.js | modal | 1 | Close or restore a foreign project draft |
| app/packages/history-diff-merge/git-picker.js | modal | 1 | Choose a revision |
| app/packages/pcb-stackup/hdi.js | modal | 1 | HDI Via Setup |
| app/packages/translator-worker/import-worker-client.js | modal | 1 | Choose design files |
| app/shell/canvas-host/input-diagnostics.js | modeless | 1 | Input Diagnostics (Help › Troubleshooting) |
| app/index.html | modal | 2 | Command palette in palette.js and Component library in editor.js |
| app/packages/insights/insights-ui.js | popover | 1 | Insight details |
| app/packages/editor-tools/find-similar-dialog.js | modal | 1 | Find Similar Objects on boards and schematics |
| app/shell/commands-keymap/keymap-editor.js | modal | 1 | Keyboard shortcuts editor |
| app/packages/pcb-editing/layer-sets.js | modal | 1 | Layer sets |
| app/packages/pcb-routing/length-tuning.js | modal | 2 | Length properties and Length tuning |
| app/packages/library/library-editor.js | shell | 1 | New component |
| app/packages/library/library-panel.js | factory | 2 | Editors, wizards, library sources and component management listed below, and the Symbol and Footprint Editor tabs (a non-modal dialog in a document view) |
| app/packages/library/library-ui.js | popover | 1 | Library parameter filters (the Library panel and the Library tab) |
| app/packages/editor-tools/logo-creator.js | modal | 1 | Logo Creator |
| app/packages/notebook-authoring/math-editor.js | modal | 1 | Insert or edit an equation |
| app/packages/mcad-dxf/mcad-panel.js | modal | 1 | Mechanical collaboration prompts |
| app/packages/history-diff-merge/merge-ui.js | modal | 1 | Resolve merge conflicts |
| app/packages/schematic-authoring/multichannel.js | modal | 1 | Multichannel Manager and Copy Room Formats |
| app/packages/notebook-authoring/notebook-image-ui.js | modal | 1 | Image or PDF region selection and Edit image |
| app/packages/editor-tools/paste-special.js | modal | 1 | Paste Special and Paste Array |
| app/packages/pcb-editing/pcb-draw.js | modal | 1 | PCB placement properties |
| app/packages/pcb-editing/pcb-selection-inspector.js | modal | 1 | Design rule checks |
| app/packages/pcb-editing/pcb-selection-inspector.js | popover | 1 | Snap options |
| app/packages/pcb-editing/pin-swap.js | modeless | 1 | Automatic Net/Pin Optimizer |
| app/packages/pcb-pours/polygon-pour.js | modal | 1 | Polygon Pour |
| app/shell/prefs-theme-i18n/prefs.js | modeless | 1 | Preferences (its Toolbars page is app/shell/workbench/toolbars-page.js, registered by app/shell/workbench/bars.js) |
| app/packages/fab-outputs/print.js | modal | 1 | Print and Export PDF |
| app/packages/fab-outputs/print-report.js | modal | 1 | Print and Export PDF for reports (BOM, Messages, comparison) |
| app/shell/project-io-staging/project-archive-ui.js | modal | 2 | Archive and project file selection |
| app/shell/project-io-staging/project-windows.js | modal | 1 | Project window location |
| app/shell/project-io-staging/recover.js | modal | 1 | Recover unsaved work, Recover and Crash Diagnostics |
| app/packages/library/related-parts.js | modal | 1 | Related components |
| app/shell/project-io-staging/release-ui.js | modal | 1 | Release |
| app/packages/review/review-annotate.js | popover | 1 | Add comment on canvas |
| app/packages/review/revision-panel.js | modal | 1 | Change table |
| app/packages/history-diff-merge/revisions-ui.js | modal | 1 | Project Revisions |
| app/packages/drc/rule-sets.js | modal | 1 | Design rule sets |
| app/packages/drc/rules.js | modal | 1 | Rules and Constraints Editor |
| app/packages/schematic-authoring/sch-object-forms.js | modal | 1 | Place sheet symbol and Add sheet entry |
| app/packages/schematic-authoring/sch-place.js | popover | 1 | Placement properties when a dock is unavailable |
| app/shell/commands-keymap/scripting.js | modal | 1 | Save script |
| app/packages/editor-tools/selection-memory.js | popover | 1 | Selection Memory |
| app/packages/widgets/sheet-widget-editor.js | modal | 1 | Edit sheet widget |
| app/packages/pcb-stackup/stackup.js | modal | 1 | Layer Stack Manager |
| app/shell/workbench/start-page.js | modal | 1 | New project and project templates |
| app/packages/mcad-dxf/step-export.js | modal | 1 | Export 3D model |
| app/packages/stress/stress.js | shell | 1 | Component stress |
| app/packages/pcb-placement/support-placement.js | popover | 1 | Support component placement |
| app/packages/library/symbols.js | modal | 1 | Symbol styles and skipped mappings report |
| app/packages/tables/table-editor.js | modal | 1 | Edit full table |
| app/packages/pcb-editing/teardrops.js | modal | 1 | Teardrops |
| app/shell/prefs-theme-i18n/theme-editor.js | modal | 1 | Theme editor and customization |
| app/shell/prefs-theme-i18n/theme-picker.js | modal | 1 | Quick theme picker |
| app/shell/ui/dialog.js | factory | 1 | Shared dialog builder for the shell workflows listed below |
| app/shell/ui/kit.js | popover | 1 | Shared popover frame (K.popover); each feature places it |
| app/packages/editor-tools/variants.js | modal | 1 | Variants |
| app/packages/pcb-stackup/via-stubs.js | modal | 1 | Via stub report |
| app/packages/pcb-stackup/viastack.js | modal | 2 | Via stack and Via templates |
| app/shell/navigation/view-config.js | popover | 1 | View Configuration |
| app/packages/view3d/view3d.js | popover | 1 | 3D view options |
| app/packages/onboarding-compat/vscode-keys.js | modal | 1 | Import VS Code keybindings |
| app/packages/onboarding-compat/vscode-theme.js | shell | 2 | Import VS Code colour theme and Import VS Code keybindings |
| app/packages/pcb-routing/xsignals.js | modal | 1 | xSignals Wizard |
| app/packages/annotate/pcb-annotate.js | modal | 1 | Positional re-annotate PCB and Board-level channel designators |
| app/packages/drawings/drawing-titleblock-ui.js | modal | 2 | Title Block Editor and Drawing Templates |
| app/packages/drc/testpoint-manager.js | modal | 1 | Testpoint Manager |
| app/packages/schematic-authoring/parameter-manager.js | modal | 1 | Parameter Manager |
| app/packages/schematic-authoring/sheet-sync.js | modal | 1 | Synchronize Sheet Entries and Ports |
| app/packages/spice/spice-import-ui.js | shell | 1 | Import vendor SPICE model |

## Tool surfaces

Eight CAD tools open on the tool surface (`WaffleShell.openTool`) instead of a dialog. A tool floats, docks beside the editor or tears off into its own window, and stays open while the design changes. Each row is an `openTool` call. Panelize has two: the tool itself, and the request a Mirror window forwards to the Writer.

| Source | Kind | Sites | Surface |
| --- | --- | ---: | --- |
| app/packages/eco-netlist/eco.js | tool | 1 | Update PCB from Schematics and Update Schematics from PCB |
| app/packages/panelize/panel-ui.js | tool | 2 | Panelize |
| app/packages/pcb-editing/board-shape-ui.js | tool | 1 | Board Shape |
| app/packages/pcb-editing/component-classes.js | tool | 1 | Component Classes |
| app/packages/pcb-editing/via-fence.js | tool | 1 | Via Fencing |
| app/packages/pdn/pdn-view.js | tool | 1 | PDN analyser |
| app/packages/si/si.js | tool | 1 | Signal integrity |
| app/packages/thermal/thermal-view.js | tool | 1 | Thermal analysis |

## Shared shell workflows

| Source | Kind | Sites | Surface |
| --- | --- | ---: | --- |
| app/packages/schematic-authoring/altium-tools.js | shell | 1 | Align Objects |
| app/packages/schematic-authoring/channels.js | shell | 1 | Delete or cut in a linked channel |
| app/packages/ai-assistant/ai-ui.js | shell | 2 | Ask AI: clear activity and forget a provider key |
| app/shell/workbench/workspace-tools.js | shell | 1 | Review changes, shared by AI suggestions and macro replays |
| app/packages/slides-views/links-ui.js | shell | 4 | Links: target picker, remove link, broken link and open link |
| app/packages/macros/macros-ui.js | shell | 4 | Macros: delete, import, run parameters and export |
| app/packages/query/query-ui.js | shell | 2 | Query: save or rename a saved group and delete it |
| app/shell/project-io-staging/window-commands-ui.js | shell | 2 | Windows (butter.windows) and Pending edit review |
| app/shell/workbench/context-menu.js | shell | 1 | DRC rule explanation |
| app/shell/project-io-staging/leave-project.js | shell | 1 | Save before leaving or closing a project |
| app/packages/pcb-editing/component-classes.js | shell | 1 | Rename component class |
| app/packages/datasheets/datasheet-reader.js | shell | 2 | Download a datasheet and Embed a datasheet |
| app/shell/navigation/doc-tabs.js | shell | 1 | Save before closing one or more document tabs |
| app/shell/workbench/dock.js | shell | 3 | Save current layout, Workspace layouts and Move panel |
| app/packages/drc/drc-inspector.js | shell | 1 | Waive Problem |
| app/packages/drc/drc-waivers.js | shell | 2 | Waive Violation and DRC Waivers |
| app/packages/editor-tools/drop-ui.js | shell | 1 | Approve drop (butter.drop): large files and STEP models that change a shared footprint |
| app/shell/project-io-staging/folder-project-ui.js | shell | 2 | Private draft recovery, missing or externally changed files, dependent saves and saved conflict review |
| app/packages/history-diff-merge/git-picker.js | shell | 3 | Commit staged project files, retry a comparison and set up the Waffle merge driver |
| app/packages/history-diff-merge/history-entry.js | shell | 1 | Retry opening History |
| app/packages/history-diff-merge/history-view.js | shell | 1 | Create Git branch at a commit |
| app/shell/project-io-staging/import-save-view.js | shell | 1 | First Save for imported Altium, KiCad, EAGLE and EasyEDA designs |
| app/shell/project-io-staging/native-member-ui.js | shell | 1 | Standalone library component details and editing |
| app/shell/prefs-theme-i18n/prefs-controls.js | shell | 2 | Confirm Restore Defaults and enable selected settings from imports |
| app/shell/prefs-theme-i18n/prefs-storage.js | shell | 1 | Confirm Reset all settings |
| app/shell/navigation/project-connections.js | shell | 1 | Project connections |
| app/packages/fab-outputs/release-odb.js | shell | 1 | ODB++ fidelity report (butter.odb) |
| app/packages/spice/sim-menu.js | shell | 1 | Simulate |
| app/shell/workbench/start-page.js | shell | 1 | Offline Getting started guide |
| app/shell/workbench/update-check.js | shell | 1 | Check for Updates |
| app/packages/onboarding-compat/welcome.js | shell | 1 | Customise Waffle |
| app/shell/workbench/whats-new.js | shell | 1 | What’s New |
| app/packages/fab-outputs/pick-and-place.js | shell | 1 | Pick-and-place centroids and rotation offsets |
| app/packages/schematic-authoring/sch-templates.js | shell | 1 | Sheet templates and title block |
| app/shell/prefs-theme-i18n/adaptive-prefs.js | shell | 1 | Clear all learned data |
| app/packages/review/design-review.js | shell | 1 | Board connectivity |
| app/packages/history-diff-merge/diff-view.js | shell | 2 | Compare picker and stale comparison review |
| app/packages/history-diff-merge/history-panel.js | shell | 2 | Leave the live session and Restore for everyone |
| app/packages/history-diff-merge/merge-ui.js | shell | 1 | Merge conflict guidance and exact saved versions |
| app/packages/history-diff-merge/revisions-ui.js | shell | 1 | Revision picker |
| app/packages/review/review-comments.js | shell | 1 | Add Comment to a review |
| app/packages/history-diff-merge/visual-history.js | shell | 1 | Create Git branch from a selected commit |
| app/packages/library/generic-parts-ui.js | shell | 5 | Place generic component and Place placeholder (one picker), Connector and header generator or Edit connector, Bind to a manufacturer part, Finalise and Add a part of a dynamic connector |
| app/packages/group-library/group-library-ui.js | shell | 5 | Group library, Propose a component revision, Propose naming conventions, Review proposal and Component history |
| app/packages/library/library-diff.js | shell | 1 | Update a component from its library |
| app/packages/library/library-families-ui.js | shell | 2 | Component families, and Add package or Attach footprint or symbol |
| app/packages/library/placeholder-ui.js | shell | 2 | Resolve a placed placeholder, and Resolve placeholder when there is none to resolve |

## Library dialog workflows

| Source | Kind | Sites | Surface |
| --- | --- | ---: | --- |
| app/packages/library/footprint-editor.js | shell | 1 | Footprint editor and Symbol editor (as dialogs; as document tabs they are Library editor surfaces) |
| app/packages/library/footprint-wizard.js | shell | 2 | IPC-7351B footprint wizard and Batch footprints |
| app/packages/library/library-panel.js | library | 8 | Symbol Editor and Footprint Editor (as dialogs, through editorSurface), update placed parts, check a library file or project, manage family memberships, Save to a library, Library sources and Add alternate footprint |
| app/packages/library/library-sources-ui.js | library | 4 | Save to folder, KiCad 3D model folders, Import library components and Get KiCad libraries |
| app/packages/library/symbol-wizard.js | shell | 1 | Symbol wizard |

## System-owned prompts and pickers

Native alerts, save/open/directory pickers, WebView confirmation and file input choosers are presented by the operating system or browser. They include the desktop Save/Don't Save/Cancel sheet, project and attachment pickers, stale-source decisions, recovery and hang prompts, and external-tool location dialogs. Browser confirmation calls cover the existing discard, delete, and reset questions in the release, symbol, footprint, library, shortcut, recovery, and layer-stack editors.

The native owners are [macOS main](../native/macos/main.swift), [Linux host](../native/linux/waffle.py), [Windows host](../native/windows/src/Win/MainWindow.cs), and [Windows confirmation dialogs](../native/windows/src/Win/Dialogs.cs).
