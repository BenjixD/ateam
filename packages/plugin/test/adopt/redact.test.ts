import { describe, expect, test } from 'vitest';
import { explainImportError } from '../../server/adopt/adopt';
import { DaemonUnreachableError } from '../../server/adopt/connect';
import { redactSecrets, safeMessage } from '../../server/shared/redact';

describe('redactSecrets', () => {
  test.each([
    ['OpenCode session ses_x is already bound to another Paseo bridge (token tok_secret_123)', 'tok_secret_123'],
    ['bind failed: token=abc123def456', 'abc123def456'],
    ['{"password":"hunter2hunter2"}', 'hunter2hunter2'],
    ['request failed, Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpM', 'eyJhbGciOiJIUzI1NiJ9'],
    ['GET ws://user:s3cretpw@127.0.0.1:6767/ws failed', 's3cretpw'],
    ['bad header authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['api_key: sk-live_abcdef123456', 'sk-live_abcdef123456'],
    ['pushed with ghp_abcdefghijklmnop1234', 'ghp_abcdefghijklmnop1234'],
    ['x-paseo-token: 9f8e7d6c', '9f8e7d6c'],
  ])('%s', (text, secret) => {
    const out = redactSecrets(text, {});
    expect(out).not.toContain(secret);
    expect(out).toContain('[redacted]');
  });

  test('the daemon password is masked wherever it appears', () => {
    expect(redactSecrets('connect failed for pw-12345 on host', { PASEO_PASSWORD: 'pw-12345' })).toBe('connect failed for [redacted] on host');
  });

  test('a short configured password is masked as a whole value only', () => {
    for (const pw of ['1', 'ab', 'pw!']) {
      const env = { PASEO_PASSWORD: pw };
      expect(redactSecrets(`daemon said: ${pw} is wrong`, env)).toBe('daemon said: [redacted] is wrong');
      expect(redactSecrets(`got "${pw}"`, env)).toBe('got "[redacted]"');
      expect(redactSecrets(`${pw}`, env)).toBe('[redacted]');
      expect(redactSecrets(`password=${pw}`, env)).not.toMatch(new RegExp(`=${pw.replace('!', '\\!')}$`));
      expect(redactSecrets(`ws://admin:${pw}@127.0.0.1:6767/ws`, env)).toBe('ws://[redacted]@127.0.0.1:6767/ws');
    }
    const env = { PASEO_PASSWORD: '1' };
    const text = 'session ses_a1b failed at 127.0.0.1:6767 after 12 tries (code 31)';
    expect(redactSecrets(text, env)).toBe(text);
    expect(redactSecrets('x', { PASEO_PASSWORD: '' })).toBe('x');
    expect(redactSecrets('a.b a+b', { PASEO_PASSWORD: 'a.b' })).toBe('[redacted] a+b');
  });

  test('ordinary text is left alone', () => {
    for (const text of ['the token expired', 'session ses_abc is already imported', 'ECONNREFUSED 127.0.0.1:6767', 'team.json names this agent (ag_1)']) {
      expect(redactSecrets(text, {})).toBe(text);
    }
    expect(safeMessage('plain')).toBe('plain');
  });
});

describe('what the CLI surfaces', () => {
  const bound = new Error('OpenCode session ses_x is already bound to another Paseo bridge (token tok_secret_123)');

  test('a refusal from the import names the cause but not the token', () => {
    const message = explainImportError(bound, 'ses_x').message;
    expect(message).toMatch(/another Paseo bridge or agent/);
    expect(message).not.toContain('tok_secret_123');
    expect(explainImportError(new Error('Provider session is already imported (token tok_secret_123)'), 'ses_x').message).not.toContain('tok_secret_123');
    expect(explainImportError(new Error('boom: password=tok_secret_123'), 'ses_x').message).not.toContain('tok_secret_123');
  });

  test('a connect error does not print credentials in the daemon URL', () => {
    const message = new DaemonUnreachableError('ws://admin:tok_secret_123@127.0.0.1:6767/ws', 'refused password=tok_secret_123').message;
    expect(message).toMatch(/cannot reach Paseo at ws:\/\/.*@127\.0\.0\.1:6767\/ws: is the daemon running/);
    expect(message).not.toContain('tok_secret_123');
  });
});
