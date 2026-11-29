import { basename as pathBasename, posix } from 'node:path';

/** Matched against the file name. */
const SENSITIVE_PATTERNS: RegExp[] = [
  /^\.env(\.|$)/i,
  /^\.netrc$/i,
  /\baws_credentials\b/i,
  /\bcredentials?\b.*\.(json|yaml|yml|toml|ini|cfg)$/i,
  /\bsecrets?\b.*\.(json|yaml|yml|toml|ini|cfg)$/i,
  /\bsecret[_-]?key\b/i,
  /\bapi[_-]?key\b.*\.(json|txt)$/i,
  /\bpasswd\b/i,
  /\bpassword[s]?\b.*\.(txt|json|yaml|yml)$/i,
  /\btoken\b.*\.(txt|json|env)$/i,
  /\b(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/i,
  /\.(pem|key|pfx|p12|p8|pkcs8)$/i,
  /\bservice[_-]?account\b.*\.json$/i,
  /\bkeystore\b/i,
  /\bvault[_-]?token\b/i,
];

/**
 * Matched against the repository-relative path, so a directory can mark a file
 * as sensitive. All end in a data-file extension: a directory name alone must
 * not hide source code (#884).
 */
const SENSITIVE_PATH_PATTERNS: RegExp[] = [
  /\bcredentials?\b.*\.(json|yaml|yml|toml|ini|cfg)$/i,
  /\bsecrets?\b.*\.(json|yaml|yml|toml|ini|cfg)$/i,
  /\bapi[_-]?key\b.*\.(json|txt)$/i,
  /\bpassword[s]?\b.*\.(txt|json|yaml|yml)$/i,
  /\btoken\b.*\.(txt|json|env)$/i,
  /\bservice[_-]?account\b.*\.json$/i,
];

/** Directories whose data files, and files without an extension, are key material. */
const KEY_DIRECTORY = /\b(aws_credentials|secret[_-]?key|passwd|keystore|vault[_-]?token)\b/i;
const DATA_FILE =
  /\.(json|yaml|yml|toml|ini|cfg|conf|txt|env|properties|xml|sql|log|csv|tsv|xlsx?|ods|docx?|odt|rtf|pdf|db|sqlite|kdbx?|crt|cer|der|ppk|keystore|jks|jceks|bks|dat|bin|bak|enc|gpg|asc)$/i;
/** A dot followed by a digit is no extension: wallet files end in `.<timestamp>--<address>`. */
const EXTENSION = /\.[a-z][a-z0-9_-]*$/i;

/** `relativePath` is relative to the repository: the directories above it say nothing. */
export function isSensitiveFile(relativePath: string): boolean {
  const base = pathBasename(relativePath);
  if (SENSITIVE_PATTERNS.some((p) => p.test(base))) return true;
  if (SENSITIVE_PATH_PATTERNS.some((p) => p.test(relativePath))) return true;
  if (EXTENSION.test(base) && !DATA_FILE.test(base)) return false;
  return KEY_DIRECTORY.test(posix.dirname(relativePath));
}
