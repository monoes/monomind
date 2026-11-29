import { describe, it, expect } from 'vitest';
import { isSensitiveFile } from '../../src/security/sensitive-files.js';

describe('isSensitiveFile', () => {
  it('blocks .env files', () => {
    expect(isSensitiveFile('.env')).toBe(true);
    expect(isSensitiveFile('.env.local')).toBe(true);
    expect(isSensitiveFile('/repo/.env.production')).toBe(true);
  });

  it('blocks private key files', () => {
    expect(isSensitiveFile('id_rsa')).toBe(true);
    expect(isSensitiveFile('id_ed25519')).toBe(true);
    expect(isSensitiveFile('server.key')).toBe(true);
    expect(isSensitiveFile('cert.pem')).toBe(true);
  });

  it('blocks credential and secret patterns', () => {
    expect(isSensitiveFile('aws_credentials')).toBe(true);
    expect(isSensitiveFile('credentials.json')).toBe(true);
    expect(isSensitiveFile('secret.yaml')).toBe(true);
    expect(isSensitiveFile('secrets.toml')).toBe(true);
    expect(isSensitiveFile('.netrc')).toBe(true);
  });

  it('allows normal source files', () => {
    expect(isSensitiveFile('src/auth.ts')).toBe(false);
    expect(isSensitiveFile('config/database.ts')).toBe(false);
    expect(isSensitiveFile('README.md')).toBe(false);
    expect(isSensitiveFile('token-manager.ts')).toBe(false);
  });

  // #884: a directory name alone must not hide source files.
  it.each([
    'keystore/index.ts',
    'src/keystore/store.ts',
    'src/passwd/check.py',
    'crates/vault-token/src/lib.rs',
    'src/secret_key/derive.go',
    'src/aws_credentials/provider.ts',
    'passwd/README.md',
  ])('allows source under a directory named for secrets: %s', (path) => {
    expect(isSensitiveFile(path)).toBe(false);
  });

  it.each([
    'keystore/UTC--2020-01-01T00-00-00.000Z--0a1b',
    'keystore/wallet.json',
    'release.keystore',
    'etc/passwd',
    'passwd/shadow',
    'secret_key/value.txt',
    'vault-token/prod.env',
    'aws_credentials/default.ini',
    'credentials/prod.json',
    'config/secrets/db.yaml',
    'passwords/list.txt',
    'token/session.txt',
    'service_account/prod.json',
    'src/keystore/id_rsa',
    'src/passwd/.env',
    // Tables, office documents, logs and certificates hold data, not source.
    'passwd/users.csv',
    'keystore/export.xlsx',
    'secret_key/notes.docx',
    'vault_token/audit.log',
    'passwd/scan.pdf',
    'keystore/config.xml',
    'keystore/server.crt',
    'keystore/vault.kdbx',
  ])('still blocks credential data: %s', (path) => {
    expect(isSensitiveFile(path)).toBe(true);
  });
});
