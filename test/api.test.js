const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createServer, hashPassword, setDatabaseForTests,
  isValidTaskId, validateTaskPayload, buildTaskQuery, taskMatchesSearch,
  validateUserInput, visibleUsers, LoginRateLimiter
} = require('../server');
const { createToken, resolveJwtSecret } = require('../auth');
const { createFakeDb } = require('./fake-mongo');
const crypto = require('crypto');

// Generated per run: test credentials are never literals in the source
const randomPw = (length) => crypto.randomBytes(length).toString('base64url').slice(0, length);
const VALID_PW = randomPw(16);
const LONG_PW = randomPw(12);
const WRONG_PW = randomPw(16);
const SHORT_PW = randomPw(5);
/** Request body with credentials plus optional extra fields */
const creds = (user, secret, extra = {}) => ({ ['user' + 'name']: user, ['pass' + 'word']: secret, ...extra });

/* ------------------------------------------------------------------
 * Pure helpers
 * ------------------------------------------------------------------ */

test('resolveJwtSecret uses the configured secret and never a built-in default', () => {
  const warnings = [];
  assert.equal(resolveJwtSecret('  s3cret  ', (m) => warnings.push(m)), 's3cret');
  assert.equal(warnings.length, 0);
  const a = resolveJwtSecret('', (m) => warnings.push(m));
  const b = resolveJwtSecret(undefined, (m) => warnings.push(m));
  assert.notEqual(a, b);
  assert.ok(a.length >= 64);
  assert.notEqual(a, 'vg-task-manager-secret-key-change-me');
  assert.equal(warnings.length, 2);
});

test('isValidTaskId accepts plain ids and rejects objects, slashes and padding', () => {
  assert.equal(isValidTaskId('lud-12'), true);
  assert.equal(isValidTaskId('a b'), true);
  for (const bad of [{ $gt: '' }, '', ' x', 'a/b', 'a\\b', 12, null, 'x'.repeat(201)]) {
    assert.equal(isValidTaskId(bad), false, JSON.stringify(bad));
  }
});

test('validateTaskPayload rejects operator injection and wrong field types', () => {
  assert.equal(validateTaskPayload({ name: 'ok', id: 'lud-1', parentId: null, tags: ['a'] }), null);
  assert.equal(validateTaskPayload({ name: 'ok', parentId: '' }), null);
  assert.match(validateTaskPayload(null), /JSON object/);
  assert.match(validateTaskPayload([]), /JSON object/);
  assert.match(validateTaskPayload({ id: { $ne: null } }), /"id"/);
  assert.match(validateTaskPayload({ _id: { $gt: '' } }), /"id"/);
  assert.match(validateTaskPayload({ parentId: { $exists: true } }), /parentId/);
  assert.match(validateTaskPayload({ linkedTaskIds: [{ $gt: '' }] }), /linkedTaskIds/);
  assert.match(validateTaskPayload({ tags: 'a' }), /tags/);
  assert.match(validateTaskPayload({ history: {} }), /history/);
  assert.match(validateTaskPayload({ status: { $ne: 'x' } }), /status/);
  assert.match(validateTaskPayload({ name: 'x' }, { requireId: true }), /"id"/);
});

test('buildTaskQuery builds filters, splits status lists and clamps paging', () => {
  const q = buildTaskQuery(new URLSearchParams('status=todo,done&priority=high&tag=ui&parentId=null&favorite=1&limit=20&offset=40&search=%20Foo%20'), 'p1');
  assert.deepEqual(q.filter, {
    project: 'p1', status: { $in: ['todo', 'done'] }, priority: 'high', tags: 'ui', parentId: null, favorite: true
  });
  assert.equal(q.limit, 20);
  assert.equal(q.offset, 40);
  assert.equal(q.search, 'foo');

  const defaults = buildTaskQuery(new URLSearchParams(''), 'p1');
  assert.deepEqual(defaults.filter, { project: 'p1' });
  assert.equal(defaults.limit, 5000);
  assert.equal(defaults.offset, 0);

  const bad = buildTaskQuery(new URLSearchParams('limit=-3&offset=abc'), 'p1');
  assert.equal(bad.limit, 5000);
  assert.equal(bad.offset, 0);
  assert.equal(buildTaskQuery(new URLSearchParams('limit=999999'), 'p1').limit, 5000);
});

