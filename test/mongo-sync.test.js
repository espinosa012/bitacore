const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBrowserModules } = require('./helpers');

// Values created inside the vm sandbox have foreign prototypes
const plain = (v) => JSON.parse(JSON.stringify(v));

/** In-memory localStorage stand-in */
function fakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
    dump: () => Object.fromEntries(data)
  };
}

/**
 * Loads mongo-sync.js (and optionally auth.js) with a scripted fetch.
 * `routes` maps "METHOD /path" to { status, body } or a function(call) returning one.
 */
function setup(routes = {}, { storage = fakeStorage(), files = ['js/mongo-sync.js'] } = {}) {
  const calls = [];
  async function fetch(url, init = {}) {
    const call = { url, method: init.method || 'GET', headers: init.headers || {}, body: init.body };
    calls.push(call);
    const key = `${call.method} ${url}`;
    let route = routes[key];
    if (typeof route === 'function') route = route(call);
    if (!route) route = { status: 404, body: { error: `no route for ${key}` } };
    const status = route.status || 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => route.body,
      blob: async () => route.blob
    };
  }
  class FakeFormData {
    constructor() { this.entries = []; }
    append(...args) { this.entries.push(args); }
  }
  class FakeFile {
    constructor(parts, name, opts) { this.parts = parts; this.name = name; this.type = opts && opts.type; }
  }
  const window = loadBrowserModules(files, {
    fetch,
    localStorage: storage,
    FormData: FakeFormData,
    File: FakeFile,
    Promise,
    Error,
    Object,
    Number,
    Array,
    String,
    Boolean,
    Set,
    encodeURIComponent
  });
  return { MongoSync: window.VG.MongoSync, Auth: window.VG.Auth, calls, storage };
}

const connected = { 'GET /api/status': { body: { ok: true, connected: true, database: 'vg-task-manager', taskCount: 3 } } };

test('checkStatus reflects the server connection', async () => {
  const { MongoSync } = setup(connected);
  const status = await MongoSync.checkStatus();
  assert.equal(status.connected, true);
  assert.equal(MongoSync.isConnected(), true);
  assert.equal(MongoSync.getCurrentDb(), 'vg-task-manager');
});

test('checkStatus reports disconnected when the server is unreachable', async () => {
  const { MongoSync } = setup({ 'GET /api/status': () => { throw new Error('offline'); } });
  const status = await MongoSync.checkStatus();
  assert.equal(status.connected, false);
  assert.equal(MongoSync.isConnected(), false);
});

test('connect throws when the server has no MongoDB connection', async () => {
  const { MongoSync } = setup({ 'GET /api/status': { body: { ok: true, connected: false } } });
  await assert.rejects(() => MongoSync.connect(), /not connected/);
});

test('login stores the token and later requests send it', async () => {
  const { MongoSync, calls, storage } = setup({
    ...connected,
    'POST /api/auth/login': { body: { ok: true, token: 'tok-1', user: { username: 'ana' } } },
    'GET /api/users': { body: { ok: true, users: [] } }
  });
  await MongoSync.login('ana', 'pw');
  assert.equal(MongoSync.getToken(), 'tok-1');
  assert.equal(storage.dump().vg_auth_token, 'tok-1');
  const loginCall = calls.find(c => c.url === '/api/auth/login');
  assert.deepEqual(JSON.parse(loginCall.body), { username: 'ana', password: 'pw' });
  assert.equal(loginCall.headers.Authorization, undefined);

  await MongoSync.fetchUsers();
  assert.equal(calls.at(-1).headers.Authorization, 'Bearer tok-1');
});

test('a 401 with a token clears it and notifies listeners', async () => {
  const { MongoSync, storage } = setup({ 'GET /api/users': { status: 401, body: { error: 'Invalid or expired token' } } },
    { storage: fakeStorage({ vg_auth_token: 'old' }) });
  let fired = 0;
  MongoSync.onUnauthorized(() => { fired++; });
  await assert.rejects(() => MongoSync.fetchUsers(), (err) => err.status === 401);
  assert.equal(MongoSync.getToken(), '');
  assert.equal(storage.dump().vg_auth_token, undefined);
  assert.equal(fired, 1);
});

