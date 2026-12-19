const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBrowserModules } = require('./helpers');

function setupModalsTestEnvironment(initialTasks = []) {
  const elements = new Map();
  const listenersMap = new Map();

  function getOrCreateElement(id, tag = 'div') {
    if (!elements.has(id)) {
      const classes = new Set();
      const children = [];
      const attrs = {};
      const listeners = {};
      listenersMap.set(id, listeners);

      const el = {
        id,
        tagName: tag.toUpperCase(),
        value: '',
        textContent: '',
        innerHTML: '',
        hidden: false,
        disabled: false,
        checked: false,
        style: {},
        title: '',
        children,
        classList: {
          add: (...c) => c.forEach(x => classes.add(x)),
          remove: (...c) => c.forEach(x => classes.delete(x)),
          toggle: (c, force) => {
            if (force === undefined) {
              if (classes.has(c)) classes.delete(c);
              else classes.add(c);
            } else if (force) {
              classes.add(c);
            } else {
              classes.delete(c);
            }
          },
          contains: (c) => classes.has(c)
        },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => attrs[k] || null,
        addEventListener: (type, fn) => {
          listeners[type] = listeners[type] || [];
          listeners[type].push(fn);
        },
        removeEventListener: () => {},
        dispatchEvent: (event) => {
          const type = event.type || (event.key ? 'keydown' : 'click');
          event.type = type;
          event.target = event.target || el;
          (listeners[type] || []).forEach(fn => fn(event));
        },
        appendChild: (child) => {
          children.push(child);
          return child;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        focus: () => {},
        reset: () => { el.value = ''; }
      };
      elements.set(id, el);
    }
    return elements.get(id);
  }

  const document = {
    createElement: (tag) => getOrCreateElement(`_anon_${Math.random()}`, tag),
    getElementById: (id) => getOrCreateElement(id),
    querySelector: () => null,
    querySelectorAll: () => []
  };

  const localStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {}
  };

  const CSS = { escape: (s) => s };

  let modalVisibility = new Map();
  let openedTaskPage = null;
  let persistedChanges = [];

  const extraGlobals = {
    document,
    localStorage,
    CSS
  };

  const { VG } = loadBrowserModules([
    'js/constants.js'
  ], extraGlobals);

  VG.UI = {
    initModal: () => {},
    showModal: (el) => { modalVisibility.set(el.id, true); },
    hideModal: (el) => { modalVisibility.set(el.id, false); },
    isModalVisible: (el) => modalVisibility.get(el.id) === true,
    toast: () => {},
    dialog: async () => []
  };

  VG.Attachments = {};
  VG.Markdown = {
    createEditor: () => ({
      codemirror: {
        refresh: () => {},
        clearHistory: () => {},
        getOption: () => ({}),
        setOption: () => {},
        getWrapperElement: () => ({ contains: () => false })
      },
      isPreviewActive: () => false,
      value: () => ''
    }),
    getValue: (ed, fallback) => (fallback ? fallback.value : ''),
    setValue: (ed, fallback, val) => { if (fallback) fallback.value = val; },
    setReadOnly: (ed, fallback, readOnly) => { if (fallback) fallback.readOnly = Boolean(readOnly); },
    isReadOnly: (ed, fallback) => Boolean(fallback && fallback.readOnly),
    toPlainText: (s) => s || ''
  };

  VG.Tags = {
    createPicker: () => ({
      getValue: () => [],
      setValue: () => {}
    }),
    ensure: (arr) => arr || [],
    renderLabels: () => ''
  };

  let currentTasks = [...initialTasks];
  VG.App = {
    getTasks: () => currentTasks,
    setTasks: (t) => { currentTasks = t; },
    getActiveProjectId: () => 'proj-1',
    getNextTaskId: () => String(currentTasks.length + 1),
    persistChanges: (msg) => { persistedChanges.push(msg); }
  };
  VG.Board = {
    renderBoard: () => {}
  };
  VG.TaskPage = {
    open: (taskId, draft = null) => {
      openedTaskPage = { taskId, draft };
    }
  };

  // Pre-create standard modal elements
  getOrCreateElement('modalCreateOverlay');
  getOrCreateElement('modalEditOverlay');
  getOrCreateElement('createTaskForm', 'form');
  getOrCreateElement('newTaskName', 'input');
  getOrCreateElement('newTaskPriority', 'select').value = 'medium';
  getOrCreateElement('newTaskState', 'select').value = 'planned';
  getOrCreateElement('newTaskType', 'select').value = 'task';
  getOrCreateElement('newTaskAssignee', 'select').value = '';
  getOrCreateElement('newTaskDesc', 'textarea');
  getOrCreateElement('newTaskOpenspecId', 'input');
  getOrCreateElement('editTaskName', 'input');
  getOrCreateElement('editTaskPriority', 'select');
  getOrCreateElement('editTaskState', 'select');
  getOrCreateElement('editTaskType', 'select');
  getOrCreateElement('editTaskAssignee', 'select');
  getOrCreateElement('editTaskDesc', 'textarea');
  getOrCreateElement('editTaskOpenspecId', 'input');
  getOrCreateElement('btnOpenTaskPage', 'button');
  getOrCreateElement('btnCreateAndOpenPage', 'button');

  // Load modals.js now that dependencies and DOM elements are registered
  loadBrowserModules(['js/comments.js', 'js/modals.js'], { ...extraGlobals, window: { VG } });

  VG.Modals.initModals();

  return {
    VG,
    elements,
    getOrCreateElement,
    getOpenedTaskPage: () => openedTaskPage,
    resetOpenedTaskPage: () => { openedTaskPage = null; },
    getPersistedChanges: () => persistedChanges,
    isModalVisible: (id) => modalVisibility.get(id) === true
  };
}

