/**
 * bitacore: Comment threads
 * Renders a task's comments as nested threads (a reply carries the `parentId`
 * of the comment it answers) with Reply / Edit / Delete actions, and talks to
 * the comments endpoints through VG.MongoSync. The server sets the author,
 * timestamps and mentions, so the stored comments always come from its answers.
 */
(function() {
  window.VG = window.VG || {};

  const escapeHtml = (s) => window.VG.Constants.escapeHtml(s);

  /* -------------------------------------------------------------
   * PURE HELPERS
   * ------------------------------------------------------------- */

  /** Nests a flat list into threads (`replies`), oldest first; orphans stay at the top level */
  function buildTree(comments) {
    const list = Array.isArray(comments) ? comments.filter(c => c && c.id) : [];
    const nodes = new Map(list.map(c => [c.id, { ...c, replies: [] }]));
    const roots = [];
    nodes.forEach(node => {
      const parent = node.parentId && node.parentId !== node.id ? nodes.get(node.parentId) : null;
      (parent ? parent.replies : roots).push(node);
    });
    const byTime = (a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || ''));
    const sortDeep = (nodesList) => { nodesList.sort(byTime); nodesList.forEach(n => sortDeep(n.replies)); return nodesList; };
    return sortDeep(roots);
  }

  /** Comments that still have content (deleted placeholders are not counted) */
  function visibleCount(comments) {
    return (Array.isArray(comments) ? comments : []).filter(c => c && !c.deleted).length;
  }

  function canModify(comment, user) {
    if (!user || comment.deleted) return false;
    if (user.isAdmin) return true;
    return Boolean(user.username && comment.author &&
      comment.author.toLowerCase() === String(user.username).toLowerCase());
  }

  /* -------------------------------------------------------------
   * RENDERING
   * ------------------------------------------------------------- */

  /** Comment markdown as sanitized HTML with its @mentions highlighted */
  function renderText(c) {
    if (c.deleted) return '<em class="comment-deleted-text">This comment was deleted.</em>';
    const html = window.VG.Markdown ? window.VG.Markdown.render(c.text) : escapeHtml(c.text);
    return window.VG.Mentions ? window.VG.Mentions.highlight(html, c.mentions) : html;
  }

  function inlineForm(kind, commentId, value, placeholder, submitLabel) {
    return `
      <form class="ui inverted reply form comment-inline-form" data-form="${kind}" data-comment-id="${escapeHtml(commentId)}">
        <div class="field">
          <textarea name="text" rows="2" placeholder="${escapeHtml(placeholder)}">${escapeHtml(value || '')}</textarea>
        </div>
        <button type="submit" class="ui mini primary button">${submitLabel}</button>
        <button type="button" class="ui mini basic inverted button" data-action="cancel">Cancel</button>
      </form>`;
  }

  function renderNode(node, ctx) {
    const formatTime = window.VG.Constants.formatRelativeTime;
    const editing = ctx.editingId === node.id;
    const actions = [];
    if (!node.deleted && ctx.canWrite) actions.push(`<a class="reply" data-action="reply">Reply</a>`);
    if (canModify(node, ctx.user)) {
      actions.push(`<a data-action="edit">Edit</a>`);
      actions.push(`<a data-action="delete">Delete</a>`);
    }
    const stamp = node.timestamp ? escapeHtml(new Date(node.timestamp).toLocaleString()) : '';
    return `
      <div class="comment${node.parentId ? ' comment-reply' : ''}${node.deleted ? ' comment-deleted' : ''}" data-comment-id="${escapeHtml(node.id)}">
        <div class="avatar comment-avatar"><i class="big grey user circle icon"></i></div>
        <div class="content">
          <span class="author">${node.deleted ? '' : escapeHtml(node.author || 'User')}</span>
          <div class="metadata">
            <span class="date" title="${stamp}">${node.timestamp ? formatTime(node.timestamp) : ''}</span>
            ${node.editedAt && !node.deleted ? `<span class="comment-edited" title="${escapeHtml(new Date(node.editedAt).toLocaleString())}">(edited)</span>` : ''}
          </div>
          ${editing
            ? inlineForm('edit', node.id, node.text, 'Edit your comment...', 'Save')
            : `<div class="text comment-text">${renderText(node)}</div>`}
          ${actions.length && !editing ? `<div class="actions">${actions.join('')}</div>` : ''}
          ${ctx.replyingTo === node.id ? inlineForm('reply', node.id, '', `Reply to ${node.author || 'comment'}... (Ctrl/Cmd+Enter to send)`, 'Reply') : ''}
        </div>
        ${node.replies.length ? `<div class="comments">${node.replies.map(r => renderNode(r, ctx)).join('')}</div>` : ''}
      </div>`;
  }

  /**
   * HTML of a task's threads.
   * @param {{ comments?: any[] }} task
   * @param {{ user?: any, canWrite?: boolean, replyingTo?: string|null, editingId?: string|null }} [ctx]
   */
  function renderHtml(task, ctx = {}) {
    const tree = buildTree(task && task.comments);
    if (!tree.length) {
      return `<div class="ui message empty-message">No comments yet. Add one below.</div>`;
    }
    return tree.map(n => renderNode(n, ctx)).join('');
  }

  /* -------------------------------------------------------------
   * MOUNTED LISTS & ACTIONS
   * ------------------------------------------------------------- */

  // listEl -> { taskId, replyingTo, editingId }
  const mounted = new Map();
  const changeListeners = [];

  function currentUser() {
    return window.VG.Auth && window.VG.Auth.getCurrentUser ? window.VG.Auth.getCurrentUser() : null;
  }

  function api() {
    return window.VG.MongoSync;
  }

  function canWrite() {
    return Boolean(api() && api().isConnected && api().isConnected() && currentUser());
  }

  function findTask(taskId) {
    const tasks = window.VG.App && window.VG.App.getTasks ? window.VG.App.getTasks() : [];
    return tasks.find(t => t.id === taskId) || null;
  }

  function toast(message, type = 'info') {
    if (window.VG.UI && window.VG.UI.toast) window.VG.UI.toast(message, type, type === 'error' ? 7000 : 3500);
  }

  /** Renders `task`'s threads into `listEl` and keeps it updated after comment actions */
  function render(listEl, task) {
    if (!listEl || !task) return;
    let state = mounted.get(listEl);
    if (!state || state.taskId !== task.id) {
      state = { taskId: task.id, replyingTo: null, editingId: null };
      mounted.set(listEl, state);
    }
    bind(listEl);
    listEl.innerHTML = renderHtml(task, {
      user: currentUser(),
      canWrite: canWrite(),
      replyingTo: state.replyingTo,
      editingId: state.editingId
    });
    const textarea = (state.replyingTo || state.editingId) && listEl.querySelector
      ? listEl.querySelector('.comment-inline-form textarea')
      : null;
    if (textarea && textarea.focus) textarea.focus();
  }

  /** Re-renders every list showing `taskId` and tells listeners (counters, board) */
  function rerender(taskId) {
    const task = findTask(taskId);
    if (!task) return;
    mounted.forEach((state, listEl) => {
      if (state.taskId === taskId) {
        if (listEl.isConnected === false) mounted.delete(listEl);
        else render(listEl, task);
      }
    });
    changeListeners.forEach(fn => {
      try { fn(task); } catch (err) { console.error(err); }
    });
  }

  /** Calls `fn(task)` whenever a task's comments change */
  function onChange(fn) {
    if (typeof fn === 'function') changeListeners.push(fn);
  }

  /** Replaces the local copy of a task's comments with the server's */
  async function refresh(taskOrId) {
    const taskId = typeof taskOrId === 'string' ? taskOrId : taskOrId && taskOrId.id;
    if (!taskId || !canWrite()) return false;
    try {
      const comments = await api().fetchComments(taskId);
      const task = findTask(taskId);
      if (!task) return false;
      const changed = JSON.stringify(task.comments || []) !== JSON.stringify(comments);
      task.comments = comments;
      if (changed) rerender(taskId);
      return true;
    } catch (err) {
      // 404: the task has not been saved to the server yet
      if (err.status !== 404) console.warn('[Comments] Could not load comments:', err);
      return false;
    }
  }

  async function runAction(taskId, work, failMessage) {
    if (!canWrite()) {
      toast('Comments need a connection to the server.', 'error');
      return false;
    }
    try {
      await work();
      await refresh(taskId);
      return true;
    } catch (err) {
      if (err.status === 404 || err.status === 409) await refresh(taskId);
      toast(`${failMessage}: ${err.message}`, 'error');
      return false;
    }
  }

  /** Posts a comment (or a reply when `parentId` is given) */
  async function post(task, text, parentId = null) {
    const clean = String(text || '').trim();
    if (!task || !clean) return false;
    return runAction(task.id, async () => {
      const saved = await api().addComment(task.id, clean, parentId);
      // Show it at once even if the refresh that follows fails
      if (saved) {
        task.comments = (task.comments || []).filter(c => c.id !== saved.id).concat(saved);
        rerender(task.id);
      }
    }, parentId ? 'Could not post reply' : 'Could not post comment');
  }

  async function edit(task, commentId, text) {
    const clean = String(text || '').trim();
    if (!clean) return false;
    return runAction(task.id, () => api().editComment(task.id, commentId, clean), 'Could not edit comment');
  }

  async function remove(task, commentId) {
    const ok = window.VG.UI && window.VG.UI.confirm
      ? await window.VG.UI.confirm('Delete this comment? Replies to it are kept.', { title: 'Delete comment', okText: 'Delete', danger: true })
      : true;
    if (!ok) return false;
    return runAction(task.id, () => api().deleteComment(task.id, commentId), 'Could not delete comment');
  }

  /* -------------------------------------------------------------
   * EVENTS (delegated once per list element)
   * ------------------------------------------------------------- */

  function closest(target, selector) {
    return target && target.closest ? target.closest(selector) : null;
  }

  function bind(listEl) {
    if (listEl.__vgCommentsBound || !listEl.addEventListener) return;
    listEl.__vgCommentsBound = true;

    listEl.addEventListener('click', (e) => {
      const actionEl = closest(e.target, '[data-action]');
      if (!actionEl) return;
      const state = mounted.get(listEl);
      const task = state && findTask(state.taskId);
      if (!task) return;
      const commentEl = closest(actionEl, '[data-comment-id]');
      const commentId = commentEl ? commentEl.getAttribute('data-comment-id') : null;
      e.preventDefault();

      switch (actionEl.getAttribute('data-action')) {
        case 'reply':
          state.replyingTo = commentId;
          state.editingId = null;
          render(listEl, task);
          break;
        case 'edit':
          state.editingId = commentId;
          state.replyingTo = null;
          render(listEl, task);
          break;
        case 'cancel':
          state.replyingTo = null;
          state.editingId = null;
          render(listEl, task);
          break;
        case 'delete':
          remove(task, commentId);
          break;
        default:
          break;
      }
    });

    listEl.addEventListener('submit', async (e) => {
      const form = closest(e.target, 'form[data-form]');
      if (!form) return;
      e.preventDefault();
      const state = mounted.get(listEl);
      const task = state && findTask(state.taskId);
      if (!task) return;
      const textarea = form.querySelector('textarea');
      const text = textarea ? textarea.value : '';
      if (!String(text).trim()) return;
      const commentId = form.getAttribute('data-comment-id');
      const done = form.getAttribute('data-form') === 'edit'
        ? await edit(task, commentId, text)
        : await post(task, text, commentId);
      if (done) {
        state.replyingTo = null;
        state.editingId = null;
        render(listEl, findTask(state.taskId) || task);
      }
    });

    // Ctrl/Cmd+Enter sends an inline form; Escape closes it. Keys stay out of
    // the surrounding modal's shortcuts (which would save and close it)
    listEl.addEventListener('keydown', (e) => {
      const form = closest(e.target, 'form[data-form]');
      if (!form) return;
      e.stopPropagation();
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        if (form.requestSubmit) form.requestSubmit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        const state = mounted.get(listEl);
        if (state) {
          state.replyingTo = null;
          state.editingId = null;
          const task = findTask(state.taskId);
          if (task) render(listEl, task);
        }
      }
    });
  }

  window.VG.Comments = {
    buildTree,
    visibleCount,
    canModify,
    renderHtml,
    render,
    refresh,
    post,
    edit,
    remove,
    onChange
  };
})();
