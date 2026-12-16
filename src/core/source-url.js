// Validation of git URLs for skill sources. Sources are cloned unattended, so
// only plain transports are allowed: no `ext::`/`fd::` remote helpers, no
// option-looking values, no whitespace or control characters.

const ALLOWED_SCHEMES = new Set(['https:', 'http:', 'ssh:', 'git:', 'file:']);
// scp-like syntax: [user@]host:path (host must not start with '-').
const SCP_LIKE_RE = /^(?:[A-Za-z0-9._~-]+@)?[A-Za-z0-9][A-Za-z0-9.-]*:(?!\/\/)[^\s]+$/;

// Returns null when `url` is acceptable, otherwise a human-readable reason.
function validateSourceUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') return 'URL is required.';
  if (url !== url.trim()) return 'URL must not start or end with whitespace.';
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001F\u007F-\u009F]/.test(url)) return 'URL must not contain spaces or control characters.';
  if (url.startsWith('-')) return 'URL must not start with "-".';
  if (url.includes('::')) return 'Git remote-helper URLs (e.g. ext::, fd::) are not allowed.';

  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url);
  if (scheme) {
    const proto = `${scheme[1].toLowerCase()}:`;
    if (!ALLOWED_SCHEMES.has(proto)) {
      return `Unsupported URL scheme '${scheme[1]}://'. Use https://, ssh://, git://, file:// or git@host:owner/repo.git.`;
    }
    try {
      const parsed = new URL(url);
      if (proto !== 'file:' && !parsed.hostname) return 'URL has no host.';
      if (parsed.hostname.startsWith('-')) return 'URL host must not start with "-".';
    } catch (err) {
      return 'URL is not valid.';
    }
    return null;
  }
  if (SCP_LIKE_RE.test(url)) return null;
  return 'Must be an https://, ssh://, git://, file:// or git@host:owner/repo.git URL.';
}

module.exports = { validateSourceUrl };
