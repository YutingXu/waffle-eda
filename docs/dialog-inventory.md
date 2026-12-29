# Dialog inventory

Each row names the source that owns the surface. Several workflow outcomes can use the same construction site. The **Sites** column counts code or markup locations, including the shared constructors.

Modal forms can submit with Enter where the workflow supplies a default action. Modeless dialogs and anchored popovers keep the canvas available. Confirmations and action footers end with the primary action on every platform. OS-owned alerts and file pickers keep their host layouts and keyboard conventions.

Design Rule Check results appear in the Messages dock. The Dock surface inventory covers that panel.

## Dialog and popover construction

| Source | Kind | Sites | Surface |
| --- | --- | ---: | --- |
| app/packages/schematic-authoring/blocks.js | modal | 1 | Save layout block and Place layout block |
| app/packages/bom/bom-ui.js | shell | 1 | Bill of materials |
| app/packages/calculations/calculation-sheet.js | modal | 1 | Apply calculation to a part |
| app/packages/calculations/calculation-sheet.js | shell | 1 | Place calculation and Edit calculation |
| app/packages/schematic-authoring/channels.js | popover | 1 | Channel group card |
| app/shell/project-io-staging/editor-files.js | modal | 1 | Import report and file compatibility confirmation |
| app/packages/erc/erc-ui.js | shell | 1 | Project options |
| app/shell/extension-host/extensions.js | modal | 1 | Extension UI prompts (input, pick, confirm, write and review) |
| app/shell/canvas-host/input-diagnostics.js | modeless | 1 | Input diagnostics (Help › Troubleshooting) |
| app/index.html | modal | 1 | Command palette in palette.js |
| app/packages/insights/insights-ui.js | popover | 1 | Insight details |
| app/packages/library/library-editor.js | shell | 1 | New component |
| app/packages/library/library-panel-ui.js | factory | 1 | The Symbol and Footprint editor tabs (a non-modal dialog in a document view) |
| app/packages/schematic-authoring/multichannel-ui.js | modal | 1 | Copy room formats |
| app/packages/editor-tools/paste-special.js | modal | 1 | Smart paste |
| app/packages/pcb-pours/polygon-pour-ui.js | modal | 1 | Polygon pour |
| app/shell/prefs-theme-i18n/prefs.js | modeless | 1 | Preferences (its Toolbars page is app/shell/workbench/toolbars-page.js, registered by app/shell/workbench/bars.js) |
| app/shell/project-io-staging/recover.js | modal | 1 | Recover unsaved work |
| app/packages/drc/rule-sets.js | shell | 1 | Design rule sets |
| app/packages/drc/rules-editor.js | modal | 1 | Rules and Constraints Editor |
| app/packages/drc/rules-editor.js | shell | 1 | Clearance between boards |
| app/packages/assemblies/assembly-dialogs.js | shell | 10 | The Assembly tab: Add board or product, Add loose part, Connect boards, Copy pairing to other boards, Connector joint statement, Accept for selected boards, Review update, Publish interface, Publish a connector, and Contacts and interfaces |
| app/packages/assemblies/assembly-release-dialog.js | shell | 4 | Assembly release: Build numbers, Release, Compare and Releases |
| app/packages/schematic-authoring/sch-object-forms.js | modal | 1 | Place sheet symbol and Add sheet entry |
| app/packages/schematic-authoring/sch-place.js | popover | 1 | Placement properties when a dock is unavailable |
| app/shell/workbench/start-page.js | modal | 1 | New project and project templates |
| app/packages/stress/stress.js | shell | 1 | Component stress |
| app/shell/prefs-theme-i18n/theme-picker.js | modal | 1 | Quick theme picker |
| app/shell/ui/dialog.js | factory | 1 | Shared dialog builder for the shell workflows listed below |
| app/shell/ui/kit.js | popover | 1 | Shared popover frame (K.popover); each feature places it |
| app/packages/view3d/view3d.js | popover | 1 | 3D view options |
| app/packages/onboarding-compat/vscode-keys.js | modal | 1 | Import VS Code keybindings |
| app/packages/onboarding-compat/vscode-theme.js | shell | 2 | Import VS Code colour theme and Import VS Code keybindings |
| app/packages/annotate/pcb-annotate.js | modal | 1 | Board-level channel designators |
| app/packages/drc/testpoint-manager.js | shell | 1 | Testpoint manager |
| app/packages/spice/spice-import-ui.js | shell | 1 | Import vendor SPICE model |

## Tool surfaces

Eleven tools open on the tool surface (`WaffleShell.openTool`) instead of a dialog. A tool floats, docks beside the editor or tears off into its own window, and stays open while the design changes. Each row is an `openTool` call. Panelize has two: the tool itself, and the request a Mirror window forwards to the Writer.

