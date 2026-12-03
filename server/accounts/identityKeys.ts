// The "in use on this computer" marker compares identifiers of two worlds (this computer's local logins, and what the sites say) WITHOUT
// ever keeping or moving a raw id: both sides are hashed with HMAC-SHA-256 under keys that live only in this process's memory.
//
//  - one random 32-byte master key per process (never written anywhere);
//  - one subkey per site: HMAC(master, "usage-monitor/v1/claude-org") and HMAC(master, "usage-monitor/v1/codex-account"). The
//    claude.ai batch only ever receives the Claude subkey, the chatgpt.com batch only the Codex one;
//  - a hash is the first 16 bytes (32 hex characters) of HMAC(subkey, lower-cased id).
// The page computes the same function with crypto.subtle (see batchCommon.ts), so hashes can be compared in Node.

import { createHmac, randomBytes } from 'node:crypto'

export type IdentityKind = 'claude' | 'codex'

const LABEL: Record<IdentityKind, string> = { claude: 'usage-monitor/v1/claude-org', codex: 'usage-monitor/v1/codex-account' }
export const IDENTITY_HASH_LENGTH = 32

export interface IdentityKeys {
  /** The hex subkey handed to that site's batch (64 hex characters). */
  subkeyHex(kind: IdentityKind): string
  /** HMAC of an id under that kind's subkey, 32 hex characters. */
  hash(kind: IdentityKind, id: string): string
}

export function createIdentityKeys(random: (bytes: number) => Buffer = randomBytes): IdentityKeys {
  const master = random(32)
  const subkeys: Record<IdentityKind, Buffer> = {
    claude: createHmac('sha256', master).update(LABEL.claude).digest(),
    codex: createHmac('sha256', master).update(LABEL.codex).digest()
  }
  return {
    subkeyHex: (kind) => subkeys[kind].toString('hex'),
    hash: (kind, id) => createHmac('sha256', subkeys[kind]).update(id.toLowerCase()).digest('hex').slice(0, IDENTITY_HASH_LENGTH)
  }
}

/** A value the page returned as a hash: exactly 32 lower-case hex characters. */
export const isIdentityHash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v)