test('loadTasks asks for the active project and normalizes ids', async () => {
  const { MongoSync, calls } = setup({
    ...connected,
    'GET /api/tasks?limit=5000': { body: { tags: ['x'], tasks: [{ _id: 'lud-1', name: 'A' }] } }
  });
  await MongoSync.checkStatus();
  MongoSync.setCurrentProject('project-ludum');
  const data = await MongoSync.loadTasks();
  assert.deepEqual(data.tags, ['x']);
  assert.equal(data.tasks[0].id, 'lud-1');
  assert.equal(calls.at(-1).headers['X-Project-Id'], 'project-ludum');
});

test('saveTasks sends the whole board for the project captured at call time', async () => {
  const { MongoSync, calls } = setup({ ...connected, 'PUT /api/tasks': { body: { ok: true } } });
  await MongoSync.checkStatus();
  MongoSync.setCurrentProject('p1');
  const pending = MongoSync.saveTasks({ tags: ['t'], tasks: [{ id: 'p1-1' }] });
  MongoSync.setCurrentProject('p2');
  assert.equal(await pending, true);
  const put = calls.find(c => c.method === 'PUT');
  assert.equal(put.headers['X-Project-Id'], 'p1');
  assert.deepEqual(JSON.parse(put.body), { tags: ['t'], tasks: [{ id: 'p1-1' }] });
});

test('saveTasks resolves false when the server rejects the write', async () => {
  const { MongoSync } = setup({ ...connected, 'PUT /api/tasks': { status: 500, body: { error: 'boom' } } });
  await MongoSync.checkStatus();
  MongoSync.setCurrentProject('p1');
  assert.equal(await MongoSync.saveTasks({ tags: [], tasks: [] }), false);
});

test('deleteTask calls the single-task endpoint', async () => {
  const { MongoSync, calls } = setup({ ...connected, 'DELETE /api/tasks/lud%2F1': { body: { ok: true } } });
  await MongoSync.checkStatus();
  MongoSync.setCurrentProject('project-ludum');
  assert.equal(await MongoSync.deleteTask('lud/1'), true);
  assert.equal(calls.at(-1).headers['X-Project-Id'], 'project-ludum');
});

test('uploadAttachment posts multipart data scoped to the project', async () => {
  const { MongoSync, calls } = setup({
    ...connected,
    'POST /api/files': { status: 201, body: { ok: true, fileId: 'abc', filename: 'a.png' } }
  });
  await MongoSync.checkStatus();
  MongoSync.setCurrentProject('p1');
  const res = await MongoSync.uploadAttachment('p1-1', 'a.png', { type: 'image/png' });
  assert.equal(res.fileId, 'abc');
  const post = calls.at(-1);
  assert.equal(post.headers['X-Project-Id'], 'p1');
  assert.equal(post.headers['Content-Type'], undefined, 'browser must set the multipart boundary');
  assert.equal(post.body.entries[0][0], 'file');
  assert.equal(post.body.entries[0][2], 'a.png');
});

test('downloadAttachment uses the file id, or the filename for legacy attachments', async () => {
  const { MongoSync, calls } = setup({
    ...connected,
    'GET /api/files/abc': { blob: 'BLOB-1' },
    'GET /api/files?filename=old%20file.png': { blob: 'BLOB-2' }
  });
  await MongoSync.checkStatus();
  assert.equal(await MongoSync.downloadAttachment('abc', 'x.png'), 'BLOB-1');
  assert.equal(await MongoSync.downloadAttachment(null, 'old file.png'), 'BLOB-2');
  assert.equal(calls.length, 3);
});

test('deleteAttachment treats an already missing file as deleted', async () => {
  const { MongoSync } = setup({ ...connected, 'DELETE /api/files/gone': { status: 404, body: { error: 'File not found' } } });
  await MongoSync.checkStatus();
  assert.equal(await MongoSync.deleteAttachment('t', 'a.png', 'gone'), true);
});

test('fetchProjects narrows the server list to the requested ids', async () => {
  const { MongoSync } = setup({
    ...connected,
    'GET /api/projects': { body: { projects: [{ id: 'p1', name: 'One' }, { id: 'p2' }] } }
  });
  await MongoSync.checkStatus();
  assert.deepEqual((await MongoSync.fetchProjects(['*'])).map(p => p.id), ['p1', 'p2']);
  assert.deepEqual((await MongoSync.fetchProjects(['p2'])).map(p => p.id), ['p2']);
  assert.deepEqual(plain(await MongoSync.fetchProjects([])), []);
  assert.equal((await MongoSync.fetchProjects())[1]['task-id-format'], 'p2-');
});