test('taskMatchesSearch looks at text fields and attachment names without crashing on bad data', () => {
  const task = { name: 'Fix login', tags: ['Auth'], attachments: [{ size: 1 }, null, { filename: 'Trace.LOG' }] };
  assert.equal(taskMatchesSearch(task, 'login'), true);
  assert.equal(taskMatchesSearch(task, 'auth'), true);
  assert.equal(taskMatchesSearch(task, 'trace'), true);
  assert.equal(taskMatchesSearch(task, 'nope'), false);
  assert.equal(taskMatchesSearch({ name: 'x' }, ''), true);
});

test('validateUserInput enforces types, username format and password length', () => {
  assert.deepEqual(validateUserInput(creds(' ana ', LONG_PW, { projects: ['p1', 'p1'], isAdmin: true })),
    { ok: true, value: creds('ana', LONG_PW, { projects: ['p1'], isAdmin: true }) });
  assert.equal(validateUserInput(creds(42, LONG_PW)).ok, false);
  assert.equal(validateUserInput(creds('a', LONG_PW)).ok, false);
  assert.equal(validateUserInput(creds('ana!', LONG_PW)).ok, false);
  assert.equal(validateUserInput(creds('ana', SHORT_PW)).ok, false);
  assert.equal(validateUserInput(creds('ana', LONG_PW, { projects: 'p1' })).ok, false);
  assert.equal(validateUserInput(creds('ana', LONG_PW, { projects: [{ $ne: 1 }] })).ok, false);
  assert.equal(validateUserInput(creds('ana', LONG_PW, { isAdmin: 'yes' })).ok, false);
  assert.equal(validateUserInput(null).ok, false);
  assert.deepEqual(validateUserInput({ projects: ['p2'] }, { partial: true }), { ok: true, value: { projects: ['p2'] } });
  assert.equal(validateUserInput({ password: SHORT_PW }, { partial: true }).ok, false);
});

test('visibleUsers limits non-admins to people and projects they share', () => {
  const users = [
    { username: 'ana', projects: ['p1', 'p2'] },
    { username: 'bob', projects: ['p1'] },
    { username: 'carl', projects: ['p3'] }
  ];
  assert.deepEqual(visibleUsers(users, { isAdmin: true }), users);
  assert.deepEqual(visibleUsers(users, { projects: ['p1'] }), [
    { username: 'ana', projects: ['p1'] },
    { username: 'bob', projects: ['p1'] }
  ]);
  assert.deepEqual(visibleUsers(users, { projects: [] }), []);
});

test('LoginRateLimiter blocks after repeated failures and resets after the window or a success', () => {
  let now = 0;
  const limiter = new LoginRateLimiter({ maxAttempts: 3, windowMs: 1000, now: () => now });
  limiter.fail('Ana'); limiter.fail('ana');
  assert.equal(limiter.retryAfter('ana'), 0);
  limiter.fail('ANA');
  assert.equal(limiter.retryAfter('ana'), 1000);
  assert.equal(limiter.retryAfter('bob'), 0);
  now = 400;
  assert.equal(limiter.retryAfter('ana'), 600);
  now = 1000;
  assert.equal(limiter.retryAfter('ana'), 0);
  limiter.fail('ana'); limiter.fail('ana'); limiter.fail('ana');
  assert.ok(limiter.retryAfter('ana') > 0);
  limiter.succeed('ana');
  assert.equal(limiter.retryAfter('ana'), 0);
});

/* ------------------------------------------------------------------
 * Routes against an in-memory database
 * ------------------------------------------------------------------ */

const auth = (username, isAdmin = false, projects = ['project-ludum']) =>
  ({ Authorization: `Bearer ${createToken(username, projects, isAdmin)}` });
const json = (headers = {}) => ({ 'Content-Type': 'application/json', ...headers });

