// Stub for the failing-first run: the real scheduling comes in the next commit.
export function scheduleNotePreviewWarmup(): () => void {
  return () => {}
}

export function resetNotePreviewWarmupForTests(): void {}
