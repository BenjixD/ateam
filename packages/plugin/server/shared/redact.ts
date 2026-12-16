// Errors from Paseo, opencode and the network end up in CLI output the model and the user read, so a secret in one (a bridge token,
// the daemon password, an auth header, credentials in a URL) must not. Redaction is by shape: it is a net, not a guarantee, so
// callers still never put a secret into a message on purpose.

const MASK = '[redacted]';
const WORD = '(?:token|password|passwd|pwd|secret|api[_-]?key|access[_-]?key|authorization|auth|credentials?|bearer|cookie)';

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `text` with secrets masked: credentials in URLs, `Authorization`/`Bearer` values, `key=value` and `key: value` secrets, token-shaped words, and the daemon password itself. */
export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  const known = env.PASEO_PASSWORD;
  // Any configured password, however short, but only as a whole value: a short one ("1") would otherwise be cut out of every word
  // and address. After `password=`, in URLs and in headers the shape rules below mask it; this catches it standing alone.
  if (known) out = out.replace(new RegExp(`(^|[\\s"'\`()<>\\[\\]{},;])${escapeRegExp(known)}(?=$|[\\s"'\`()<>\\[\\]{},;.!?])`, 'g'), `$1${MASK}`);
  out = out
    // scheme://user:password@host
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]*@/gi, `$1${MASK}@`)
    // Authorization: Basic xxx / Bearer xxx
    .replace(/\b(authorization\s*[:=]\s*)(?:(?:basic|bearer|token)\s+)?[^\s,;'")]+/gi, `$1${MASK}`)
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${MASK}`)
    // key=value, key: value, "key":"value"
    .replace(new RegExp(`(\\b[\\w.-]*${WORD}[\\w.-]*["']?\\s*[:=]\\s*["']?)[^\\s,;'")&]+`, 'gi'), `$1${MASK}`)
    // key value, when the value looks like a token (not a plain word: "the token expired" stays readable)
    .replace(new RegExp(`(\\b${WORD}\\s+)(?=[A-Za-z0-9._~+/=-]*[\\d_])[A-Za-z0-9._~+/=-]{6,}`, 'gi'), `$1${MASK}`)
    // well-known token shapes
    .replace(/\b(?:tok|sk|pk|ghp|gho|ghs|github_pat|xox[abprs]|glpat|AKIA)[_-][A-Za-z0-9_-]{6,}/g, MASK)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, MASK);
  return out;
}

/** An error's message, redacted. */
export const safeMessage = (error: unknown): string => redactSecrets(error instanceof Error ? error.message : String(error));
