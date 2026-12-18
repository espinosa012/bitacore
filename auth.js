/**
 * bitacore: JWT Authentication Helpers
 *
 * Provides token creation, verification, and middleware
 * to protect API routes with a signed JWT.
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

/**
 * Secret used for signing tokens. Set API_JWT_SECRET in production: without it
 * a random secret is generated per process, so tokens stop working on restart.
 * A built-in fallback would let anyone who reads the source forge admin tokens.
 */
const JWT_SECRET = resolveJwtSecret(process.env.API_JWT_SECRET);
const JWT_EXPIRES_IN = '24h';
const JWT_ALGORITHM = 'HS256';

function resolveJwtSecret(configured, warn = (msg) => console.warn(msg)) {
  const value = typeof configured === 'string' ? configured.trim() : '';
  if (value) return value;
  warn('[auth] API_JWT_SECRET is not set: using a random secret. Sessions will not survive a restart.');
  return crypto.randomBytes(48).toString('hex');
}
/**
 * Create a signed JWT for a user.
 * @param {string} username - The authenticated user's username.
 * @param {string[]} [projects] - Array of authorized project IDs.
 * @param {boolean} [isAdmin=false] - Whether the user is a global administrator.
 * @returns {string} Signed JWT token string.
 */
function createToken(username, projects = ['project-ludum'], isAdmin = false) {
  const payload = {
    username,
    projects: Array.isArray(projects) ? projects : ['project-ludum'],
    isAdmin: Boolean(isAdmin)
  };
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN, algorithm: JWT_ALGORITHM });
}

/**
 * Verify a JWT token.
 * @param {string} token - The token string to verify.
 * @returns {{username: string, projects?: string[], isAdmin?: boolean}|null} Decoded payload if valid, null otherwise.
 */
function verifyToken(token) {
  if (!token) return null;
  try {
    return jwt.verify(token, JWT_SECRET, { algorithms: [JWT_ALGORITHM] });
  } catch (err) {
    return null;
  }
}

/**
 * Check whether a verified request belongs to an administrator.
 * @param {http.IncomingMessage} req
 * @returns {boolean} True if user is authenticated and has administrative role.
 */
function isAdminUser(req) {
  return !!(req && req.user && req.user.isAdmin);
}

/**
 * Middleware that validates JWT token from Authorization header.
 * Exempts auth bootstrap/login and status endpoints.
 * Sets req.user = { username, projects, isAdmin } on valid requests.
 *
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} pathname
 * @returns {object} { valid: boolean, user?: { username: string, projects: string[], isAdmin: boolean }, error?: { status: number, ok: boolean, error: string } }
 */
function verifyRequest(req, res, pathname) {
  // Public endpoints that don't require auth
  const publicPaths = [
    '/api/auth/login',
    '/api/auth/bootstrap',
    '/api/auth/bootstrap-status',
    '/api/status',
    '/api/mongo/status'
  ];
  const isPublic = publicPaths.includes(pathname);

  if (isPublic) {
    // Set empty user object for public endpoints
    req.user = {};
    return { valid: true, user: {} };
  }

  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { valid: false, error: { status: 401, ok: false, error: 'Authorization header missing or invalid' } };
  }

  const token = authHeader.slice(7); // Remove 'Bearer ' prefix
  const decoded = verifyToken(token);

  if (!decoded) {
    return { valid: false, error: { status: 401, ok: false, error: 'Invalid or expired token' } };
  }

  // Attach user info to request
  req.user = {
    username: decoded.username,
    projects: Array.isArray(decoded.projects) ? decoded.projects : ['project-ludum'],
    isAdmin: Boolean(decoded.isAdmin)
  };
  return { valid: true, user: req.user };
}

module.exports = {
  JWT_EXPIRES_IN,
  resolveJwtSecret,
  createToken,
  verifyToken,
  verifyRequest,
  isAdminUser
};
