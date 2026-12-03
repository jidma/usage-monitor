// The version of the installed Google Chrome, read from the app's Info.plist (a small file; nothing is launched). The UA cache
// (shared/chromeUa) can be up to 24 h behind an auto-update, so the "Chrome updated" notice (W2.134) uses this on macOS and falls
// back to the UA's version elsewhere or when the file cannot be read.
import { readFileSync } from 'node:fs'

export const MAC_CHROME_PLIST = '/Applications/Google Chrome.app/Contents/Info.plist'

/** "…<key>CFBundleShortVersionString</key>\n<string>158.0.7390.54</string>…" -> "158.0.7390.54". */
export function versionFromPlist(text: string): string | null {
  const m = /<key>CFBundleShortVersionString<\/key>\s*<string>(\d{1,4}(?:\.\d{1,6}){0,3})<\/string>/.exec(text)
  return m ? m[1] : null
}

export function createInstalledChromeVersion(opts: { platform?: NodeJS.Platform; read?: (file: string) => string; now?: () => number; ttlMs?: number } = {}): () => string | null {
  const platform = opts.platform ?? process.platform
  const read = opts.read ?? ((f: string) => readFileSync(f, 'utf8'))
  const now = opts.now ?? Date.now
  const ttl = opts.ttlMs ?? 30_000
  let cached: { at: number; value: string | null } | null = null
  return () => {
    if (platform !== 'darwin') return null
    if (cached && now() - cached.at < ttl) return cached.value
    let value: string | null = null
    try { value = versionFromPlist(read(MAC_CHROME_PLIST)) } catch { value = null }
    cached = { at: now(), value }
    return value
  }
}
