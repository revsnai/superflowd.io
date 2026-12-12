// superflowctl events' summary of an event (flowd-v1 cli/main.go `show`), shared by the page and its embeds.

/** superflowctl events' line: what the event says (cli/main.go `show`). */
export function what(e) {
  const s = (k) => (e[k] === undefined || e[k] === null ? '' : String(e[k]));
  const trunc = (x, n) => (x.length <= n ? x : `${x.slice(0, n)}...`);
  switch (e.type) {
    case 'execution_started': return `started ${s('workflowId')}`;
    case 'batch_started': return `batch ${s('batch')}`;
    case 'activity_requested': return `${s('activityId')}  attempt ${s('attempt')}`;
    case 'activity_progress': return `${s('activityId')}  ${s('payload')}`;
    case 'activity_completed': return `${s('activityId')}  completed ${trunc(JSON.stringify(sortKeys(e.result)), 160)}`;
    case 'activity_failed': return `${s('activityId')}  attempt ${s('attempt')} failed (${e.willRetry ? 'will retry' : 'no more attempts'}): ${trunc(s('error'), 200)}`;
    case 'batch_completed': return `batch ${s('batch')} completed`;
    case 'cancel_requested': return `cancel requested by ${s('requestedBy')}`;
    case 'execution_completed': return 'COMPLETED';
    case 'execution_failed': return `FAILED: ${s('reason')}`;
    case 'execution_cancelled': return `CANCELLED: ${s('reason')}`;
    case 'execution_retried': return `retried by ${s('requestedBy')}`;
    default: return trunc(JSON.stringify(e), 200);
  }
}
/** Go's json.Marshal of a map sorts its keys. */
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}
