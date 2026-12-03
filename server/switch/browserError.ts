/** Fixed error kinds; never include a sign-in URL or process output. */
export class SwitchBrowserError extends Error {
  constructor(readonly kind: 'unavailable' | 'busy' | 'failed' | 'cancelled' | 'timeout', message: string) {
    super(message)
    this.name = 'SwitchBrowserError'
  }
}
