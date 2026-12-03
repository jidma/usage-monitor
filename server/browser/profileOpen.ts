// Is a Chrome running on this profile directory? Reads only the process list (arguments), never a file or a page.
import { execFile } from 'node:child_process'

/** PURE: does one `ps` command line carry exactly `--user-data-dir=<profileDir>` (not a longer path that starts the same)? */
export function commandUsesProfile(command: string, profileDir: string): boolean {
  const flag = `--user-data-dir=${profileDir}`
  let from = 0
  for (;;) {
    const i = command.indexOf(flag, from)
    if (i < 0) return false
    const next = command[i + flag.length]
    if (next === undefined || next === ' ') return true
    from = i + 1
  }
}

export function profileOpen(profileDir: string): Promise<boolean> {
  if (process.platform === 'win32') return Promise.resolve(true) // skip optional automatic login backups
  return new Promise((resolve, reject) => {
    execFile('/bin/ps', ['-axo', 'command='], { maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (err) { reject(new Error('ps failed')); return }
      resolve(stdout.split('\n').some((line) => commandUsesProfile(line, profileDir)))
    })
  })
}