test('saveProjectTaskType updates when the type already exists', async () => {
  const { MongoSync, calls } = setup({
    ...connected,
    'POST /api/projects/p1/task-types': { status: 409, body: { error: 'exists' } },
    'PUT /api/projects/p1/task-types/bug': { body: { ok: true } }
  });
  await MongoSync.checkStatus();
  const doc = await MongoSync.saveProjectTaskType('p1', { id: 'Bug', name: 'Bug', color: 'red' });
  assert.equal(doc.id, 'bug');
  assert.deepEqual(calls.slice(-2).map(c => c.method), ['POST', 'PUT']);
});

test('fetchProjectTaskTypes falls back to the defaults', async () => {
  const { MongoSync } = setup({ ...connected, 'GET /api/task-types': { body: { taskTypes: [] } } });
  await MongoSync.checkStatus();
  const types = await MongoSync.fetchProjectTaskTypes('p1');
  assert.equal(types[0].id, 'task');
  assert.equal(types.length, 5);
});

test('notification helpers hit the per-user endpoints', async () => {
  const { MongoSync, calls } = setup({
    'GET /api/notifications?limit=50': { body: { notifications: [{ _id: 'n1' }], unreadCount: 1 } },
    'POST /api/notifications': { status: 201, body: { ok: true } },
    'POST /api/notifications/n1/read': { body: { ok: true } },
    'POST /api/notifications/read-all': { body: { ok: true } }
  });
  assert.deepEqual(plain(await MongoSync.fetchNotifications(50)), { notifications: [{ _id: 'n1' }], unreadCount: 1 });
  await MongoSync.sendNotifications([{ recipient: 'bob' }]);
  await MongoSync.sendNotifications([]);
  await MongoSync.markNotificationRead('n1');
  await MongoSync.markAllNotificationsRead();
  assert.deepEqual(calls.map(c => `${c.method} ${c.url}`), [
    'GET /api/notifications?limit=50',
    'POST /api/notifications',
    'POST /api/notifications/n1/read',
    'POST /api/notifications/read-all'
  ]);
});

test('Auth drops a stored user that has no session token', () => {
  const storage = fakeStorage({ vg_current_user: JSON.stringify({ username: 'ana' }) });
  const { Auth } = setup({}, { storage, files: ['js/mongo-sync.js', 'js/auth.js'] });
  assert.equal(Auth.getCurrentUser(), null);
  assert.equal(storage.dump().vg_current_user, undefined);
});

test('Auth restores a stored user while the token is present', () => {
  const storage = fakeStorage({ vg_current_user: JSON.stringify({ username: 'ana' }), vg_auth_token: 't' });
  const { Auth } = setup({}, { storage, files: ['js/mongo-sync.js', 'js/auth.js'] });
  assert.equal(Auth.getCurrentUser().username, 'ana');
});

test('Auth.login refuses while the server is not connected to MongoDB', async () => {
  const { Auth, calls } = setup({}, { files: ['js/mongo-sync.js', 'js/auth.js'] });
  await assert.rejects(() => Auth.login('ana', 'pw'), /not connected/);
  assert.equal(calls.length, 0);
});

test('Auth.login fails cleanly on bad credentials', async () => {
  const { MongoSync, Auth } = setup({
    ...connected,
    'POST /api/auth/login': { status: 401, body: { ok: false, error: 'Invalid username or password.' } }
  }, { files: ['js/mongo-sync.js', 'js/auth.js'] });
  await MongoSync.checkStatus();
  await assert.rejects(() => Auth.login('ana', 'bad'), /Invalid username or password/);
  assert.equal(Auth.getCurrentUser(), null);
});

test('Auth.login stores the normalized user and an expired token logs out', async () => {
  const storage = fakeStorage();
  let usersStatus = 200;
  const { MongoSync, Auth } = setup({
    ...connected,
    'POST /api/auth/login': { body: { ok: true, token: 'tok', user: { username: 'ana', isAdmin: true, projects: [] } } },
    'GET /api/users': () => ({ status: usersStatus, body: { users: [{ username: 'ana', isAdmin: true, projects: [] }] } })
  }, { storage, files: ['js/mongo-sync.js', 'js/auth.js'] });
  await MongoSync.checkStatus();
  const user = await Auth.login('ana', 'pw');
  assert.deepEqual(plain(user.projects), ['project-ludum']);
  assert.equal(Auth.isAdmin(), true);
  assert.equal(JSON.parse(storage.dump().vg_current_user).username, 'ana');

  usersStatus = 401;
  await Auth.fetchUsers();
  assert.equal(Auth.getCurrentUser(), null);
  assert.equal(MongoSync.getToken(), '');
});