test('modal edit overlay triggers openTaskPage on Ctrl/Cmd+Shift+Enter and Alt+Enter', () => {
  const sampleTask = {
    id: '101',
    name: 'Sample Task',
    status: 'in progress',
    priority: 'high',
    type: 'task',
    description: 'Original description'
  };

  const env = setupModalsTestEnvironment([sampleTask]);
  env.VG.Modals.openEditModal(sampleTask);

  const editOverlay = env.getOrCreateElement('modalEditOverlay');
  const editTaskName = env.getOrCreateElement('editTaskName');
  editTaskName.value = 'Updated Task Name';

  // 1. Test Ctrl+Shift+Enter
  const event1 = {
    key: 'Enter',
    ctrlKey: true,
    shiftKey: true,
    preventDefault: () => {},
    target: editTaskName
  };
  editOverlay.dispatchEvent(event1);

  assert.ok(env.getOpenedTaskPage(), 'TaskPage.open should have been called');
  assert.equal(env.getOpenedTaskPage().taskId, '101');
  assert.equal(env.getOpenedTaskPage().draft.name, 'Updated Task Name');

  // 2. Test Alt+Enter
  env.resetOpenedTaskPage();
  env.VG.Modals.openEditModal(sampleTask);

  const event2 = {
    key: 'Enter',
    altKey: true,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    preventDefault: () => {},
    target: editTaskName
  };
  editOverlay.dispatchEvent(event2);

  assert.ok(env.getOpenedTaskPage(), 'TaskPage.open should have been called on Alt+Enter');
  assert.equal(env.getOpenedTaskPage().taskId, '101');
});

test('modal edit overlay saves changes on Shift+Enter from title input, but not from multiline editor', () => {
  const sampleTask = {
    id: '102',
    name: 'Initial Name',
    status: 'planned',
    priority: 'medium',
    type: 'task'
  };

  const env = setupModalsTestEnvironment([sampleTask]);
  env.VG.Modals.openEditModal(sampleTask);

  const editOverlay = env.getOrCreateElement('modalEditOverlay');
  const editTaskName = env.getOrCreateElement('editTaskName');
  editTaskName.value = 'Saved with Shift+Enter';

  // Pressing Shift+Enter in title input saves
  const saveEvent = {
    key: 'Enter',
    shiftKey: true,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    preventDefault: () => {},
    target: editTaskName
  };
  editOverlay.dispatchEvent(saveEvent);

  assert.equal(sampleTask.name, 'Saved with Shift+Enter');

  // Pressing Shift+Enter inside textarea/multiline target does NOT trigger save
  env.VG.Modals.openEditModal(sampleTask);
  const descTarget = env.getOrCreateElement('editTaskDesc', 'textarea');

  let savedBefore = env.getPersistedChanges().length;
  const descEvent = {
    key: 'Enter',
    shiftKey: true,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    preventDefault: () => {},
    target: descTarget
  };
  editOverlay.dispatchEvent(descEvent);

  assert.equal(env.getPersistedChanges().length, savedBefore, 'Should not save when Shift+Enter is pressed in textarea');
});

test('modal create overlay creates task and opens page on Ctrl/Cmd+Shift+Enter or Alt+Enter', async () => {
  const env = setupModalsTestEnvironment([]);
  env.VG.Modals.openCreateModal('planned');

  const createOverlay = env.getOrCreateElement('modalCreateOverlay');
  const nameInput = env.getOrCreateElement('newTaskName');
  nameInput.value = 'Brand New Task';

  // Press Ctrl+Shift+Enter
  const event = {
    key: 'Enter',
    metaKey: true,
    shiftKey: true,
    preventDefault: () => {},
    target: nameInput
  };
  createOverlay.dispatchEvent(event);

  assert.ok(env.getOpenedTaskPage(), 'TaskPage.open should be called when creating task with shortcut');
  const createdTasks = env.VG.App.getTasks();
  assert.equal(createdTasks.length, 1);
  assert.equal(createdTasks[0].name, 'Brand New Task');
  assert.equal(env.getOpenedTaskPage().taskId, createdTasks[0].id);
});

