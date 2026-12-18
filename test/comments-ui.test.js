const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBrowserModules } = require('./helpers');

const plain = (v) => JSON.parse(JSON.stringify(v));
const tick = () => new Promise((r) => setImmediate(r));

/**
 * Loads js/comments.js with stubbed neighbours.
 * `server` holds the comments the fake API stores, keyed by task id.
 */
function setup({ user = { username: 'bob' }, connected = true, tasks, server = {}, confirm = true, fail = {} } = {}) {
  const calls = [];
  const toasts = [];
  const changes = [];
  const window = loadBrowserModules(['js/constants.js'], { Promise, Error, Set, Map, String, Object, Array, Boolean, Number, setTimeout });
  const VG = window.VG;
  const boardTasks = tasks || [{ id: 't1', comments: [] }];
  let seq = 0;
  const maybeFail = (op) => {
    if (fail[op]) throw Object.assign(new Error(fail[op].message), { status: fail[op].status });
  };

  VG.Markdown = { render: (t) => `<p>${t}</p>` };
  VG.Auth = { getCurrentUser: () => user };
  VG.App = { getTasks: () => boardTasks };
  VG.UI = {
    toast: (msg, type) => toasts.push({ msg, type }),
    confirm: async () => confirm
  };
  VG.MongoSync = {
    isConnected: () => connected,
    fetchComments: async (taskId) => {
      calls.push(['fetch', taskId]);
      maybeFail('fetch');
      return plain(server[taskId] || []);
    },
    addComment: async (taskId, text, parentId) => {
      calls.push(['add', taskId, text, parentId]);
      maybeFail('add');
      const c = { id: `c-new-${++seq}`, parentId: parentId || null, author: user.username, text, timestamp: `2026-12-18T00:00:0${seq}.000Z` };
      server[taskId] = [...(server[taskId] || []), c];
      return c;
    },
    editComment: async (taskId, id, text) => {
      calls.push(['edit', taskId, id, text]);
      maybeFail('edit');
      server[taskId] = server[taskId].map(c => (c.id === id ? { ...c, text, editedAt: 'now' } : c));
    },
    deleteComment: async (taskId, id) => {
      calls.push(['delete', taskId, id]);
      maybeFail('delete');
      server[taskId] = server[taskId].filter(c => c.id !== id);
      return { mode: 'hard', removedIds: [id] };
    }
  };

  // comments.js reads window.VG at load time, so share the same object
  loadBrowserModules(['js/comments.js'], { window: { VG }, Promise, Error, Set, Map, String, Object, Array, Boolean, JSON, console });
  VG.Comments.onChange(task => changes.push(task.id));
  return { VG, Comments: VG.Comments, calls, toasts, changes, server, tasks: boardTasks };
}

/** Minimal element supporting the delegated listeners comments.js installs */
function fakeList() {
  const listeners = {};
  return {
    innerHTML: '',
    isConnected: true,
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
    querySelector: () => null,
    fire: async (type, event) => {
      for (const fn of listeners[type] || []) await fn(event);
    }
  };
}

/** A clicked element inside a comment, as `closest()` would resolve it */
function target({ action, commentId, form, text }) {
  const commentEl = { getAttribute: (k) => (k === 'data-comment-id' ? commentId : null) };
  const formEl = form && {
    getAttribute: (k) => ({ 'data-form': form, 'data-comment-id': commentId }[k] || null),
    querySelector: () => ({ value: text })
  };
  const el = {
    getAttribute: (k) => (k === 'data-action' ? action : null),
    closest: (sel) => {
      if (sel === '[data-action]') return action ? el : null;
      if (sel === '[data-comment-id]') return commentEl;
      if (sel === 'form[data-form]') return formEl || null;
      return null;
    }
  };
  return el;
}

const ev = (t, extra = {}) => ({ target: t, preventDefault: () => {}, stopPropagation: () => {}, ...extra });

/* ------------------------------------------------------------------
 * Pure helpers
 * ------------------------------------------------------------------ */

test('buildTree nests replies at any depth, oldest first, and keeps orphans', () => {
  const { Comments } = setup();
  const tree = plain(Comments.buildTree([
    { id: 'b', timestamp: '2' },
    { id: 'a', timestamp: '1' },
    { id: 'a2', parentId: 'a', timestamp: '4' },
    { id: 'a1', parentId: 'a', timestamp: '3' },
    { id: 'a1x', parentId: 'a1', timestamp: '5' },
    { id: 'orphan', parentId: 'gone', timestamp: '6' },
    { text: 'no id' }
  ]));
  assert.deepEqual(tree.map(n => n.id), ['a', 'b', 'orphan']);
  assert.deepEqual(tree[0].replies.map(n => n.id), ['a1', 'a2']);
  assert.deepEqual(tree[0].replies[0].replies.map(n => n.id), ['a1x']);
  assert.deepEqual(plain(Comments.buildTree(undefined)), []);
});

