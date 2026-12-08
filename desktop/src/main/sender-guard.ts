export function isTrustedLocalSenderUrl(senderUrl: string | undefined, localPort: number | null): boolean {
  if (!senderUrl || !localPort || localPort <= 0) {
    return false
  }
  try {
    const parsed = new URL(senderUrl)
    return parsed.protocol === 'http:'
      && parsed.hostname === '127.0.0.1'
      && Number(parsed.port) === localPort
  }
  catch {
    return false
  }
}
