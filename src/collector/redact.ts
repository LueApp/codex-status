import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function makeRedactor(extraPatterns: string[] = [], secrets: string[] = []) {
  const rules = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    /\b(?:sk-[a-zA-Z0-9_-]{12,}|gh[pousr]_[a-zA-Z0-9]{16,}|github_pat_[a-zA-Z0-9_]{16,}|cfast_[a-zA-Z0-9]{48})\b/g,
    /\bBearer\s+[^\s"']+/gi,
    /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|authorization)\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
    ...extraPatterns.map((p) => new RegExp(p, 'g')),
  ];
  const literals = [...new Set(secrets.filter((s) => s.length >= 6))].sort(
    (a, b) => b.length - a.length,
  );
  return (text: string) => {
    let clean = text;
    for (const secret of literals) clean = clean.split(secret).join('[REDACTED]');
    for (const rule of rules) clean = clean.replace(rule, '[REDACTED]');
    return clean;
  };
}
export function configuredRedactor(env = process.env) {
  const patterns: unknown = env.REDACTION_FILE
    ? JSON.parse(readFileSync(env.REDACTION_FILE, 'utf8'))
    : [];
  if (!Array.isArray(patterns) || !patterns.every((p) => typeof p === 'string'))
    throw new Error('Redaction file must be an array of regex strings');
  const secrets = Object.entries(env)
    .filter(([name]) => /token|secret|password|api_key/i.test(name))
    .map(([, value]) => value ?? '');
  const redact = makeRedactor(patterns, secrets);
  // Only callers caching sanitized metadata need to compute this fingerprint.
  return Object.assign(redact, {
    policyHash: () =>
      createHash('sha256')
        .update(JSON.stringify([patterns, secrets]))
        .digest('hex'),
  });
}
export function sanitize<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => sanitize(v, redact)) as T;
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitize(v, redact)])) as T;
  return value;
}
