import type { ContainerRef, ContainerRuntime } from '../../container/types'

export async function readStartupLobbyRegistration(
  runtime: Pick<ContainerRuntime, 'logs'>,
  ref: ContainerRef,
  startedAt: string,
): Promise<'retrying' | 'registered' | null> {
  const since = Math.floor(Date.parse(startedAt) / 1000)
  if (!Number.isFinite(since)) return null

  let failures = 0
  let registered = false
  // Runtime logs belong to the inspected primary. Native rotates the log at each launch.
  for await (const { text } of runtime.logs(ref, { since, tail: 200 })) {
    const message = text.replace(/^\[\d+:\d{2}:\d{2}\]:\s*/, '').trim()
    if (/^Server registered via geo DNS in [\w-]+$/.test(message)) {
      failures = 0
      registered = true
    }
    else if (message === '[Error] Master Server Broadcast Error: E_ROWID_EXIST') {
      failures += 1
    }
  }
  if (failures >= 2) return 'retrying'
  return registered ? 'registered' : null
}
