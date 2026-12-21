import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../../src/core/redact.js';

describe('redactSecrets', () => {
  it('redacts recognizably shaped secrets', () => {
    expect(redactSecrets('key AKIAABCDEFGHIJKLMNOP here')).toContain('[REDACTED:aws_access_key]');
    expect(redactSecrets('token ghp_' + 'a'.repeat(36))).toContain('[REDACTED:github_token]');
    expect(redactSecrets('Authorization: Bearer abc.def-123')).toBe('Authorization: Bearer [REDACTED:token]');
    expect(redactSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----')).toBe('[REDACTED:private_key_block]');
  });

  it('keeps the label on labeled secrets and redacts only the value', () => {
    expect(redactSecrets('api_key=supersecret123')).toBe('api_key=[REDACTED]');
    expect(redactSecrets('password: hunter22')).toBe('password: [REDACTED]');
  });

  it('leaves ordinary text alone', () => {
    const text = 'Fixed the login redirect in src/auth.ts; tests pass.';
    expect(redactSecrets(text)).toBe(text);
  });

  it('redacts values inside JSON-escaped strings, where quotes appear as \\"', () => {
    // A raw transcript line: the message contains "token": "abc123xyz" with escaped quotes.
    const line = '{"type":"user","message":{"content":"use \\"token\\": \\"abc123xyz\\" please"}}';
    const out = redactSecrets(line);
    expect(out).not.toContain('abc123xyz');
    expect(JSON.parse(out).message.content).toContain('[REDACTED]');
  });

  it('keeps a JSONL line parseable after redaction', () => {
    const line = JSON.stringify({ type: 'user', message: { content: 'set token: abc123xyz' } });
    const out = redactSecrets(line);
    expect(() => JSON.parse(out)).not.toThrow();
    expect(JSON.parse(out).message.content).toBe('set token: [REDACTED]');
  });

  it('catches common secret shapes that have no generic label', () => {
    const aiza = 'AIza' + 'A'.repeat(35);
    expect(redactSecrets(aiza)).toBe('[REDACTED:google_api_key]');
    expect(redactSecrets('github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz')).toBe('[REDACTED:github_token]');
    expect(redactSecrets('sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123')).toBe('[REDACTED:api_key]');
    expect(redactSecrets('sk_live_abcdefghijklmnop1234')).toBe('[REDACTED:api_key]');
    expect(redactSecrets('postgres://app:s3cretpass@db.internal/app')).toBe('postgres://app:[REDACTED]@db.internal/app');
  });

  it('catches labels with prefixes and quoted values with spaces', () => {
    expect(redactSecrets('CLIENT_SECRET=abcd1234efgh')).toBe('CLIENT_SECRET=[REDACTED]');
    expect(redactSecrets('export SECRET=hunter2hunter2')).toBe('export SECRET=[REDACTED]');
    expect(redactSecrets('password: "correct horse battery"')).toBe('password: "[REDACTED]"');
    expect(redactSecrets('pwd=abc1')).toBe('pwd=[REDACTED]');
  });

  it('keeps JSON valid for quoted keys and values', () => {
    const out = redactSecrets('{"clientSecret": "abcd1234efgh", "n": 1}');
    expect(JSON.parse(out)).toEqual({ clientSecret: '[REDACTED]', n: 1 });
  });

  it('does not redact ordinary words that happen to look like labels', () => {
    expect(redactSecrets('Basic introduction to git')).toBe('Basic introduction to git');
    expect(redactSecrets('monkey: banana')).toBe('monkey: banana');
    expect(redactSecrets('max_tokens: 4096')).toBe('max_tokens: 4096');
  });
});
