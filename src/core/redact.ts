/**
 * Best-effort secret redaction, applied before transcripts and prompt notes are
 * written to the data branch (and so pushed to the team's remote). This is a
 * pattern floor, not a guarantee: it catches recognizably shaped secrets and
 * misses novel or oddly formatted ones. Sensitive repos should set
 * `captureTranscripts: false`.
 */

/** Words that name a secret, optionally prefixed (CLIENT_SECRET, clientSecret, GITHUB_TOKEN). */
const LABEL = String.raw`[\w-]*(?:api[_-]?key|access[_-]?key|private[_-]?key|secret|token|password|passwd|pwd)`;
/** Separator between a label and its value, allowing for JSON-escaped and quoted keys. */
const SEP = String.raw`(\\?["']?\s*[:=]\s*)`;

const PATTERNS: { re: RegExp; replacement: string }[] = [
  // Token shapes, which are recognizable even without a label.
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED:aws_access_key]' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g, replacement: '[REDACTED:github_token]' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g, replacement: '[REDACTED:github_token]' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,72}\b/g, replacement: '[REDACTED:slack_token]' },
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/g, replacement: '[REDACTED:google_api_key]' },
  { re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g, replacement: '[REDACTED:api_key]' },
  { re: /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g, replacement: '[REDACTED:api_key]' },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: '[REDACTED:private_key_block]' },
  { re: /\bBearer\s+[A-Za-z0-9\-_.~+/]+=*/gi, replacement: 'Bearer [REDACTED:token]' },
  { re: /(Authorization:\s*)Basic\s+[A-Za-z0-9+/]{8,}=*/gi, replacement: '$1Basic [REDACTED:token]' },
  { re: /\bey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replacement: '[REDACTED:jwt]' },
  // Credentials in URLs: scheme://user:password@host
  { re: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+):[^\s@/"']+@/gi, replacement: '$1:[REDACTED]@' },
  // Labeled values. Quoted values may contain spaces; the quotes are kept so the text stays valid JSON.
  { re: new RegExp(`(${LABEL})${SEP}(\\\\?")([^"\\\\\n]{4,})(\\\\?")`, 'gi'), replacement: '$1$2$3[REDACTED]$5' },
  { re: new RegExp(`(${LABEL})${SEP}(\\\\?')([^'\\\\\n]{4,})(\\\\?')`, 'gi'), replacement: '$1$2$3[REDACTED]$5' },
  { re: new RegExp(`(${LABEL})${SEP}[^\\s"'\\\\\n]{4,}`, 'gi'), replacement: '$1$2[REDACTED]' },
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const { re, replacement } of PATTERNS) out = out.replace(re, replacement);
  return out;
}