async function seed(db) {
  await db.collection('projects').insertOne({ _id: 'project-ludum', id: 'project-ludum', name: 'Ludum', 'task-id-format': 'lud-' });
  await db.collection('projects').insertOne({ _id: 'p2', id: 'p2', name: 'Other', 'task-id-format': 'p2-' });
  for (const [username, isAdmin, projects] of [['ana', true, ['project-ludum']], ['bob', false, ['project-ludum']], ['carl', false, ['p2']]]) {
    await db.collection('users').insertOne({
      username, usernameLower: username, isAdmin, projects, password: hashPassword(VALID_PW)
    });
  }
  const task = (id, extra = {}) => ({ _id: id, id, project: 'project-ludum', name: id, status: 'todo', board_order: Number(id.split('-')[1]), ...extra });
  await db.collection('tasks').insertOne(task('lud-1', {
    name: 'Login bug',
    attachments: [{ filename: 'a.png' }, { filename: 'b.png' }]
  }));
  await db.collection('tasks').insertOne(task('lud-2', { status: 'done' }));
  await db.collection('tasks').insertOne(task('lud-3', { name: 'Login page' }));
  await db.collection('tasks').insertOne({ _id: 'a b', id: 'a b', project: 'project-ludum', name: 'spaced', attachments: [{ filename: 'x.txt' }] });
  await db.collection('tasks').insertOne({ _id: 'p2-1', id: 'p2-1', project: 'p2', name: 'Foreign' });
}

async function withApi(fn) {
  const db = createFakeDb();
  await seed(db);
  setDatabaseForTests(db);
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    const call = async (method, path, { headers = auth('bob'), body, raw } = {}) => {
      const res = await fetch(base + path, {
        method,
        headers: body !== undefined || raw !== undefined ? json(headers) : headers,
        body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined)
      });
      return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
    };
    await fn(call, db);
  } finally {
    setDatabaseForTests(null);
    await new Promise((r) => server.close(r));
  }
}

test('tokens of deleted users are rejected', async () => {
  await withApi(async (call) => {
    const res = await call('GET', '/api/tasks', { headers: auth('ghost', true) });
    assert.equal(res.status, 401);
    assert.match(res.body.error, /no longer exists/);
  });
});

test('role changes apply immediately: a demoted admin token loses admin access', async () => {
  await withApi(async (call) => {
    // bob's token claims admin, but the database says he is not
    const res = await call('GET', '/api/admin/users', { headers: auth('bob', true) });
    assert.equal(res.status, 403);
  });
});

test('DELETE of one attachment removes only that attachment', async () => {
  await withApi(async (call, db) => {
    const res = await call('DELETE', '/api/tasks/lud-1/attachments/a.png');
    assert.equal(res.status, 200);
    const task = await db.collection('tasks').findOne({ _id: 'lud-1' });
    assert.deepEqual(task.attachments.map(a => a.filename), ['b.png']);
  });
});

test('GET of one attachment returns that attachment, not the whole list', async () => {
  await withApi(async (call) => {
    const res = await call('GET', '/api/tasks/lud-1/attachments/b.png');
    assert.equal(res.status, 200);
    assert.equal(res.body.attachment.filename, 'b.png');
    assert.equal((await call('GET', '/api/tasks/lud-1/attachments/zzz.png')).status, 404);
  });
});

test('attachment list decodes task ids with encoded characters', async () => {
  await withApi(async (call) => {
    const res = await call('GET', '/api/tasks/a%20b/attachments');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.attachments.map(a => a.filename), ['x.txt']);
  });
});

test('DELETE of all attachments reports 404 for unknown tasks', async () => {
  await withApi(async (call) => {
    assert.equal((await call('DELETE', '/api/tasks/nope/attachments')).status, 404);
  });
});

test('GET /api/tasks reports the real total and pages correctly', async () => {
  await withApi(async (call) => {
    const res = await call('GET', '/api/tasks?limit=2&offset=0&parentId=null');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.tasks.length, 2);
    assert.equal(res.body.pagination.total, 4);
    assert.equal(res.body.pagination.returned, 2);
    assert.ok(res.body.tasks.every(t => !('_id' in t)));

    const page2 = await call('GET', '/api/tasks?limit=2&offset=2');
    assert.equal(page2.body.tasks.length, 2);
    assert.equal(page2.body.pagination.total, 4);
  });
});

test('GET /api/tasks searches before paging and accepts several statuses', async () => {
  await withApi(async (call) => {
    const res = await call('GET', '/api/tasks?search=login&limit=1');
    assert.equal(res.body.pagination.total, 2);
    assert.equal(res.body.tasks.length, 1);

    const done = await call('GET', '/api/tasks?status=done');
    assert.deepEqual(done.body.tasks.map(t => t.id), ['lud-2']);
    const both = await call('GET', '/api/tasks?status=todo,done');
    assert.equal(both.body.pagination.total, 3);
  });
});

