"""Write deterministic application assets without replacing unchanged files."""
import os
from contextlib import contextmanager
from pathlib import Path
import tempfile
from fnmatch import fnmatchcase

APP_TOOLKIT_SOURCES = {
    'shell/ui/analysis-panels.css',
    'shell/ui/commit-graph.js',
    'shell/ui/components.css',
    'shell/ui/controls.css',
    'shell/ui/conversation.css',
    'shell/ui/dialog.js',
    'shell/ui/gallery.css',
    'shell/ui/gallery.js',
    'shell/ui/history-panels.css',
    'shell/ui/kit.js',
    'shell/ui/motion.js',
    'shell/ui/overlay-scroll.js',
    'shell/ui/rule-set-lists.css',
    'shell/ui/select-popup.js',
    'shell/ui/shortcut.css',
    'shell/ui/shortcut.js',
    'shell/ui/spatial-motion.css',
    'shell/ui/spatial-motion.js',
    'shell/ui/spreadsheet.css',
    'shell/ui/surface-motion.js',
    'shell/ui/tooltip.css',
    'shell/ui/tooltip.js',
    'shell/ui/whole-pixels.js',
}
_APP_RENAMED_SOURCES = {
    'shell/commands-keymap/command-catalog.js': 'butter-catalog.js',
    'packages/ai-assistant/ai-ui.js': 'butter-ai-ui.js',
    'packages/ai-assistant/ai-service.js': 'butter-ai.js',
    'packages/datasheets/datasheet-commands.js': 'butter-datasheets.js',
    'shell/commands-keymap/design-drop-service.js': 'butter-drop.js',
    'shell/commands-keymap/editor-command-host.js': 'butter-editor.js',
    'shell/workbench/workspace-tools.css': 'butter-intel-ui.css',
    'shell/workbench/workspace-tools.js': 'butter-intel-ui.js',
    'packages/slides-views/links-ui.js': 'butter-links-ui.js',
    'packages/slides-views/link-commands.js': 'butter-links.js',
    'packages/macros/macros-ui.js': 'butter-macros-ui.js',
    'packages/macros/macro-service.js': 'butter-macros.js',
    'packages/editor-tools/motion-service.js': 'butter-motion.js',
    'packages/calculations/numeric-field-commands.js': 'butter-numericFields.js',
    'packages/fab-outputs/odb-commands.js': 'butter-odb.js',
    'packages/query/query-service.js': 'butter-query-service.js',
    'packages/query/query-ui.js': 'butter-query-ui.js',
    'packages/query/query-commands.js': 'butter-query.js',
    'packages/slides-views/saved-view-commands.js': 'butter-savedViews.js',
    'packages/slides-views/slide-commands.js': 'butter-slides.js',
    'packages/tables/table-commands.js': 'butter-tables.js',
    'packages/history-diff-merge/visual-history-commands.js': 'butter-visualHistory.js',
    'shell/project-io-staging/window-commands-ui.js': 'butter-windows-ui.js',
    'shell/project-io-staging/window-commands.js': 'butter-windows.js',
    'shell/commands-keymap/command-broker.js': 'butter.js',
    'shell/workbench/editor-motion.js': 'motion.js',
}


def app_source_name(app, path):
    relative = Path(path).relative_to(app).as_posix()
    return _APP_RENAMED_SOURCES.get(relative, Path(path).name)


def app_source_files(app, pattern, *, include_toolkit=False):
    """Return first-party app sources in their established source order, without the bundles generated from them."""
    app = Path(app)
    files = []
    for path in app.rglob("*." + pattern.rsplit(".", 1)[-1]):
        relative = path.relative_to(app)
        parts = relative.parts
        if not path.is_file() or any(p in ("vendor", "pdfjs", "notebook-fonts", "presets") for p in parts) or parts[0] in ("locales", "fab-presets"):
            continue
        if parts[0] == "extensions" and (len(parts) < 3 or parts[1] != "host"):
            continue
        if len(parts) == 1 and (path.name.endswith("worker-source.js") or path.name == "translator-worker-modules.js"):
            continue
        if not include_toolkit and relative.as_posix() in APP_TOOLKIT_SOURCES:
            continue
        if fnmatchcase(app_source_name(app, path), pattern):
            files.append(path)
    return sorted(files, key=lambda file: (app_source_name(app, file), file.as_posix()))


@contextmanager
def staged_output(destination):
    """Yield a temporary path and replace destination after the writer returns."""
    destination = Path(destination)
    with tempfile.NamedTemporaryFile(dir=destination.parent, prefix="." + destination.name + ".", delete=False) as out:
        tmp = Path(out.name)
        try:
            out.close()
            yield tmp
            os.chmod(tmp, 0o644)
            os.replace(tmp, destination)
        finally:
            tmp.unlink(missing_ok=True)


def write_asset(path, content):
    path = Path(path)
    data = content.encode("utf-8") if isinstance(content, str) else content
    try:
        if path.read_bytes() == data:
            return False
    except FileNotFoundError:
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    with staged_output(path) as tmp:
        tmp.write_bytes(data)
    return True