| Source | Kind | Sites | Surface |
| --- | --- | ---: | --- |
| app/packages/eco-netlist/eco-view.js | tool | 1 | Update PCB from schematics and Update schematics from PCB |
| app/packages/drc/constraints-view.js | tool | 1 | Constraint manager |
| app/packages/editor-tools/command-bar.js | tool | 1 | Coordinate entry |
| app/packages/editor-tools/find-replace.js | tool | 1 | Find and replace text |
| app/packages/panelize/panel-ui.js | tool | 1 | Panelize |
| app/packages/pcb-editing/board-shape-ui.js | tool | 1 | Board shape |
| app/packages/pcb-editing/component-classes-ui.js | tool | 1 | Component classes |
| app/packages/pcb-editing/pin-swap.js | tool | 1 | Automatic net/pin optimiser |
| app/packages/pcb-editing/via-fence-ui.js | tool | 1 | Via fencing |
| app/packages/emc/emc-view.js | tool | 1 | EMC geometric screening |
| app/packages/pdn/pdn-view.js | tool | 1 | PDN analyser |
| app/packages/peec/peec-view.js | tool | 1 | PEEC layout parasitics |
| app/packages/si/si.js | tool | 1 | Signal integrity |
| app/packages/thermal/thermal-view.js | tool | 1 | Thermal analysis |

## Shared shell workflows

