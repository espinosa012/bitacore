const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBrowserModules } = require('./helpers');

/** EasyMDE stand-in tracking preview and the CodeMirror read-only option */
function fakeEditor({ preview = false } = {}) {
  const classes = new Set();
  const options = {};
  const editor = {
    preview,
    isPreviewActive: () => editor.preview,
    codemirror: {
      setOption: (k, v) => { options[k] = v; },
      getOption: (k) => options[k],
      getWrapperElement: () => ({ parentNode: { classList: {
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c))
      } } })
    }
  };
  return { editor, classes, options };
}

function load() {
  const EasyMDE = { togglePreview: (ed) => { ed.preview = !ed.preview; } };
  const window = { EasyMDE };
  loadBrowserModules(['js/markdown.js'], { window, setTimeout });
  return window.VG.Markdown;
}

test('setReadOnly locks the editor into its preview and unlocks back to editing', () => {
  const Markdown = load();
  const { editor, classes, options } = fakeEditor();
  const textarea = { readOnly: false };

  Markdown.setReadOnly(editor, textarea, true);
  assert.equal(editor.preview, true);
  assert.equal(options.readOnly, 'nocursor');
  assert.equal(classes.has('vg-editor-locked'), true);
  assert.equal(textarea.readOnly, true);
  assert.equal(Markdown.isReadOnly(editor), true);

  Markdown.setReadOnly(editor, textarea, false);
  assert.equal(editor.preview, false, 'the lock had switched it to preview');
  assert.equal(options.readOnly, false);
  assert.equal(classes.has('vg-editor-locked'), false);
  assert.equal(Markdown.isReadOnly(editor), false);
});

test('setReadOnly leaves a preview the user had already opened', () => {
  const Markdown = load();
  const { editor } = fakeEditor({ preview: true });
  Markdown.setReadOnly(editor, null, true);
  Markdown.setReadOnly(editor, null, false);
  assert.equal(editor.preview, true);
});

test('setReadOnly falls back to the plain textarea without an editor', () => {
  const Markdown = load();
  const textarea = { readOnly: false };
  Markdown.setReadOnly(null, textarea, true);
  assert.equal(textarea.readOnly, true);
  assert.equal(Markdown.isReadOnly(null, textarea), true);
});
