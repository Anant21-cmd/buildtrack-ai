/**
 * Centralized JWT secret resolver to ensure signing and verification always match
 * and production deployments fail fast if JWT_SECRET is unconfigured.
 */
function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  const insecureDefaults = new Set(['secret', 'fallback-secret-key-for-dev']);

  if (process.env.NODE_ENV === 'production') {
    if (!secret || insecureDefaults.has(secret) || secret.length < 16) {
      throw new Error('FATAL: A strong JWT_SECRET (16+ chars) must be set in production.');
    }
    return secret;
  }

  return secret || 'buildtrack_dev_jwt_secret_change_in_prod';
}

module.exports = { getJwtSecret };