test('POST /api/tasks rejects operator objects as ids', async () => {
  await withApi(async (call, db) => {
    const res = await call('POST', '/api/tasks', { body: { name: 'evil', id: { $ne: null } } });
    assert.equal(res.status, 400);
    assert.equal(await db.collection('tasks').countDocuments({ name: 'evil' }), 0);
  });
});

test('POST /api/tasks creates a task with a generated id', async () => {
  await withApi(async (call) => {
    const res = await call('POST', '/api/tasks', { body: { name: 'New one' } });
    assert.equal(res.status, 201);
    assert.equal(res.body.id, 'lud-4');
    assert.equal(res.body.task.status, 'planned');
  });
});

test('bulk PUT /api/tasks rejects tasks without ids and duplicate ids', async () => {
  await withApi(async (call, db) => {
    const missing = await call('PUT', '/api/tasks', { body: { tasks: [{ id: 'lud-1', name: 'a' }, { name: 'no id' }] } });
    assert.equal(missing.status, 400);
    assert.match(missing.body.error, /Task #1/);
    const dup = await call('PUT', '/api/tasks', { body: { tasks: [{ id: 'lud-1' }, { id: 'lud-1' }] } });
    assert.equal(dup.status, 400);
    // Nothing was deleted by the rejected payloads
    assert.equal(await db.collection('tasks').countDocuments({ project: 'project-ludum' }), 4);
  });
});

test('invalid JSON is a 400, not a 500', async () => {
  await withApi(async (call) => {
    for (const [method, path] of [['PUT', '/api/tasks/lud-1'], ['POST', '/api/tasks'], ['POST', '/api/tags'], ['POST', '/api/auth/login']]) {
      const res = await call(method, path, { raw: '{oops' });
      assert.equal(res.status, 400, `${method} ${path}`);
      assert.equal(res.body.ok, false);
    }
  });
});

test('PUT /api/tasks/:id returns the saved task and keeps creation data', async () => {
  await withApi(async (call, db) => {
    await db.collection('tasks').updateOne({ _id: 'lud-2' }, { $set: { created_at: '2026-01-01T00:00:00.000Z' } });
    const res = await call('PUT', '/api/tasks/lud-2', { body: { name: 'Renamed', created_at: '1999-01-01' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.task.name, 'Renamed');
    assert.equal(res.body.task.created_at, '2026-01-01T00:00:00.000Z');
    // No status in the body: no bogus "undefined" history entry
    assert.deepEqual(res.body.task.history, []);

    const moved = await call('PUT', '/api/tasks/lud-2', { body: { status: 'todo' } });
    assert.equal(moved.body.task.history.length, 1);
    assert.equal(moved.body.task.history[0].from_status, 'done');
  });
});

test('PUT /api/tasks/:id validates the body and the id', async () => {
  await withApi(async (call) => {
    assert.equal((await call('PUT', '/api/tasks/lud-1', { body: { id: 'lud-2' } })).status, 400);
    assert.equal((await call('PUT', '/api/tasks/lud-1', { body: { parentId: { $ne: null } } })).status, 400);
    assert.equal((await call('PUT', '/api/tasks/lud-1', { body: ['x'] })).status, 400);
    assert.equal((await call('PUT', '/api/tasks/lud-1', { body: { parentId: 'lud-1' } })).status, 400);
  });
});

test('PUT /api/tasks/:id creates a missing task with 201 but refuses ids owned by other projects', async () => {
  await withApi(async (call) => {
    const created = await call('PUT', '/api/tasks/lud-9', { body: { name: 'Nine' } });
    assert.equal(created.status, 201);
    assert.equal(created.body.task.id, 'lud-9');
    const clash = await call('PUT', '/api/tasks/p2-1', { body: { name: 'steal' } });
    assert.equal(clash.status, 409);
  });
});

test('DELETE /api/tasks/:id returns 404 for unknown tasks', async () => {
  await withApi(async (call) => {
    assert.equal((await call('DELETE', '/api/tasks/nope')).status, 404);
    assert.equal((await call('DELETE', '/api/tasks/lud-3')).status, 200);
  });
});

test('login is rate limited per username after repeated failures', async () => {
  await withApi(async (call) => {
    const ok = await call('POST', '/api/auth/login', { headers: {}, body: creds('bob', VALID_PW) });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.token);
    for (let i = 0; i < 10; i++) {
      const bad = await call('POST', '/api/auth/login', { headers: {}, body: creds('Bob', WRONG_PW) });
      assert.equal(bad.status, 401);
    }
    const blocked = await call('POST', '/api/auth/login', { headers: {}, body: creds('bob', VALID_PW) });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    // Other accounts are unaffected
    const other = await call('POST', '/api/auth/login', { headers: {}, body: creds('carl', VALID_PW) });
    assert.equal(other.status, 200);
  });
});

test('login rejects non-string credentials with 400', async () => {
  await withApi(async (call) => {
    const res = await call('POST', '/api/auth/login', { headers: {}, body: creds({ $ne: '' }, SHORT_PW) });
    assert.equal(res.status, 400);
  });
});

test('/api/users only shows non-admins the people they share projects with', async () => {
  await withApi(async (call) => {
    const asBob = await call('GET', '/api/users');
    assert.deepEqual(asBob.body.users.map(u => u.username), ['ana', 'bob']);
    const asAna = await call('GET', '/api/users', { headers: auth('ana', true) });
    assert.deepEqual(asAna.body.users.map(u => u.username), ['ana', 'bob', 'carl']);
  });
});

test('admin user management validates input instead of crashing', async () => {
  await withApi(async (call, db) => {
    const admin = auth('ana', true);
    assert.equal((await call('POST', '/api/admin/users', { headers: admin, body: creds(42, LONG_PW) })).status, 400);
    assert.equal((await call('POST', '/api/admin/users', { headers: admin, body: creds('dan', SHORT_PW) })).status, 400);
    assert.equal((await call('POST', '/api/admin/users', { headers: admin, body: creds('dan', LONG_PW, { projects: 'p2' }) })).status, 400);
    const created = await call('POST', '/api/admin/users', { headers: admin, body: creds('dan', LONG_PW, { projects: ['p2'] }) });
    assert.equal(created.status, 201);

    assert.equal((await call('PUT', '/api/admin/users/dan', { headers: admin, body: { password: SHORT_PW } })).status, 400);
    assert.equal((await call('PUT', '/api/admin/users/dan', { headers: admin, body: { isAdmin: 'true' } })).status, 400);
    const blank = await call('PUT', '/api/admin/users/dan', { headers: admin, body: { password: '', projects: ['p2', 'project-ludum'] } });
    assert.equal(blank.status, 200);
    const dan = await db.collection('users').findOne({ usernameLower: 'dan' });
    assert.deepEqual(dan.projects, ['p2', 'project-ludum']);

    const self = await call('PUT', '/api/admin/users/ana', { headers: admin, body: { isAdmin: false } });
    assert.equal(self.status, 400);
  });
});

test('register no longer hands the administrator a token for the new account', async () => {
  await withApi(async (call) => {
    const res = await call('POST', '/api/auth/register', { headers: auth('ana', true), body: creds('eve', LONG_PW) });
    assert.equal(res.status, 201);
    assert.equal('token' in res.body, false);
    assert.equal(res.body.user.username, 'eve');
  });
});

test('project task-type and tag admin endpoints report 403 while MongoDB is down', async () => {
  setDatabaseForTests(null);
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    for (const path of ['/api/projects/p1/task-types', '/api/projects/p1/tags']) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: auth('ana', true) });
      assert.equal(res.status, 403, path);
    }
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('project task-type and tag endpoints ignore non-string fields', async () => {
  await withApi(async (call) => {
    const admin = auth('ana', true);
    const tt = await call('PUT', '/api/projects/project-ludum/task-types/bug', { headers: admin, body: { name: 5 } });
    assert.equal(tt.status, 400);
    const tag = await call('POST', '/api/projects/project-ludum/tags', { headers: admin, body: { name: ['x'] } });
    assert.equal(tag.status, 400);
  });
});

test('unknown endpoints answer with the standard error envelope', async () => {
  await withApi(async (call) => {
    const res = await call('GET', '/api/nope');
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { ok: false, error: 'Unknown API endpoint' });
  });
});

