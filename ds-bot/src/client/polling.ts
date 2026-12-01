export function needsIdleSample(computer, settings) {
  return (Object.values(computer?.bots ?? {}) as any[]).some(entry => entry?.waitingFor === 'user-idle')
    || (Object.values(settings?.bots ?? {}) as any[]).some(bot => bot?.level === 'foreground')
}