test('saveTasks leaves the comments of tasks loaded from the server to the comments API', async () => {
  const { MongoSync, calls } = setup({
    ...connected,
    'GET /api/tasks?limit=5000': { body: { tags: [], tasks: [{ id: 'p1-1', comments: [{ id: 'c1' }] }] } },
    'PUT /api/tasks': { body: { ok: true } }
  });
  await MongoSync.checkStatus();
  MongoSync.setCurrentProject('p1');
  await MongoSync.loadTasks();
  await MongoSync.saveTasks({ tags: [], tasks: [
    { id: 'p1-1', name: 'old', comments: [{ id: 'stale' }] },
    { id: 'p1-2', name: 'new', comments: [{ id: 'imported' }] }
  ] });
  const sent = JSON.parse(calls.find(c => c.method === 'PUT').body).tasks;
  assert.equal('comments' in sent[0], false);
  assert.deepEqual(sent[1].comments, [{ id: 'imported' }]);

  // After the save the new task is known too
  await MongoSync.saveTasks({ tags: [], tasks: [{ id: 'p1-2', comments: [{ id: 'later' }] }] });
  const second = JSON.parse(calls.filter(c => c.method === 'PUT')[1].body).tasks;
  assert.equal('comments' in second[0], false);
});

test('stripServerComments copies instead of mutating the board task', () => {
  const { MongoSync } = setup();
  const task = { id: 'a', comments: [1] };
  const out = MongoSync.stripServerComments(task, new Set(['a']));
  assert.equal('comments' in out, false);
  assert.deepEqual(plain(task.comments), [1]);
  assert.equal(MongoSync.stripServerComments(task, new Set()), task);
});

test('comment calls hit the comments endpoints with the project header', async () => {
  const { MongoSync, calls } = setup({
    ...connected,
    'GET /api/tasks/a%20b/comments': { body: { ok: true, comments: [{ id: 'c1' }] } },
    'POST /api/tasks/a%20b/comments': (call) => ({ status: 201, body: { ok: true, comment: { id: 'c2', ...JSON.parse(call.body) } } }),
    'PUT /api/tasks/a%20b/comments/c%2F1': { body: { ok: true, comment: { id: 'c/1', text: 'new' } } },
    'DELETE /api/tasks/a%20b/comments/c1': { body: { ok: true, mode: 'soft', removedIds: [] } }
  });
  await MongoSync.checkStatus();
  MongoSync.setCurrentProject('p1');

  assert.deepEqual(plain(await MongoSync.fetchComments('a b')), [{ id: 'c1' }]);
  assert.deepEqual(plain(await MongoSync.addComment('a b', 'hi')), { id: 'c2', text: 'hi' });
  assert.deepEqual(plain(await MongoSync.addComment('a b', 'yo', 'c1')), { id: 'c2', text: 'yo', parentId: 'c1' });
  assert.equal((await MongoSync.editComment('a b', 'c/1', 'new')).text, 'new');
  assert.deepEqual(plain(await MongoSync.deleteComment('a b', 'c1')), { mode: 'soft', removedIds: [] });
  assert.ok(calls.filter(c => c.url.includes('/comments')).every(c => c.headers['X-Project-Id'] === 'p1'));
});

test('comment calls fail clearly when offline or rejected', async () => {
  const offline = setup({});
  await assert.rejects(() => offline.MongoSync.fetchComments('a'), /not connected/);

  const { MongoSync } = setup({ ...connected, 'POST /api/tasks/a/comments': { status: 400, body: { ok: false, error: 'Cannot reply to a deleted comment.' } } });
  await MongoSync.checkStatus();
  MongoSync.setCurrentProject('p1');
  await assert.rejects(() => MongoSync.addComment('a', 'x', 'gone'), (err) => err.status === 400 && /deleted comment/.test(err.message));
});