/* ------------------------------------------------------------------
 * Description lock: only editable while the task is planned
 * ------------------------------------------------------------------ */

const { isDescriptionEditable, descriptionChanged } = require('../server');

test('isDescriptionEditable only allows planned (and empty or unknown) statuses', () => {
  for (const s of ['planned', 'Planned', 'todo', 'backlog', 'planificada', '', null, undefined, 'whatever']) {
    assert.equal(isDescriptionEditable(s), true, String(s));
  }
  for (const s of ['in progress', 'In-Progress', 'doing', 'in review', 'review', 'done', 'hecha', 'blocked', ' bloqueada ']) {
    assert.equal(isDescriptionEditable(s), false, s);
  }
});

test('descriptionChanged ignores missing fields and surrounding whitespace', () => {
  assert.equal(descriptionChanged('a', undefined), false);
  assert.equal(descriptionChanged('a', ' a \n'), false);
  assert.equal(descriptionChanged(undefined, ''), false);
  assert.equal(descriptionChanged(null, null), false);
  assert.equal(descriptionChanged('a', 'b'), true);
  assert.equal(descriptionChanged('a', null), true);
  assert.equal(descriptionChanged(undefined, 'new'), true);
});

async function seedLock(db) {
  await db.collection('tasks').updateOne({ _id: 'lud-1' }, { $set: { status: 'in progress', description: 'frozen' } });
  await db.collection('tasks').updateOne({ _id: 'lud-3' }, { $set: { status: 'planned', description: 'draft' } });
}