| Source | Kind | Sites | Surface |
| --- | --- | ---: | --- |
| app/packages/schematic-authoring/altium-tools.js | shell | 1 | Align objects |
| app/packages/annotate/annotate.js | shell | 1 | Annotate schematics |
| app/packages/annotate/pcb-annotate.js | shell | 1 | Positional re-annotate PCB |
| app/packages/editor-tools/clip-history.js | shell | 1 | Clipboard history |
| app/packages/editor-tools/find-similar-dialog.js | shell | 1 | Find similar objects on boards and schematics |
| app/packages/editor-tools/paste-special.js | shell | 1 | Paste special and Paste array |
| app/packages/editor-tools/logo-creator.js | shell | 1 | Logo creator |
| app/packages/editor-tools/variants-ui.js | shell | 2 | Variant management and a variant's description |
| app/packages/eco-netlist/eco-view.js | shell | 1 | Sync settings (the change order in a dialog) |
| app/packages/schematic-authoring/blocks.js | shell | 1 | Layout blocks |
| app/packages/schematic-authoring/dynamic-symbol.js | shell | 1 | Dynamic connector pins |
| app/packages/schematic-authoring/multichannel-ui.js | shell | 1 | Multichannel |
| app/packages/schematic-authoring/parameter-manager.js | shell | 1 | Parameter manager |
| app/packages/schematic-authoring/sheet-sync.js | shell | 1 | Synchronise sheet entries and ports |
| app/packages/schematic-authoring/channels.js | shell | 1 | Delete or cut in a linked channel |
| app/packages/ai-assistant/ai-ui.js | shell | 2 | Ask AI: clear activity and forget a provider key |
| app/shell/workbench/workspace-tools.js | shell | 1 | Review changes, shared by AI suggestions and macro replays |
| app/packages/slides-views/links-ui.js | shell | 4 | Links: target picker, remove link, broken link and open link |
| app/packages/pcb-placement/autoplace-ui.js | shell | 2 | Auto place and Plan power planes |
| app/packages/pcb-autorouter/autorouter.js | shell | 1 | Autorouter |
| app/packages/pcb-autorouter/fanout.js | shell | 1 | Fanout options |
| app/packages/pcb-stackup/hdi.js | shell | 1 | HDI via setup |
| app/packages/pcb-stackup/stackup-ui.js | shell | 1 | Layer stack manager |
| app/packages/pcb-stackup/via-stubs.js | shell | 1 | Via stub report |
| app/packages/pcb-stackup/viastack-ui.js | shell | 2 | Via stack and Via templates |
| app/packages/macros/macros-ui.js | shell | 4 | Macros: delete, import, run parameters and export |
| app/packages/ai-assistant/ai.js | shell | 1 | AI integration and proposed edit review |
| app/shell/commands-keymap/editor-key-dialogs.js | shell | 1 | PCB and schematic snap grid |
| app/shell/commands-keymap/keymap-editor.js | shell | 1 | Keyboard shortcuts editor |
| app/shell/commands-keymap/scripting.js | shell | 1 | Save script |
| app/shell/extension-host/extension-dev.js | shell | 2 | New extension and the modeless extension console |
| app/shell/extension-host/extension-registry.js | shell | 1 | Browse extensions |
| app/shell/extension-host/extensions.js | shell | 2 | Extensions manager and install or activate consent |
| app/packages/query/query-ui.js | shell | 2 | Query: save or rename a saved group and delete it |
| app/shell/project-io-staging/window-commands-ui.js | shell | 2 | Windows (butter.windows) and Pending edit review |
| app/shell/workbench/about.js | shell | 2 | About Waffle EDA and Licences and notices |
| app/shell/workbench/context-menu.js | shell | 1 | DRC rule explanation |
| app/shell/project-io-staging/leave-project.js | shell | 1 | Save before leaving or closing a project |
| app/packages/pcb-editing/board-shape-ui.js | shell | 1 | Board perimeter |
| app/packages/pcb-routing/bus-route.js | shell | 1 | Interactive bus routing |
| app/packages/pcb-editing/layer-sets.js | shell | 1 | Layer sets |
| app/packages/pcb-routing/length-tuning-ui.js | shell | 2 | Length tuning properties and Length tuning |
| app/packages/pcb-editing/pcb-draw-ui.js | shell | 1 | Draw tool properties (Place pad and the other draw tools' Tab dialog) |
| app/packages/pcb-editing/pcb-selection-inspector.js | shell | 1 | Apply values that break the design rules? |
| app/packages/pcb-editing/teardrops.js | shell | 1 | Teardrops |
| app/packages/pcb-routing/xsignals.js | shell | 1 | xSignals |
| app/packages/datasheets/datasheet-reader.js | shell | 2 | Download a datasheet and Embed a datasheet |
| app/packages/drawings/drawing-ui.js | shell | 1 | Add drawing, Add drawing view or table, and Place or Edit text |
| app/packages/drawings/drawing-titleblock-ui.js | shell | 2 | Title block editor and Drawing templates |
| app/packages/notebook-authoring/math-editor.js | shell | 1 | Insert or edit an equation |
| app/packages/notebook-authoring/notebook-image-ui.js | shell | 1 | Image or PDF region selection and Edit image |
| app/packages/tables/table-editor.js | shell | 1 | Edit full table |
| app/packages/widgets/sheet-widget-editor.js | shell | 1 | Edit sheet widget |
| app/shell/navigation/doc-tabs.js | shell | 1 | Save before closing one or more document tabs |
| app/shell/workbench/dock.js | shell | 3 | Save current layout, Workspace layouts and Move panel |
| app/packages/drc/drc-waivers.js | shell | 2 | Waive violation or Waive problem, and DRC waivers |
| app/packages/editor-tools/drop-ui.js | shell | 1 | Approve drop (butter.drop): large files and STEP models that change a shared footprint |
| app/shell/project-io-staging/folder-project-ui.js | shell | 2 | Private draft recovery, missing or externally changed files, dependent saves and saved conflict review |
| app/packages/history-diff-merge/git-picker.js | shell | 6 | Choose a revision, commit staged project files, retry a comparison, set up the Waffle merge driver (desktop and browser) and Create Git branch |
| app/packages/history-diff-merge/history-entry.js | shell | 1 | Retry opening History |
| app/shell/project-io-staging/import-save-view.js | shell | 1 | First Save for imported Altium, KiCad, EAGLE and EasyEDA designs |
| app/shell/project-io-staging/native-member-ui.js | shell | 1 | Standalone library component details and editing |
| app/shell/project-io-staging/editor-files.js | shell | 2 | Name prompt (New project, Add PCB layout, Add schematic sheet, Rename document) and Replace current project |
| app/shell/project-io-staging/release-ui.js | shell | 1 | Release |
| app/shell/project-io-staging/foreign-draft-ui.js | shell | 2 | Close an unsaved import and Recover imported projects |
| app/shell/project-io-staging/project-archive-ui.js | shell | 2 | Archive and project file selection |
| app/shell/project-io-staging/project-windows.js | shell | 1 | Project window location |
| app/shell/project-io-staging/recover.js | shell | 2 | Recover and Crash diagnostics |
| app/shell/prefs-theme-i18n/prefs-controls.js | shell | 2 | Confirm Restore defaults and enable selected settings from imports |
| app/shell/prefs-theme-i18n/theme-editor.js | shell | 1 | Customise theme |
| app/shell/prefs-theme-i18n/prefs-storage.js | shell | 1 | Confirm Reset all settings |
| app/shell/navigation/project-connections.js | shell | 1 | Project connections |
| app/packages/fab-outputs/release-odb.js | shell | 1 | ODB++ fidelity report (butter.odb) |
| app/packages/spice/sim-menu.js | shell | 1 | Simulate |
| app/shell/workbench/start-page.js | shell | 1 | Offline Getting started guide |
| app/shell/workbench/update-check.js | shell | 1 | Check for updates |
| app/packages/onboarding-compat/welcome.js | shell | 1 | Customise Waffle |
| app/shell/workbench/whats-new.js | shell | 1 | What’s new |
| app/packages/fab-outputs/pick-and-place.js | shell | 1 | Pick-and-place centroids and rotation offsets |
| app/packages/schematic-authoring/sch-templates.js | shell | 1 | Sheet templates and title block |
| app/shell/prefs-theme-i18n/adaptive-prefs.js | shell | 1 | Clear all learned data |
| app/packages/review/design-review.js | shell | 2 | Board connectivity and Export design |
| app/packages/collab-ui/collab-presence.js | shell | 1 | Collaboration, Live session, People here, Let Waffle use the local network?, save before joining and Restoring a shared version |
| app/packages/review/revision-panel.js | shell | 1 | Change table |
| app/packages/history-diff-merge/diff-view.js | shell | 2 | Compare picker and stale comparison review |
| app/packages/history-diff-merge/history-panel.js | shell | 2 | Leave the live session and Restore for everyone |
| app/packages/history-diff-merge/merge-ui.js | shell | 2 | Resolve merge conflicts, merge conflict guidance and exact saved versions |
| app/packages/history-diff-merge/revisions-ui.js | shell | 2 | Board revisions and the revision pickers |
| app/packages/review/review-comments-ui.js | shell | 1 | Add comment to a review |
| app/packages/import-export-altium/altium-project-export.js | shell | 1 | Export Altium project (ASCII) |
| app/packages/fab-outputs/fab-outputs.js | shell | 1 | Fabrication outputs |
| app/packages/fab-outputs/fab-presets.js | shell | 1 | Apply fab profile |
| app/packages/fab-outputs/fab-profiles.js | shell | 1 | Fab profiles |
| app/packages/translator-worker/import-worker-client.js | shell | 1 | Open Altium project (choose its folder or documents) |
| app/packages/mcad-dxf/mcad-panel.js | shell | 1 | Export IDX changes and Export IDX response prompts |
| app/packages/fab-outputs/print-ui.js | shell | 1 | Print and Export PDF |
| app/packages/fab-outputs/print-report.js | shell | 1 | Print and Export PDF for reports (BOM, Messages, comparison) |
| app/packages/mcad-dxf/step-export.js | shell | 1 | Export 3D model |
| app/packages/library/generic-parts-ui.js | shell | 5 | Place generic component and Place placeholder (one picker), Connector and header generator or Edit connector, Bind to a manufacturer part, Finalise and Add a part of a dynamic connector |
| app/packages/group-library/group-library-ui.js | shell | 5 | Group library, Propose a component revision, Propose naming conventions, Review proposal and Component history |
| app/packages/library/library-diff.js | shell | 1 | Update a component from its library |
| app/packages/library/library-families-ui.js | shell | 2 | Component families, and Add package or Attach footprint or symbol |
| app/packages/library/placeholder-ui.js | shell | 2 | Resolve a placed placeholder, and Resolve placeholder when there is none to resolve |
| app/packages/library/catalogue.js | shell | 1 | Component library (Place › Component catalogue…) |
| app/packages/library/component-swap.js | shell | 1 | Replace a component, and Choose footprint |
| app/packages/library/related-parts.js | shell | 1 | Related components |
| app/packages/library/symbols.js | shell | 1 | Symbol styles and its skipped symbols report |

## Library dialog workflows

| Source | Kind | Sites | Surface |
| --- | --- | ---: | --- |
| app/packages/library/footprint-editor.js | shell | 1 | Footprint editor and Symbol editor (as dialogs; as document tabs they are Library editor surfaces) |
| app/packages/library/footprint-wizard-ui.js | shell | 2 | IPC-7351B footprint wizard and Batch footprints |
| app/packages/library/library-panel-ui.js | shell | 6 | Update parts from, Check library (its progress and result), Save to a library, Library sources and Add alternate footprint |
| app/packages/library/library-sources-ui.js | shell | 4 | Save to folder, KiCad 3D model folders, Import library components and Get KiCad libraries |
| app/packages/library/symbol-wizard-ui.js | shell | 1 | Symbol wizard |

## System-owned prompts and pickers

Native alerts, save/open/directory pickers, WebView confirmation and file input choosers are presented by the operating system or browser. They include the desktop Save/Don't Save/Cancel sheet, project and attachment pickers, stale-source decisions, recovery and hang prompts, and external-tool location dialogs. Browser confirmation calls cover the existing discard, delete, and reset questions in the release, symbol, footprint, library, shortcut, recovery, and layer-stack editors.

The native owners are [macOS main](../native/macos/main.swift), [Linux host](../native/linux/waffle.py), [Windows host](../native/windows/src/Win/MainWindow.cs), and [Windows confirmation dialogs](../native/windows/src/Win/Dialogs.cs).