test('visibleCount ignores deleted placeholders', () => {
  const { Comments } = setup();
  assert.equal(Comments.visibleCount([{ id: 'a' }, { id: 'b', deleted: true }, null]), 1);
  assert.equal(Comments.visibleCount(undefined), 0);
});

test('canModify allows the author or an admin, never on deleted comments', () => {
  const { Comments } = setup();
  assert.equal(Comments.canModify({ author: 'Bob' }, { username: 'bob' }), true);
  assert.equal(Comments.canModify({ author: 'bob' }, { username: 'carl' }), false);
  assert.equal(Comments.canModify({ author: 'bob' }, { username: 'carl', isAdmin: true }), true);
  assert.equal(Comments.canModify({ author: 'bob', deleted: true }, { username: 'bob' }), false);
  assert.equal(Comments.canModify({ author: 'bob' }, null), false);
});

test('renderHtml shows nested threads with the actions each user may use', () => {
  const { Comments } = setup();
  const task = { comments: [
    { id: 'c1', author: 'bob', text: 'mine', timestamp: '2026-01-01T00:00:00.000Z', editedAt: '2026-01-02T00:00:00.000Z' },
    { id: 'c2', parentId: 'c1', author: 'carl', text: 'theirs', timestamp: '2026-01-02T00:00:00.000Z' }
  ] };
  const html = Comments.renderHtml(task, { user: { username: 'bob' }, canWrite: true });
  const [mine, theirs] = html.split('data-comment-id="c2"');
  assert.match(mine, /data-action="reply"/);
  assert.match(mine, /data-action="edit"/);
  assert.match(mine, /data-action="delete"/);
  assert.match(mine, /\(edited\)/);
  assert.match(theirs, /data-action="reply"/);
  assert.doesNotMatch(theirs, /data-action="edit"/);
  assert.match(html, /<div class="comments">\s*<div class="comment comment-reply" data-comment-id="c2"/);
});

test('renderHtml hides write actions when offline and shows inline forms', () => {
  const { Comments } = setup();
  const task = { comments: [{ id: 'c1', author: 'bob', text: 'x <script>', timestamp: '2026-01-01T00:00:00.000Z' }] };
  const readOnly = Comments.renderHtml(task, { user: null, canWrite: false });
  assert.doesNotMatch(readOnly, /data-action=/);

  const replying = Comments.renderHtml(task, { user: { username: 'bob' }, canWrite: true, replyingTo: 'c1' });
  assert.match(replying, /data-form="reply" data-comment-id="c1"/);

  const editing = Comments.renderHtml(task, { user: { username: 'bob' }, canWrite: true, editingId: 'c1' });
  assert.match(editing, /data-form="edit"/);
  assert.match(editing, /<textarea[^>]*>x &lt;script&gt;<\/textarea>/);
  assert.doesNotMatch(editing, /comment-text/);

  assert.match(Comments.renderHtml({ comments: [] }), /No comments yet/);
});

test('renderHtml renders deleted comments as placeholders without author or actions', () => {
  const { Comments } = setup();
  const html = Comments.renderHtml({ comments: [
    { id: 'c1', author: 'bob', text: 'secret', deleted: true, timestamp: '2026-01-01T00:00:00.000Z' }
  ] }, { user: { username: 'bob', isAdmin: true }, canWrite: true });
  assert.match(html, /This comment was deleted\./);
  assert.doesNotMatch(html, /secret|bob|data-action/);
});

/* ------------------------------------------------------------------
 * Actions
 * ------------------------------------------------------------------ */

test('post sends the text to the server and shows the stored comment', async () => {
  const env = setup();
  const task = env.tasks[0];
  const list = fakeList();
  env.Comments.render(list, task);
  assert.equal(await env.Comments.post(task, '  hello  '), true);
  assert.deepEqual(env.calls[0], ['add', 't1', 'hello', null]);
  assert.equal(task.comments.length, 1);
  assert.equal(task.comments[0].author, 'bob');
  assert.match(list.innerHTML, /hello/);
  assert.ok(env.changes.includes('t1'));
});

test('post refuses empty text and reports offline use', async () => {
  const env = setup({ connected: false });
  const task = env.tasks[0];
  assert.equal(await env.Comments.post(task, '   '), false);
  assert.equal(await env.Comments.post(task, 'hi'), false);
  assert.equal(env.calls.length, 0);
  assert.match(env.toasts[0].msg, /connection/);
});

