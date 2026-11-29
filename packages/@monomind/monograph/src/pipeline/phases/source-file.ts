const SOURCE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

/**
 * The indexed file a module path means: itself, with the extension the source
 * has instead of the one the build emits, or the directory's index.
 */
export function sourceFile(path: string, knownFiles: Set<string>): string | null {
  if (knownFiles.has(path)) return path;
  const base = path.replace(/\.(js|jsx|mjs|cjs)$/, '');
  if (knownFiles.has(base)) return base;
  for (const stem of [base, base && base !== '.' ? `${base}/index` : 'index']) {
    for (const ext of SOURCE_EXTS) if (knownFiles.has(stem + ext)) return stem + ext;
  }
  return null;
}
