/**
 * bitacore: Backend API client
 * Talks to the bitacore server (server.js) on the same origin. The server owns
 * the MongoDB connection; the browser only holds the user's JWT session token.
 */
(function() {
  window.VG = window.VG || {};

  const STORAGE_KEY_TOKEN = 'vg_auth_token';
  const DEFAULT_DB = 'vg-task-manager';
  const DEFAULT_PROJECT_ID = 'project-ludum';
  const DEFAULT_TASK_TYPES = [
    { id: 'task', name: 'Task', icon: 'check square outline', color: 'blue' },
    { id: 'bug', name: 'Bug', icon: 'bug', color: 'red' },
    { id: 'analysis', name: 'Analysis', icon: 'search', color: 'teal' },
    { id: 'feature', name: 'Feature', icon: 'star', color: 'green' },
    { id: 'openspec-change', name: 'OpenSpec Change', icon: 'code branch', color: 'purple' }
  ];

  let isConnected = false;
  let currentDb = DEFAULT_DB;
  let currentProject = null;
  let taskCount = 0;
  let authToken = '';
  // Ids of tasks the server already has: their comments are only changed
  // through the comments endpoints, never by a board save
  let serverTaskIds = new Set();
  const connectionListeners = [];
  const unauthorizedListeners = [];

  try {
    authToken = localStorage.getItem(STORAGE_KEY_TOKEN) || '';
  } catch (e) {
    authToken = '';
  }

  function getToken() {
    return authToken;
  }

  function setToken(token) {
    authToken = token || '';
    try {
      if (authToken) localStorage.setItem(STORAGE_KEY_TOKEN, authToken);
      else localStorage.removeItem(STORAGE_KEY_TOKEN);
    } catch (e) {}
  }

  function onConnectionChange(fn) {
    if (typeof fn === 'function') connectionListeners.push(fn);
  }

  /** Called when the server rejects the session token (expired or revoked) */
  function onUnauthorized(fn) {
    if (typeof fn === 'function') unauthorizedListeners.push(fn);
  }

  function notifyChange() {
    const state = { isConnected, currentDb, currentProject, taskCount };
    connectionListeners.forEach(fn => {
      try { fn(state); } catch (e) { console.error(e); }
    });
  }

  function requireProject(projectId) {
    const pid = projectId || currentProject;
    if (!pid) throw new Error('No active project selected.');
    return pid;
  }

  // Writes are chained so requests never land out of order
  let writeQueue = Promise.resolve();
  function enqueueWrite(fn) {
    const run = writeQueue.then(fn, fn);
    writeQueue = run.catch(() => {});
    return run;
  }

  /**
   * Calls the bitacore REST API.
   * @param {string} method
   * @param {string} path - Path starting with /api/.
   * @param {{ body?: any, project?: string|null, raw?: boolean }} [opts]
   *   `body` is sent as JSON unless it is FormData; `project` sets X-Project-Id;
   *   `raw` returns the Response instead of parsed JSON.
   */
  async function request(method, path, opts = {}) {
    const headers = {};
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    if (opts.project) headers['X-Project-Id'] = opts.project;

    let body;
    if (opts.body !== undefined) {
      if (typeof FormData !== 'undefined' && opts.body instanceof FormData) {
        body = opts.body; // the browser sets the multipart boundary
      } else {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(opts.body);
      }
    }

    let res;
    try {
      res = await fetch(path, { method, headers, body, cache: 'no-store' });
    } catch (netErr) {
      throw new Error(`Cannot reach the bitacore server: ${netErr.message}`);
    }

    if (res.status === 401 && authToken) {
      setToken('');
      unauthorizedListeners.forEach(fn => {
        try { fn(); } catch (e) { console.error(e); }
      });
    }

    if (opts.raw) {
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw Object.assign(new Error(err.error || `Request failed with HTTP ${res.status}`), { status: res.status });
      }
      return res;
    }

    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = (data && (data.error || data.message)) || `Request failed with HTTP ${res.status}`;
      throw Object.assign(new Error(msg), { status: res.status });
    }
    return data || {};
  }

  /* -------------------------------------------------------------
   * CONNECTION (owned by the server)
   * ------------------------------------------------------------- */

  async function checkStatus() {
    try {
      const status = await request('GET', '/api/status');
      isConnected = Boolean(status.connected);
      currentDb = status.database || DEFAULT_DB;
      taskCount = typeof status.taskCount === 'number' ? status.taskCount : 0;
      notifyChange();
      return { connected: isConnected, database: currentDb, taskCount };
    } catch (e) {
      console.warn('[MongoSync] checkStatus failed:', e.message);
      isConnected = false;
      notifyChange();
      return { connected: false, error: e.message };
    }
  }

  /** Re-checks the server connection; throws if the server is not connected to MongoDB */
  async function connect() {
    const status = await checkStatus();
    if (!status.connected) {
      throw new Error(status.error || 'The server is not connected to MongoDB yet. Check the server configuration and try again.');
    }
    return { ok: true, database: status.database, taskCount: status.taskCount };
  }

  function setCurrentProject(projectId) {
    currentProject = projectId ? String(projectId).trim() : null;
    notifyChange();
  }

  /* -------------------------------------------------------------
   * AUTH & USERS
   * ------------------------------------------------------------- */

  async function bootstrapStatus() {
    const res = await request('GET', '/api/auth/bootstrap-status');
    return Boolean(res.bootstrapNeeded);
  }

  async function login(username, password) {
    const res = await request('POST', '/api/auth/login', { body: { username, password } });
    setToken(res.token);
    return res.user;
  }

  async function bootstrap(username, password) {
    const res = await request('POST', '/api/auth/bootstrap', { body: { username, password } });
    setToken(res.token);
    return res.user;
  }

  function logout() {
    setToken('');
    request('POST', '/api/auth/logout').catch(() => {});
  }

  async function fetchUsers() {
    const res = await request('GET', '/api/users');
    return Array.isArray(res.users) ? res.users : [];
  }

  async function adminCreateUser(user) {
    const res = await request('POST', '/api/admin/users', { body: user });
    return res.user;
  }

  async function adminUpdateUser(username, update) {
    await request('PUT', `/api/admin/users/${encodeURIComponent(username)}`, { body: update });
    return true;
  }

  async function adminDeleteUser(username) {
    await request('DELETE', `/api/admin/users/${encodeURIComponent(username)}`);
    return true;
  }

  /* -------------------------------------------------------------
   * TASKS
   * ------------------------------------------------------------- */

  async function loadTasks() {
    if (!isConnected) {
      throw new Error('The server is not connected to MongoDB.');
    }
    const projectId = requireProject();
    const res = await request('GET', '/api/tasks?limit=5000', { project: projectId });
    const tasks = Array.isArray(res.tasks) ? res.tasks.map(t => ({ ...t, id: String(t.id || t._id) })) : [];
    taskCount = tasks.length;
    serverTaskIds = new Set(tasks.map(t => t.id));
    return { tags: Array.isArray(res.tags) ? res.tags : [], tasks };
  }

  /** Saves the board document ({ tags, tasks }) of the active project */
  async function saveTasks(doc) {
    if (!isConnected) return false;
    // Captured now so a project switch while the write is queued cannot
    // save this board into the newly selected project
    const projectId = currentProject;
    if (!projectId) return false;
    const payload = doc || window.VG.App.buildDocument();
    const rawTasks = payload && Array.isArray(payload.tasks) ? payload.tasks : (Array.isArray(payload) ? payload : []);
    const tasksList = rawTasks.map(t => stripServerComments(t, serverTaskIds));
    const tagsList = payload && Array.isArray(payload.tags) ? payload.tags.slice() : [];

    return enqueueWrite(async () => {
      try {
        await request('PUT', '/api/tasks', { project: projectId, body: { tags: tagsList, tasks: tasksList } });
        taskCount = tasksList.length;
        serverTaskIds = new Set(tasksList.map(t => String(t.id)));
        notifyChange();
        return true;
      } catch (err) {
        console.warn('[MongoSync] Could not save tasks:', err);
        return false;
      }
    });
  }

  /**
   * A task as sent by a board save. Tasks the server already has go without
   * `comments`, so a save never drops comments someone else posted meanwhile;
   * new tasks (created here or imported) keep theirs.
   */
  function stripServerComments(task, knownIds) {
    if (!task || !knownIds.has(String(task.id))) return task;
    const copy = { ...task };
    delete copy.comments;
    return copy;
  }

  /* -------------------------------------------------------------
   * COMMENTS (threads: a reply carries the parentId it answers)
   * ------------------------------------------------------------- */

  function commentsPath(taskId, commentId) {
    const base = `/api/tasks/${encodeURIComponent(taskId)}/comments`;
    return commentId ? `${base}/${encodeURIComponent(commentId)}` : base;
  }

  function requireConnection() {
    if (!isConnected) throw new Error('The server is not connected to MongoDB.');
    return requireProject();
  }

  /** Flat comment list of a task, as stored on the server */
  async function fetchComments(taskId) {
    const projectId = requireConnection();
    const res = await request('GET', commentsPath(taskId), { project: projectId });
    return Array.isArray(res.comments) ? res.comments : [];
  }

  /** Posts a comment, or a reply when `parentId` is given; resolves to the stored comment */
  async function addComment(taskId, text, parentId = null) {
    const projectId = requireConnection();
    const body = parentId ? { text, parentId } : { text };
    return enqueueWrite(async () => (await request('POST', commentsPath(taskId), { project: projectId, body })).comment);
  }

  async function editComment(taskId, commentId, text) {
    const projectId = requireConnection();
    return enqueueWrite(async () => (await request('PUT', commentsPath(taskId, commentId), { project: projectId, body: { text } })).comment);
  }

  /** Resolves to { mode: 'soft'|'hard', removedIds } */
  async function deleteComment(taskId, commentId) {
    const projectId = requireConnection();
    return enqueueWrite(async () => {
      const res = await request('DELETE', commentsPath(taskId, commentId), { project: projectId });
      return { mode: res.mode, removedIds: Array.isArray(res.removedIds) ? res.removedIds : [] };
    });
  }

  /** Deletes a task (and, server-side, its subtasks and links to it) */
  async function deleteTask(taskId) {
    if (!isConnected || !currentProject) return false;
    const projectId = currentProject;
    return enqueueWrite(async () => {
      try {
        await request('DELETE', `/api/tasks/${encodeURIComponent(taskId)}`, { project: projectId });
        taskCount = Math.max(0, taskCount - 1);
        notifyChange();
        return true;
      } catch (err) {
        console.warn(`[MongoSync] Could not delete task ${taskId}:`, err);
        return false;
      }
    });
  }

  /* -------------------------------------------------------------
   * ATTACHMENTS (GridFS on the server)
   * ------------------------------------------------------------- */

  function filePath(fileId, filename) {
    return fileId
      ? `/api/files/${encodeURIComponent(fileId)}`
      : `/api/files?filename=${encodeURIComponent(filename || '')}`;
  }

  /** Uploads an attachment; resolves to { fileId, filename, contentType, length } or null */
  async function uploadAttachment(taskId, filename, fileOrBlob) {
    if (!isConnected || !currentProject) return null;
    const projectId = currentProject;
    return enqueueWrite(async () => {
      try {
        const formData = new FormData();
        const fileToUpload = (typeof File !== 'undefined' && fileOrBlob instanceof File)
          ? fileOrBlob
          : new File([fileOrBlob], filename, { type: (fileOrBlob && fileOrBlob.type) || 'application/octet-stream' });
        formData.append('file', fileToUpload, filename);
        return await request('POST', '/api/files', { project: projectId, body: formData });
      } catch (err) {
        console.warn(`[MongoSync] Could not upload attachment "${filename}" for task ${taskId}:`, err);
        return null;
      }
    });
  }

  async function downloadAttachment(fileId, filename) {
    if (!isConnected) {
      throw new Error('The server is not connected to MongoDB.');
    }
    if (!fileId && !filename) {
      throw new Error('File ID not found');
    }
    const res = await request('GET', filePath(fileId, filename), { raw: true });
    return await res.blob();
  }

  async function deleteAttachment(taskId, filename, fileId) {
    if (!isConnected) return false;
    return enqueueWrite(async () => {
      try {
        await request('DELETE', filePath(fileId, filename));
        return true;
      } catch (err) {
        // Already gone counts as deleted
        if (err.status === 404) return true;
        console.warn(`[MongoSync] Could not delete attachment "${filename}":`, err);
        return false;
      }
    });
  }

  /* -------------------------------------------------------------
   * PROJECTS, TASK TYPES & TAGS
   * ------------------------------------------------------------- */

  function normalizeProject(p) {
    const id = p.id || p._id;
    const format = p['task-id-format'] || p.taskIdFormat || (id === DEFAULT_PROJECT_ID ? 'lud-' : `${id}-`);
    return {
      id,
      name: p.name || id,
      description: p.description || '',
      'task-id-format': format,
      taskIdFormat: format,
      createdAt: p.createdAt || null
    };
  }

  /**
   * Projects visible to the user. The server already limits the list to the
   * user's projects; `projectIds` narrows it further ('*' or omitted = all).
   */
  async function fetchProjects(projectIds) {
    if (!isConnected) return [];
    if (Array.isArray(projectIds) && projectIds.length === 0) return [];
    try {
      const res = await request('GET', '/api/projects');
      const list = (Array.isArray(res.projects) ? res.projects : []).map(normalizeProject);
      const isAll = !projectIds || projectIds.includes('*');
      return isAll ? list : list.filter(p => projectIds.includes(p.id));
    } catch (err) {
      console.warn('[MongoSync] Error fetching projects:', err.message);
      return [];
    }
  }

  async function createProject({ id, name, description }) {
    if (!isConnected) throw new Error('Not connected to MongoDB');
    const res = await request('POST', '/api/admin/projects', { body: { id, name, description } });
    return res.project;
  }

  function defaultTaskTypeList() {
    return DEFAULT_TASK_TYPES.map(t => ({ id: t.id, label: t.name, icon: t.icon, color: t.color }));
  }

  async function fetchProjectTaskTypes(projectId = currentProject) {
    if (!isConnected) return [];
    try {
      const pid = requireProject(projectId);
      const res = await request('GET', '/api/task-types', { project: pid });
      const docs = Array.isArray(res.taskTypes) ? res.taskTypes : [];
      if (docs.length === 0) return defaultTaskTypeList();
      return docs.map(t => ({
        id: t.id,
        label: t.name || t.label || t.id,
        icon: t.icon || 'check square outline',
        color: t.color || 'blue'
      }));
    } catch (err) {
      console.warn('[MongoSync] Error fetching task types:', err.message);
      return defaultTaskTypeList();
    }
  }

  /** Creates a task type, or updates it when the id already exists */
  async function saveProjectTaskType(projectId = currentProject, { id, name, icon, color }) {
    if (!isConnected) throw new Error('Not connected');
    const pid = requireProject(projectId);
    const cleanId = (id || name || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    const cleanName = (name || cleanId).trim();
    if (!cleanId || !cleanName) throw new Error('Task type ID and name are required.');
    const doc = {
      id: cleanId,
      name: cleanName,
      icon: (icon || 'check square outline').trim(),
      color: (color || 'blue').trim()
    };
    const base = `/api/projects/${encodeURIComponent(pid)}/task-types`;
    try {
      await request('POST', base, { body: doc });
    } catch (err) {
      if (err.status !== 409) throw err;
      await request('PUT', `${base}/${encodeURIComponent(cleanId)}`, { body: doc });
    }
    return { ...doc, label: doc.name, project: pid };
  }

  async function deleteProjectTaskType(projectId = currentProject, typeId) {
    if (!isConnected) throw new Error('Not connected');
    const pid = requireProject(projectId);
    if (typeId === 'task') throw new Error('The default "task" type cannot be deleted.');
    await request('DELETE', `/api/projects/${encodeURIComponent(pid)}/task-types/${encodeURIComponent(typeId)}`);
    return true;
  }

  async function fetchProjectTags(projectId = currentProject) {
    if (!isConnected) return [];
    try {
      const pid = requireProject(projectId);
      const res = await request('GET', `/api/projects/${encodeURIComponent(pid)}/tags`);
      return Array.isArray(res.tags) ? res.tags : [];
    } catch (err) {
      console.warn('[MongoSync] Error fetching project tags:', err.message);
      return [];
    }
  }

  async function addProjectTag(projectId = currentProject, name, color = 'blue') {
    if (!isConnected) throw new Error('Not connected');
    const pid = requireProject(projectId);
    const tagName = (name || '').trim();
    if (!tagName) throw new Error('Tag name is required.');
    const res = await request('POST', `/api/projects/${encodeURIComponent(pid)}/tags`, { body: { name: tagName, color } });
    return res.tag || { name: tagName, color };
  }

  async function updateProjectTag(projectId = currentProject, oldName, newName, color) {
    if (!isConnected) throw new Error('Not connected');
    const pid = requireProject(projectId);
    const cleanOld = (oldName || '').trim();
    const cleanNew = (newName || '').trim();
    if (!cleanOld || !cleanNew) throw new Error('Old and new tag names are required.');
    await request('PUT', `/api/projects/${encodeURIComponent(pid)}/tags/${encodeURIComponent(cleanOld)}`, {
      body: { newName: cleanNew, ...(color ? { color } : {}) }
    });
    return true;
  }

  async function deleteProjectTag(projectId = currentProject, tagName) {
    if (!isConnected) throw new Error('Not connected');
    const pid = requireProject(projectId);
    const cleanName = (tagName || '').trim();
    if (!cleanName) throw new Error('Tag name is required.');
    await request('DELETE', `/api/projects/${encodeURIComponent(pid)}/tags/${encodeURIComponent(cleanName)}`);
    return true;
  }

  /* -------------------------------------------------------------
   * NOTIFICATIONS
   * ------------------------------------------------------------- */

  async function fetchNotifications(limit = 50) {
    const res = await request('GET', `/api/notifications?limit=${encodeURIComponent(limit)}`);
    return {
      notifications: Array.isArray(res.notifications) ? res.notifications : [],
      unreadCount: Number.isFinite(res.unreadCount) ? res.unreadCount : 0
    };
  }

  async function sendNotifications(docs) {
    if (!Array.isArray(docs) || docs.length === 0) return;
    await request('POST', '/api/notifications', { body: { notifications: docs } });
  }

  async function markNotificationRead(id) {
    await request('POST', `/api/notifications/${encodeURIComponent(id)}/read`);
  }

  async function markAllNotificationsRead() {
    await request('POST', '/api/notifications/read-all');
  }

  window.VG.MongoSync = {
    DEFAULT_DB,
    DEFAULT_PROJECT_ID,
    request,
    getToken,
    setToken,
    onUnauthorized,
    isConnected: () => isConnected,
    getCurrentDb: () => currentDb,
    getCurrentProject: () => currentProject,
    setCurrentProject,
    getTaskCount: () => taskCount,
    checkStatus,
    connect,
    bootstrapStatus,
    login,
    bootstrap,
    logout,
    fetchUsers,
    adminCreateUser,
    adminUpdateUser,
    adminDeleteUser,
    loadTasks,
    saveTasks,
    deleteTask,
    stripServerComments,
    fetchComments,
    addComment,
    editComment,
    deleteComment,
    uploadAttachment,
    downloadAttachment,
    deleteAttachment,
    fetchProjects,
    createProject,
    fetchProjectTaskTypes,
    saveProjectTaskType,
    deleteProjectTaskType,
    fetchProjectTags,
    addProjectTag,
    updateProjectTag,
    deleteProjectTag,
    fetchNotifications,
    sendNotifications,
    markNotificationRead,
    markAllNotificationsRead,
    onConnectionChange
  };
})();
