# bitacore API

This project is a task manager web application that provides both a web UI and a REST API.

## Quick Start

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Start the server with your MongoDB connection string:**
   ```bash
   VG_MONGO_URI="mongodb://user:password@host:27017/vg-task-manager?authSource=vg-task-manager" node server.js
   ```
   or `node server.js mongodb://...`. The connection is configured on the server only:
   the web UI never asks for (or stores) MongoDB credentials, and there is no separate
   proxy service. If MongoDB is not reachable at startup the server keeps retrying.

## API Documentation

The REST API is available at `http://localhost:<port>/api/` (replace `<port>` with the port number shown in the console output).

All API endpoints except `/api/auth/login`, `/api/auth/bootstrap`, `/api/auth/bootstrap-status` and `/api/status` require a valid JWT token in the `Authorization: Bearer <token>` header. The web UI uses this same API.

You can obtain a token via:
- `POST /api/auth/bootstrap` - Create the first administrator (only while there are no users)
- `POST /api/auth/login` - Log in with username/password

Project-scoped endpoints (tasks, tags, task types, attachments) act on the project named in the `X-Project-Id` header (or `?projectId=`); without it, the user's first project is used.

Every JSON response carries `ok: true|false`; errors also carry an `error` message. Malformed JSON and invalid fields answer `400`.

## Key Features

### Authentication
- JWT tokens (HS256) with 24-hour expiration
- **Set `API_JWT_SECRET` in production.** Without it the server generates a random secret at startup, so every restart logs everyone out
- Each request re-reads the user: deleted accounts lose access at once, and role or project changes apply without waiting for the token to expire
- After 10 failed logins for a username, further attempts get `429` (with `Retry-After`) for 15 minutes
- Passwords for new accounts need at least 8 characters

### Task Management
- Create, read, update, delete tasks
- Server-side filtering: `search`, `status` (comma-separated list allowed), `priority`, `tag`, `assignee`, `type`, `parentId`, `favorite`
- Pagination with `limit` (max 5000) / `offset`; `pagination.total` counts every matching task
- Task history tracking
- The description can only be edited while the task is **Planned** (its saved status). A planned task may change its description and status in the same edit; after that the description is locked. `PUT /api/tasks/{id}` and `POST /api/tasks` answer `409` to a change of a locked description, and the board sync (`PUT /api/tasks`) keeps the stored one and lists those tasks in `descriptionLocked`

### Attachment Management
- Files are stored in MongoDB GridFS through `/api/files`
- Access is limited to members of the file's project (admins see everything)

### User & Tag Management
- Admins see every user; other users only see people who share a project with them
- List and create tags

### Status & Monitoring
- Check server status and MongoDB connection
- View database statistics

## API Endpoints

### Authentication
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/auth/register` | Create a user (admin only) |
| POST | `/api/auth/login` | Log in with username/password |
| POST | `/api/auth/logout` | Log out (client-side token invalidation) |

### Users
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/users` | List users (admins: everyone; others: members of their projects) |

### Tasks
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/tasks` | List all tasks (paginated) |
| POST | `/api/tasks` | Create a new task |
| GET | `/api/tasks/{id}` | Get task by ID |
| PUT | `/api/tasks` | Sync the whole project: `{ tasks, tags }` (tasks missing from the list are deleted) |
| PUT | `/api/tasks/{id}` | Update a task (creates it with `201` if missing) and return it |
| DELETE | `/api/tasks/{id}` | Delete task, its subtasks and attachments (`404` if missing) |

### Comments
Comments live in the task; a reply carries the `parentId` of the comment it answers, so threads nest to any depth. The author and timestamp always come from the token, and mentions (`@username` of project members) are extracted by the server.

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/tasks/{id}/comments` | List comments, flat (`?tree=true` nests replies under `replies`) |
| GET | `/api/tasks/{id}/comments/{commentId}` | One comment with its whole reply thread |
| POST | `/api/tasks/{id}/comments` | Add a comment: `{ "text": "...", "parentId": "<optional comment id>" }` |
| POST | `/api/tasks/{id}/comments/{commentId}` | Reply to `commentId`: `{ "text": "..." }` |
| PUT | `/api/tasks/{id}/comments/{commentId}` | Edit the text (author or admin); sets `editedAt` |
| DELETE | `/api/tasks/{id}/comments/{commentId}` | Delete (author or admin). A comment with replies is kept as a `deleted: true` placeholder so the thread survives; it disappears once its last reply is deleted |

New comments notify mentioned users (`mention`) and, for replies, the author of the parent comment (`comment_reply`). Replying to a missing or deleted comment answers `400`; a concurrent change to the same comment answers `409`.

### Attachments
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/tasks/{id}/attachments` | List attachments for a task |
| POST | `/api/tasks/{id}/attachments` | Upload attachment file |
| DELETE | `/api/tasks/{id}/attachments/{filename}` | Delete single attachment |
| DELETE | `/api/tasks/{id}/attachments` | Delete all attachments for a task |

### Files (GridFS)
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/files` | Upload one file (`multipart/form-data`, field `file`) to the project in `X-Project-Id` |
| GET | `/api/files/{fileId}` | Download a file (`?download=true` for `Content-Disposition: attachment`) |
| GET | `/api/files?filename=...` | Download a legacy file by name |
| DELETE | `/api/files/{fileId}` | Delete a file |

