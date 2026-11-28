/**
 * bitacore: Authentication & User Management Client
 * Handles login, logout, session persistence and user management through the
 * bitacore server. Passwords are verified and hashed server-side; the browser
 * only keeps the JWT session token (see MongoSync).
 */
(function() {
  window.VG = window.VG || {};

  const STORAGE_KEY_USER = 'vg_current_user';
  let currentUser = null;
  let cachedUsers = [];
  const authListeners = [];

  // Restore stored user if available; a user without a session token must log in again
  try {
    const stored = localStorage.getItem(STORAGE_KEY_USER);
    if (stored && window.VG.MongoSync && window.VG.MongoSync.getToken()) {
      currentUser = JSON.parse(stored);
    } else if (stored) {
      localStorage.removeItem(STORAGE_KEY_USER);
    }
  } catch (e) {
    currentUser = null;
  }

  function api() {
    return window.VG.MongoSync;
  }

  function normalizeUser(u) {
    return {
      username: u.username,
      projects: Array.isArray(u.projects) && u.projects.length > 0 ? u.projects : ['project-ludum'],
      isAdmin: Boolean(u.isAdmin),
      createdAt: (u.createdAt && u.createdAt.$date) ? u.createdAt.$date : (u.createdAt || null)
    };
  }

  function validateCredentials(cleanUser, password) {
    if (!cleanUser || cleanUser.length < 2 || cleanUser.length > 40) {
      throw new Error('Username must be between 2 and 40 characters.');
    }
    if (!/^[\w.-]+$/.test(cleanUser)) {
      throw new Error('Username can only contain letters, numbers, underscores, dots, and hyphens.');
    }
    if (!password || password.length < 3) {
      throw new Error('Password must be at least 3 characters long.');
    }
  }

  function onAuthChange(fn) {
    if (typeof fn === 'function') {
      authListeners.push(fn);
    }
  }

  function notifyAuthChange() {
    authListeners.forEach(fn => {
      try { fn(currentUser); } catch (e) { console.error(e); }
    });
  }

  function getCurrentUser() {
    return currentUser;
  }

  function isAdmin() {
    return Boolean(currentUser && currentUser.isAdmin);
  }

  function setCurrentUser(user) {
    currentUser = user || null;
    try {
      if (user) {
        localStorage.setItem(STORAGE_KEY_USER, JSON.stringify(user));
      } else {
        localStorage.removeItem(STORAGE_KEY_USER);
      }
    } catch (e) {}
    notifyAuthChange();
  }

  /**
   * Check if bootstrap setup is needed (zero users in database)
   */
  async function checkBootstrapNeeded() {
    if (!api() || !api().isConnected()) return false;
    try {
      return await api().bootstrapStatus();
    } catch (err) {
      return false;
    }
  }

  /**
   * Bootstrap initial administrator when no users exist
   */
  async function bootstrapAdmin(username, password) {
    const cleanUser = (username || '').trim();
    validateCredentials(cleanUser, password);
    if (!api() || !api().isConnected()) {
      throw new Error('The server is not connected to MongoDB.');
    }
    const user = normalizeUser(await api().bootstrap(cleanUser, password));
    setCurrentUser(user);
    await fetchUsers().catch(() => {});
    return user;
  }

  /**
   * Log in user; the server verifies the password and returns a session token
   */
  async function login(username, password) {
    const cleanUser = (username || '').trim();
    if (!cleanUser) throw new Error('Username is required.');
    if (!password) throw new Error('Password is required.');
    if (!api() || !api().isConnected()) {
      throw new Error('The server is not connected to MongoDB.');
    }
    const user = normalizeUser(await api().login(cleanUser, password));
    setCurrentUser(user);
    await fetchUsers().catch(() => {});
    return user;
  }

  function logout() {
    if (api()) api().logout();
    cachedUsers = [];
    setCurrentUser(null);
  }

  function getUserProjects() {
    if (!currentUser) return [];
    if (currentUser.isAdmin) {
      return ['*'];
    }
    return Array.isArray(currentUser.projects) && currentUser.projects.length > 0
      ? currentUser.projects
      : ['project-ludum'];
  }

  /**
   * Admin: Create a new user with assigned projects
   */
  async function adminCreateUser(username, password, projects = ['project-ludum'], makeAdmin = false) {
    if (!isAdmin()) {
      throw new Error('Access denied. Administrator privileges required.');
    }
    const cleanUser = (username || '').trim();
    validateCredentials(cleanUser, password);
    const assignedProjects = Array.isArray(projects) && projects.length > 0 ? projects : ['project-ludum'];
    const created = await api().adminCreateUser({
      username: cleanUser,
      password,
      projects: assignedProjects,
      isAdmin: Boolean(makeAdmin)
    });
    await fetchUsers().catch(() => {});
    return normalizeUser(created || { username: cleanUser, projects: assignedProjects, isAdmin: makeAdmin });
  }

  /**
   * Admin: Update user projects, admin status, or password
   */
  async function adminUpdateUser(username, updateData = {}) {
    if (!isAdmin()) {
      throw new Error('Access denied. Administrator privileges required.');
    }
    const cleanUser = (username || '').trim();
    const lower = cleanUser.toLowerCase();

    const update = {};
    if (Array.isArray(updateData.projects)) update.projects = updateData.projects;
    if (typeof updateData.isAdmin === 'boolean') update.isAdmin = updateData.isAdmin;
    if (updateData.password && updateData.password.length >= 3) update.password = updateData.password;

    await api().adminUpdateUser(cleanUser, update);

    // If updating current user's profile, update session
    if (currentUser && currentUser.username.toLowerCase() === lower) {
      if (update.projects) currentUser.projects = update.projects;
      if (typeof update.isAdmin === 'boolean') currentUser.isAdmin = update.isAdmin;
      setCurrentUser(currentUser);
    }

    await fetchUsers().catch(() => {});
    return true;
  }

  /**
   * Admin: Delete user account
   */
  async function adminDeleteUser(username) {
    if (!isAdmin()) {
      throw new Error('Access denied. Administrator privileges required.');
    }
    const cleanUser = (username || '').trim();
    if (currentUser && currentUser.username.toLowerCase() === cleanUser.toLowerCase()) {
      throw new Error('You cannot delete your own administrator account.');
    }
    await api().adminDeleteUser(cleanUser);
    await fetchUsers().catch(() => {});
    return true;
  }

  /**
   * Fetch all registered users for task assignment dropdowns and admin panel.
   * Needs a session: without one the cached (empty) list is returned.
   */
  async function fetchUsers() {
    if (!api() || !api().isConnected() || !api().getToken()) {
      return cachedUsers;
    }

    try {
      const list = await api().fetchUsers();
      cachedUsers = list.map(normalizeUser);

      if (currentUser) {
        const fresh = cachedUsers.find(u => u.username.toLowerCase() === currentUser.username.toLowerCase());
        if (fresh && (Boolean(fresh.isAdmin) !== Boolean(currentUser.isAdmin) || JSON.stringify(fresh.projects) !== JSON.stringify(currentUser.projects))) {
          currentUser.isAdmin = fresh.isAdmin;
          currentUser.projects = fresh.projects;
          setCurrentUser(currentUser);
        }
      }
      return cachedUsers;
    } catch (err) {
      console.warn('[Auth] Could not fetch users list:', err.message);
      return cachedUsers;
    }
  }

  function getCachedUsers() {
    return cachedUsers;
  }

  // An expired or rejected token ends the session
  if (window.VG.MongoSync && window.VG.MongoSync.onUnauthorized) {
    window.VG.MongoSync.onUnauthorized(() => {
      if (currentUser) setCurrentUser(null);
    });
  }

  window.VG.Auth = {
    getCurrentUser,
    setCurrentUser,
    isAdmin,
    checkBootstrapNeeded,
    bootstrapAdmin,
    login,
    logout,
    getUserProjects,
    adminCreateUser,
    adminUpdateUser,
    adminDeleteUser,
    fetchUsers,
    getCachedUsers,
    onAuthChange
  };
})();
