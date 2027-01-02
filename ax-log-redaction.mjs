/**
 * Bounded redaction for untrusted provider text before it is stored or logged.
 *
 * Provider output is data, not a trust boundary. A provider can echo a credential into a summary or
 * artifact name. This helper removes common secret shapes and key/value assignments so the durable
 * artifact record and worker evidence do not become a secret leak. It is intentionally conservative
 * and never returns more than the caller's length ceiling.
 */
const MAX_DEFAULT = 2000;

const SECRET_PATTERNS = Object.freeze([
  [/\b(authorization\s*[:=]\s*)(?:basic|digest|bearer|token)\s+[^\r\n"']+/gi, "Authorization: [REDACTED]"],
  [/\b(?:basic|digest)\s+[A-Za-z0-9+/=._~-]{6,}(?:[,\s]+[a-z0-9_-]+=(?:"[^"]*"|[^\s,;]+))*/gi, "[REDACTED]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]"],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}/g, "[REDACTED]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]"],
  [/\baxg_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]"],
  [/((?:token|secret|password|passwd|authorization|api[_-]?key|access[_-]?key|client[_-]?secret)\s*["']?\s*[:=]\s*["']?)([^\s"',;]{4,})/gi, "$1[REDACTED]"]
]);

export function redactSensitiveText(value, { max = MAX_DEFAULT } = {}) {
  if (value === null || value === undefined) return "";
  let text = String(value);
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  const ceiling = Math.max(1, Math.min(20_000, Number(max) || MAX_DEFAULT));
  return text.replace(/\s+/g, " ").trim().slice(0, ceiling);
}
