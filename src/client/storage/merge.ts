/**
 * Merge the note list another tab may have written with the one this tab holds.
 *
 * A whole-record write would otherwise overwrite whatever the other tab added
 * while this one was typing: two tabs, two additions, one survivor. Writes now
 * read the latest record first and union it with the incoming list:
 *
 *   - both sides keep their additions;
 *   - for the same id, the newer `updatedAt` wins;
 *   - ids this tab removed since its last read (`base`) stay removed.
 *
 * A deletion made in another tab is not observable from here, so a concurrent
 * write can bring that note back. Losing a note is worse than reviving one.
 *
 * Order belongs to the writer: `incoming` is this tab's list, so it keeps the
 * user's manual order instead of sorting by creation time again. Notes only
 * another tab has seen are new additions and go to the front, newest first,
 * matching where a freshly added note lands.
 */
const stampOf = item => {
  if (item && Number.isFinite(item.updatedAt)) return item.updatedAt
  if (item && Number.isFinite(item.createdAt)) return item.createdAt
  return 0
}

const createdOf = item => (item && Number.isFinite(item.createdAt) ? item.createdAt : 0)

/** Union two lists by id, honouring this tab's removals. */
export function mergeItems(existing, incoming, base = null) {
  const incomingIds = new Set(incoming.map(item => item && item.id).filter(Boolean))
  const removed = new Set()
  if (Array.isArray(base)) {
    for (const item of base) {
      if (item && item.id && !incomingIds.has(item.id)) removed.add(item.id)
    }
  }

  const byId = new Map()
  for (const item of existing) {
    if (item && item.id) byId.set(item.id, item)
  }
  for (const item of incoming) {
    if (!item || !item.id) continue
    const other = byId.get(item.id)
    if (!other || stampOf(item) >= stampOf(other)) byId.set(item.id, item)
  }
  for (const id of removed) byId.delete(id)

  // `incoming` wins the order: it is the list this tab is writing, and the
  // user may have dragged it into a deliberate order that a createdAt sort
  // would silently undo.
  const ordered = []
  const placed = new Set()
  for (const item of incoming) {
    const chosen = item && byId.get(item.id)
    if (!chosen || placed.has(chosen.id)) continue
    placed.add(chosen.id)
    ordered.push(chosen)
  }
  // Only another tab could add an id this tab never saw; keep it, newest first.
  const leftovers = [...byId.values()]
    .filter(item => !placed.has(item.id))
    .sort((a, b) => createdOf(b) - createdOf(a))
  return [...leftovers, ...ordered]
}