test('btnCreateAndOpenPage button creates task and opens its page', async () => {
  const env = setupModalsTestEnvironment([]);
  env.VG.Modals.openCreateModal('planned');

  const nameInput = env.getOrCreateElement('newTaskName');
  nameInput.value = 'Task from Button';

  const btn = env.getOrCreateElement('btnCreateAndOpenPage');
  btn.dispatchEvent({ type: 'click', preventDefault: () => {} });

  assert.ok(env.getOpenedTaskPage(), 'TaskPage.open should be called when clicking btnCreateAndOpenPage');
  const createdTasks = env.VG.App.getTasks();
  assert.equal(createdTasks.length, 1);
  assert.equal(createdTasks[0].name, 'Task from Button');
});

test('renderCommentList shows threads, hides deleted text and escapes authors', () => {
  const env = setupModalsTestEnvironment([]);
  env.VG.Markdown = { ...env.VG.Markdown, render: (t) => `<p>${t}</p>` };
  const listEl = { innerHTML: '', addEventListener: () => {} };
  env.VG.Modals.renderCommentList(listEl, {
    id: 't1',
    comments: [
      { id: 'c1', author: 'bob', text: 'secret', deleted: true, timestamp: '2026-01-01T00:00:00.000Z' },
      { id: 'c2', parentId: 'c1', author: 'carl', text: 'reply', timestamp: '2026-01-02T00:00:00.000Z' },
      { id: 'c5', author: '<b>x</b>', text: 'top', timestamp: '2026-01-05T00:00:00.000Z' }
    ]
  });
  const html = listEl.innerHTML;
  assert.ok(!html.includes('secret'), 'deleted text must not be rendered');
  assert.match(html, /This comment was deleted\./);
  assert.ok(html.indexOf('data-comment-id="c2"') > html.indexOf('data-comment-id="c1"'));
  assert.match(html, /<div class="comments">\s*<div class="comment comment-reply" data-comment-id="c2"/);
  assert.ok(!html.includes('<b>x</b>'), 'authors are escaped');
});

test('isDescriptionEditable follows the canonical "planned" state', () => {
  const env = setupModalsTestEnvironment([]);
  const { isDescriptionEditable } = env.VG.Constants;
  for (const s of ['planned', 'todo', 'Backlog', 'planificada', '', undefined]) assert.equal(isDescriptionEditable(s), true, String(s));
  for (const s of ['in progress', 'in review', 'done', 'blocked', 'en progreso']) assert.equal(isDescriptionEditable(s), false, s);
});

test('applyTaskEdits keeps the description of a task that is no longer planned', () => {
  const env = setupModalsTestEnvironment([]);
  const task = { id: '1', name: 'T', status: 'in progress', description: 'frozen', history: [] };
  assert.equal(env.VG.Modals.applyTaskEdits(task, { name: 'T2', status: 'done', description: 'changed' }, 'test'), null);
  assert.equal(task.description, 'frozen');
  assert.equal(task.name, 'T2');
  assert.equal(task.status, 'done');
});

test('applyTaskEdits lets a planned task change its description while it moves on', () => {
  const env = setupModalsTestEnvironment([]);
  const task = { id: '1', name: 'T', status: 'planned', description: 'draft', history: [] };
  env.VG.Modals.applyTaskEdits(task, { name: 'T', status: 'in progress', description: '  final  ' }, 'test');
  assert.equal(task.description, 'final');
  assert.equal(task.status, 'in progress');
  env.VG.Modals.applyTaskEdits(task, { name: 'T', status: 'in progress', description: 'later' }, 'test');
  assert.equal(task.description, 'final');
});

test('the edit modal locks the description and shows the note outside "planned"', () => {
  const locked = { id: '1', name: 'Busy', status: 'in review', description: 'frozen' };
  const open = { id: '2', name: 'Open', status: 'planned', description: 'draft' };
  const env = setupModalsTestEnvironment([locked, open]);
  const desc = env.getOrCreateElement('editTaskDesc', 'textarea');
  const note = env.getOrCreateElement('editTaskDescLock');

  env.VG.Modals.openEditModal(locked);
  assert.equal(desc.readOnly, true);
  assert.equal(note.hidden, false);

  env.VG.Modals.openEditModal(open);
  assert.equal(desc.readOnly, false);
  assert.equal(note.hidden, true);
});
