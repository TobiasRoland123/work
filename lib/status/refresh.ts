// Missing, empty or malformed scopes can come from older publishers or bulk updates.
export function readAffectedUserIds(payload: unknown): string[] | undefined {
  if (!payload || typeof payload !== 'object' || !('affectedUserIds' in payload)) return;
  const ids = payload.affectedUserIds;
  if (Array.isArray(ids) && ids.length && ids.every((id) => typeof id === 'string' && id.trim()))
    return ids;
}

/** One fixed window per burst. Events received during a read belong to the next read. */
export function createAttendanceRefresh(run: (includePlans: boolean) => Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let disposed = false;
  let pending = false;
  let plansDirty = false;

  async function flush() {
    timer = undefined;
    if (disposed || running || !pending) return;
    const includePlans = plansDirty;
    pending = plansDirty = false;
    running = true;
    try {
      await run(includePlans);
    } finally {
      running = false;
      if (pending && !disposed) schedule();
    }
  }

  function schedule() {
    if (timer === undefined && !running) timer = setTimeout(flush, 150);
  }

  return {
    request(includePlans: boolean) {
      if (disposed) return;
      pending = true;
      plansDirty ||= includePlans;
      schedule();
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}