test('a failed reply shows the server error and reloads the comments', async () => {
  const env = setup({ fail: { add: { status: 400, message: 'Cannot reply to a deleted comment.' } } });
  assert.equal(await env.Comments.post(env.tasks[0], 'x', 'c1'), false);
  assert.match(env.toasts[0].msg, /Could not post reply: Cannot reply to a deleted comment/);
  assert.equal(env.toasts[0].type, 'error');
});

test('refresh replaces local comments with the server copy and skips unsaved tasks', async () => {
  const env = setup({ server: { t1: [{ id: 's1', author: 'carl', text: 'from server' }] } });
  assert.equal(await env.Comments.refresh('t1'), true);
  assert.deepEqual(plain(env.tasks[0].comments), [{ id: 's1', author: 'carl', text: 'from server' }]);
  assert.deepEqual(plain(env.changes), ['t1']);
  await env.Comments.refresh('t1');
  assert.deepEqual(plain(env.changes), ['t1'], 'no change event when nothing changed');

  const missing = setup({ fail: { fetch: { status: 404, message: 'Task not found' } } });
  assert.equal(await missing.Comments.refresh('t1'), false);
});

test('clicking Reply opens an inline form and submitting it posts a reply', async () => {
  const env = setup({ tasks: [{ id: 't1', comments: [{ id: 'c1', author: 'carl', text: 'q', timestamp: '2026-01-01T00:00:00.000Z' }] }] });
  env.server.t1 = plain(env.tasks[0].comments);
  const list = fakeList();
  env.Comments.render(list, env.tasks[0]);

  await list.fire('click', ev(target({ action: 'reply', commentId: 'c1' })));
  assert.match(list.innerHTML, /data-form="reply" data-comment-id="c1"/);

  await list.fire('submit', ev(target({ form: 'reply', commentId: 'c1', text: 'answer' })));
  assert.deepEqual(env.calls.find(c => c[0] === 'add'), ['add', 't1', 'answer', 'c1']);
  assert.doesNotMatch(list.innerHTML, /data-form=/, 'form closes after posting');
  const reply = env.tasks[0].comments.find(c => c.parentId === 'c1');
  assert.equal(reply.text, 'answer');
});

test('Edit opens a prefilled form, saves through the API, and Cancel closes it', async () => {
  const env = setup({ tasks: [{ id: 't1', comments: [{ id: 'c1', author: 'bob', text: 'typo', timestamp: '2026-01-01T00:00:00.000Z' }] }] });
  env.server.t1 = plain(env.tasks[0].comments);
  const list = fakeList();
  env.Comments.render(list, env.tasks[0]);

  await list.fire('click', ev(target({ action: 'edit', commentId: 'c1' })));
  assert.match(list.innerHTML, /data-form="edit"[\s\S]*>typo<\/textarea>/);
  await list.fire('click', ev(target({ action: 'cancel', commentId: 'c1' })));
  assert.doesNotMatch(list.innerHTML, /data-form=/);

  await list.fire('click', ev(target({ action: 'edit', commentId: 'c1' })));
  await list.fire('submit', ev(target({ form: 'edit', commentId: 'c1', text: 'fixed' })));
  assert.deepEqual(env.calls.find(c => c[0] === 'edit'), ['edit', 't1', 'c1', 'fixed']);
  assert.equal(env.tasks[0].comments[0].text, 'fixed');
});

test('Delete asks for confirmation before calling the API', async () => {
  const declined = setup({ confirm: false, tasks: [{ id: 't1', comments: [{ id: 'c1', author: 'bob', text: 'x' }] }] });
  const list = fakeList();
  declined.Comments.render(list, declined.tasks[0]);
  await list.fire('click', ev(target({ action: 'delete', commentId: 'c1' })));
  await tick();
  assert.equal(declined.calls.length, 0);

  const env = setup({ tasks: [{ id: 't1', comments: [{ id: 'c1', author: 'bob', text: 'x' }] }] });
  env.server.t1 = plain(env.tasks[0].comments);
  assert.equal(await env.Comments.remove(env.tasks[0], 'c1'), true);
  assert.deepEqual(env.calls[0], ['delete', 't1', 'c1']);
  assert.deepEqual(plain(env.tasks[0].comments), []);
});

test('Ctrl/Cmd+Enter in an inline form submits it without reaching the modal shortcuts', async () => {
  const env = setup();
  const list = fakeList();
  env.Comments.render(list, env.tasks[0]);
  let submitted = 0;
  let stopped = 0;
  const t = target({ form: 'reply', commentId: 'c1', text: 'x' });
  const form = t.closest('form[data-form]');
  form.requestSubmit = () => { submitted++; };
  await list.fire('keydown', ev(t, { key: 'Enter', metaKey: true, stopPropagation: () => { stopped++; } }));
  assert.equal(submitted, 1);
  assert.equal(stopped, 1);
});
