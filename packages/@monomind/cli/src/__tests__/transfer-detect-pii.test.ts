/**
 * detectPII: current key and token formats, email TLDs, Windows drive letters.
 * Sample secrets are assembled at run time so this file holds no literal key.
 */
import { describe, expect, it } from 'vitest';
import { detectPII } from '../transfer/anonymization/index.js';

const body = (n: number, unit = 'aB3dE5gH7j') =>
  unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

const samples: Array<[string, string]> = [
  ['apiKey', `${'sk-'}${'ant-'}${'api03-'}${body(40)}_${body(20)}-${body(8)}`],
  ['apiKey', `${'sk-'}${'proj-'}${body(30)}-${body(30)}`],
  ['githubToken', `${'gh'}${'p_'}${body(36)}`],
  ['githubToken', `${'github'}${'_pat_'}${body(22)}_${body(59)}`],
  ['awsKey', `${'AK'}${'IA'}${body(16, 'Q7RZ2XW4')}`],
];

describe('detectPII', () => {
  it.each(samples)('detects %s as critical with a truncated sample', (type, secret) => {
    const result = detectPII(`config value: ${secret} end`);
    expect(result.found).toBe(true);
    expect(result.types[type]).toBe(1);
    const loc = result.locations.find((l) => l.type === type);
    expect(loc?.severity).toBe('critical');
    expect(loc?.sample).toBe(secret.length > 20 ? `${secret.slice(0, 20)}...` : secret);
  });

  it('accepts only letters in an email TLD', () => {
    expect(detectPII('mail jane@example.com today').types.email).toBe(1);
    expect(detectPII('mail jane@example.c|m today').types.email).toBeUndefined();
  });

  it('matches a lowercase Windows drive letter', () => {
    expect(detectPII('saved to c:\\Users\\jane\\notes').types.windowsPath).toBe(1);
  });

  it('finds nothing in an ordinary sentence', () => {
    expect(
      detectPII('The risk-assessment task finished on time; ask the API key owner.').found,
    ).toBe(false);
  });
});