### Notifications
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/notifications?limit=50` | Current user's notifications and unread count |
| POST | `/api/notifications` | Send `{ notifications: [...] }` (the sender is always the authenticated user) |
| POST | `/api/notifications/{id}/read` | Mark one notification as read |
| POST | `/api/notifications/read-all` | Mark all as read |

### Tags
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/tags` | List all tags |
| POST | `/api/tags` | Add new tag |

### Status
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/status` | Server status and MongoDB connection info |

## Error Handling

All error responses follow the same pattern:
```json
{
  "ok": false,
  "error": "error message"
}
```

HTTP status codes:
- `200`: Success
- `201`: Created
- `400`: Bad request / validation error
- `401`: Unauthorized (missing or invalid token)
- `403`: Forbidden (insufficient permissions)
- `404`: Not found
- `409`: Conflict (e.g., duplicate username)
- `500`: Internal server error

## Database Schema

The application uses MongoDB with:

- **Database**: `vg-task-manager`
- **Collections**:
  - `tasks`: Main task data
  - `users`: User accounts (passwords are hashed)
  - `attachments`: Legacy attachment collection (still used for compatibility)

### Task Document Structure
```json
{
  "_id": "task-id",
  "id": "task-id",
  "name": "Task name",
  "description": "Task description",
  "status": "todo|in_progress|done",
  "priority": "low|medium|high",
  "assignee": "username-or-null",
  "tags": ["tag1", "tag2"],
  "attachments": [
    {
      "filename": "file.txt",
      "contentType": "text/plain",
      "size": 123,
      "uploadedAt": "2026-10-17T...",
      "userId": "username"
    }
  ],
  "history": [
    {
      "from_status": "todo",
      "to_status": "in_progress",
      "timestamp": "2026-10-17T...",
      "reason": "Status changed via API",
      "user": "username"
    }
  ],
  "created_at": "2026-10-17T...",
  "updated_at": "2026-10-17T..."
}
```

### User Document Structure
```json
{
  "username": "user123",
  "usernameLower": "user123",
  "password": "salt:hash",
  "createdAt": "2026-10-17T..."
}
```

## Security Considerations

- All API endpoints except `/api/auth/*` and `/api/status` require authentication
- Tokens expire after 24 hours
- Input validation is performed server-side
- Passwords are hashed server-side with scrypt; PBKDF2 hashes created by older versions of the web UI are still accepted at login
- CORS restrictions apply by default; configure `VG_ALLOWED_ORIGINS` environment variable to allow cross-origin requests

## Environment Variables

- `VG_PORT`: Port to run the server on (default: 8766)
- `VG_MONGO_URI`: MongoDB connection string (required unless passed as the first CLI argument)
- `VG_ALLOWED_ORIGINS`: Comma-separated list of allowed origins for CORS
- `VG_NO_OPEN`: Set to any value to disable automatic browser opening
- `API_JWT_SECRET`: Override the JWT signing secret (default: `vg-task-manager-secret-key-change-me-in-production`)

## Deployment

Every push to `main` runs the tests and, if they pass, the `deploy` job in
`.github/workflows/ci.yml` deploys that commit to the VPS:

1. The job connects over SSH as the `deploy` user, whose key in `authorized_keys` is
   restricted to one forced command: `sudo -n /usr/local/bin/bitacore-deploy <sha>`.
2. `bitacore-deploy` (source: `deploy/bitacore-deploy.sh`) checks that the commit is on
   `origin/main`, checks it out in `/opt/bitacore`, runs `npm ci` only if the lockfile
   changed, restarts `bitacore.service` and waits for `/api/status` to report
   `"connected":true`. If that fails it rolls back to the previous commit and the job fails.
3. The job then checks the public `/api/status`.

Deployments are serialized (`concurrency: deploy-production`) and recorded in the
repository's **production** environment.

GitHub configuration:

| Name | Kind | Value |
|---|---|---|
| `DEPLOY_HOST` | secret | VPS host name or IP |
| `DEPLOY_SSH_KEY` | secret | Private key of the `deploy` user (ed25519, used only for this) |
| `DEPLOY_KNOWN_HOSTS` | secret | Output of `ssh-keyscan -t ed25519 <host>` |
| `DEPLOY_URL` | variable | Public URL, e.g. `https://example.sslip.io` |

The script on the VPS is installed by hand and is not updated by the deploy job (the
checkout is writable by the app user, so it must not run anything from there as root).
After changing `deploy/bitacore-deploy.sh`, reinstall it:

```bash
sudo install -o root -g root -m 0755 /opt/bitacore/deploy/bitacore-deploy.sh /usr/local/bin/bitacore-deploy
```

## Development

- The API is designed to mirror the web UI's capabilities exactly
- No breaking changes to existing behavior
- JWT authentication is stateless (tokens are validated server-side)
- Attachments are stored in MongoDB GridFS

## Testing

The API supports server-side filtering:
- `?search=...`: Search in task names, descriptions, and attachment filenames
- `?status=...`: Filter by task status
- `?priority=...`: Filter by task priority
- `?tag=...`: Filter by tag
- `?assignee=...`: Filter by assignee
- `?limit=...`: Number of results to return
- `?offset=...`: Number of results to skip (for pagination)

## License

MIT License
