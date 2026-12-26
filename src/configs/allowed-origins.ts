/**
 * Parse `ALLOWED_ORIGINS` into a value suitable for both the Express CORS
 * middleware and the socket.io `cors.origin` option.
 *
 * This API is intentionally **public**: it is consumed from browsers by
 * third-party dashboards, explorers, and apps we do not know about in
 * advance. Cookie-authenticated viewer routes have a separate, narrower
 * allowlist that also respects any configured deployment restrictions.
 *
 * Behaviour:
 *  - unset / empty → `true` (allow every origin; the default)
 *  - `"*"`         → `true` (explicit wildcard)
 *  - comma list    → `string[]` (pin to an allowlist — useful for internal
 *                    deployments that *do* want strict browser origins)
 *
 * The return type (`string[] | boolean`) is the union accepted by both
 * Express CORS and socket.io.
 */
export function parseAllowedOrigins(): string[] | boolean {
  const raw = process.env.ALLOWED_ORIGINS?.trim();
  if (!raw || raw === '*') return true;
  return raw
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
}

/**
 * Whether the operator has pinned to an explicit origin allowlist.
 * Used to decide whether it is safe to enable `credentials: true` —
 * browsers reject `Access-Control-Allow-Credentials: true` when the
 * response origin is the wildcard `*`.
 */
export function hasExplicitAllowlist(): boolean {
  const raw = process.env.ALLOWED_ORIGINS?.trim();
  return !!raw && raw !== '*';
}