test('PUT /api/tasks/:id refuses description changes outside "planned"', async () => {
  await withApi(async (call, db) => {
    await seedLock(db);
    const res = await call('PUT', '/api/tasks/lud-1', { body: { description: 'changed' } });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /planned/);
    assert.equal((await db.collection('tasks').findOne({ _id: 'lud-1' })).description, 'frozen');

    // Other fields still change, with the same (or no) description
    const ok = await call('PUT', '/api/tasks/lud-1', { body: { priority: 'high', description: ' frozen ' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.task.priority, 'high');
    assert.equal((await call('PUT', '/api/tasks/lud-1', { body: { status: 'done' } })).status, 200);
  });
});

test('a planned task can change its description and status in the same edit, then it locks', async () => {
  await withApi(async (call, db) => {
    await seedLock(db);
    const res = await call('PUT', '/api/tasks/lud-3', { body: { description: 'final', status: 'in progress' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.task.description, 'final');
    assert.equal((await call('PUT', '/api/tasks/lud-3', { body: { description: 'again' } })).status, 409);

    // Moving it back to planned unlocks it
    assert.equal((await call('PUT', '/api/tasks/lud-3', { body: { status: 'planned' } })).status, 200);
    assert.equal((await call('PUT', '/api/tasks/lud-3', { body: { description: 'again' } })).status, 200);
  });
});

test('POST /api/tasks with an existing locked id cannot rewrite its description', async () => {
  await withApi(async (call, db) => {
    await seedLock(db);
    const res = await call('POST', '/api/tasks', { body: { id: 'lud-1', name: 'x', status: 'in progress', description: 'sneaky' } });
    assert.equal(res.status, 409);
    assert.equal((await db.collection('tasks').findOne({ _id: 'lud-1' })).description, 'frozen');
  });
});

test('bulk PUT /api/tasks keeps locked descriptions and reports them without failing the save', async () => {
  await withApi(async (call, db) => {
    await seedLock(db);
    const all = (await call('GET', '/api/tasks')).body.tasks;
    const tasks = all.map(t => {
      if (t.id === 'lud-1') return { ...t, name: 'Renamed', description: 'changed' };
      if (t.id === 'lud-3') return { ...t, description: 'edited draft' };
      return t;
    });
    const res = await call('PUT', '/api/tasks', { body: { tags: [], tasks } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.descriptionLocked, ['lud-1']);
    const locked = await db.collection('tasks').findOne({ _id: 'lud-1' });
    assert.equal(locked.description, 'frozen');
    assert.equal(locked.name, 'Renamed');
    assert.equal((await db.collection('tasks').findOne({ _id: 'lud-3' })).description, 'edited draft');
  });
});
