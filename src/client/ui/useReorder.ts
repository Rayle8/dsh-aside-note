/**
 * Reordering for the open notes.
 *
 * The stored list already carries the authored order, so a drag is just a move
 * inside that array. Pointer events (not HTML5 drag-and-drop) are used because
 * the panel must work on touch too; open rows can be dragged either by their
 * inner-left micro-grip or from any non-interactive part of the row,
 * and the grip is a real button so the keyboard can move a note one slot at a time.
 */
import React from 'react'
import { moveItem } from '../domain/items'
import { reportEvent } from '../rum'

/** A press that never travels this far is a click/double-click/focus, not a drag. */
const DRAG_THRESHOLD = 4

/** Interactive controls inside a row that keep their own pointer semantics. */
const INTERACTIVE_SELECTOR = 'button, a, input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="checkbox"]'

const openRow = node => {
  const row = node && typeof node.closest === 'function' ? node.closest('.dsh-an-row') : null
  if (!row || !row.dataset || !row.dataset.noteId) return null
  if (row.dataset.noteDone === 'true') return null
  return row
}

/** True when a row pointerdown originated inside an interactive child control. */
function isInteractiveTarget(target, row) {
  if (!target) return false
  const el = typeof target.closest === 'function' ? target : target.parentElement
  if (!el || typeof el.closest !== 'function') return false
  const hit = el.closest(INTERACTIVE_SELECTOR)
  if (!hit) return false
  return !row || row.contains(hit)
}

/** Clear any incipient text selection created during the pre-threshold pointer travel. */
function clearTextSelection() {
  try {
    if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
      const sel = window.getSelection()
      if (sel && typeof sel.removeAllRanges === 'function') sel.removeAllRanges()
    }
  } catch {
    /* selection cleanup is best effort */
  }
}

/**
 * The open-note row under the pointer, if any.
 *
 * Touch pointers are implicitly captured by the pressed target, so the event
 * target stays the source row even after the finger has travelled; fall back to
 * hit-testing the actual point so dragging works on touch as well.
 */
function rowUnder(event, sourceId) {
  const direct = openRow(event && event.target)
  if (direct && direct.dataset.noteId !== sourceId) return direct
  try {
    if (typeof document !== 'undefined' && typeof document.elementFromPoint === 'function') {
      const hit = openRow(document.elementFromPoint(event.clientX, event.clientY))
      if (hit && hit.dataset.noteId !== sourceId) return hit
    }
  } catch {
    /* hit-testing is best effort */
  }
  return null
}

const openIds = items => (Array.isArray(items) ? items : []).filter(item => item && !item.done).map(item => item.id)

/** Release focus from a pointer-driven grip without disturbing unrelated focus. */
function blurHandle(handle, exactOnly = false) {
  if (handle && typeof handle.blur === 'function') {
    if (!exactOnly || (typeof document !== 'undefined' && document.activeElement === handle)) {
      handle.blur()
    }
  }
  if (exactOnly || typeof document === 'undefined') return
  const active = document.activeElement as HTMLElement | null
  if (
    active &&
    active !== document.body &&
    typeof active.blur === 'function' &&
    active.classList &&
    active.classList.contains('dsh-an-grip')
  ) {
    active.blur()
  }
}

export function useReorder({ items, commit, report, say, scopeKind }) {
  const [drag, setDrag] = React.useState(null)
  const [announcement, setAnnouncement] = React.useState('')
  const dragRef = React.useRef(null)
  const pendingRef = React.useRef(null)
  const refocusRef = React.useRef(null)
  const suppressClickRef = React.useRef(false)
  const mountedRef = React.useRef(true)
  // Window listeners are installed once; keep the latest props reachable.
  const latest = React.useRef({ items, commit, report, say, scopeKind })
  latest.current = { items, commit, report, say, scopeKind }
  dragRef.current = drag

  const clear = () => {
    pendingRef.current = null
    dragRef.current = null
    setDrag(null)
  }

  // Moving a focused row upwards via insertBefore can drop focus in Chromium;
  // restore focus to the moved note's grip after React commits a keyboard move.
  React.useLayoutEffect(() => {
    const target = refocusRef.current
    if (!target) return
    refocusRef.current = null
    let node = target.handle && target.handle.isConnected ? target.handle : null
    if (!node && typeof document !== 'undefined') {
      const row = [...document.querySelectorAll('.dsh-an-row')].find(el => (el as HTMLElement).dataset?.noteId === target.id)
      node = row ? row.querySelector('.dsh-an-grip') : null
    }
    if (node && typeof node.focus === 'function' && document.activeElement !== node) {
      node.focus()
    }
  }, [items])

  const applyMove = async (id, targetId, after) => {
    const { commit: commitNow, report: reportNow, say: sayNow, scopeKind: kindNow } = latest.current
    const preview = moveItem(latest.current.items, id, targetId, after)
    if (!preview) return false
    const position = openIds(preview).indexOf(id) + 1
    let changed = false
    // Compute from the latest rendered list inside the writer, the same way
    // toggle/delete do, so a note another tab added meanwhile is not dropped.
    const ok = await commitNow(current => {
      const next = moveItem(current, id, targetId, after)
      if (!next) return current
      changed = true
      return next
    })
    if (!ok) {
      reportNow('saveFailed')
      return false
    }
    if (!changed) return false
    if (position > 0 && mountedRef.current) setAnnouncement(sayNow('reorder.moved', { n: position }))
    reportEvent('note_reordered', { ext1: kindNow })
    return true
  }

  React.useEffect(() => {
    mountedRef.current = true
    let suppressTimer = 0
    const disarmClickSuppress = () => {
      suppressClickRef.current = false
      if (suppressTimer) {
        window.clearTimeout(suppressTimer)
        suppressTimer = 0
      }
    }
    const armClickSuppress = () => {
      disarmClickSuppress()
      suppressClickRef.current = true
      // Trailing click/dblclick from pointerup dispatches before the next macrotask.
      suppressTimer = window.setTimeout(() => {
        suppressClickRef.current = false
        suppressTimer = 0
      }, 0)
    }
    const onMove = event => {
      const pending = pendingRef.current
      if (!pending) return
      if (pending.pointerId !== undefined && event.pointerId !== undefined && pending.pointerId !== event.pointerId) return
      if (!dragRef.current) {
        const dx = (event.clientX || 0) - pending.x
        const dy = (event.clientY || 0) - pending.y
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return
        // Once a pointer drag begins, release mousedown focus immediately and
        // drop any accidental pre-threshold selection so no focus ring or text
        // highlight lingers during or after the drag.
        blurHandle(pending.handle)
        clearTextSelection()
        const next = { id: pending.id, overId: null, after: false }
        dragRef.current = next
        setDrag(next)
      }
      // Start preventing the browser from selecting text only once a drag is
      // certain; a plain click or double-click stays quiet and never traps focus.
      if (typeof event.preventDefault === 'function') event.preventDefault()
      const row = rowUnder(event, pending.id)
      if (!row || row.dataset.noteId === pending.id) {
        if (dragRef.current.overId !== null) {
          const cleared = { ...dragRef.current, overId: null }
          dragRef.current = cleared
          setDrag(cleared)
        }
        return
      }
      const rect = row.getBoundingClientRect()
      const after = event.clientY > rect.top + rect.height / 2
      // Skip painting a drop line on the no-op slot immediately adjacent to the
      // dragged row itself, so the indicator only appears where a move happens.
      if (!moveItem(latest.current.items, pending.id, row.dataset.noteId, after)) {
        if (dragRef.current.overId !== null) {
          const cleared = { ...dragRef.current, overId: null }
          dragRef.current = cleared
          setDrag(cleared)
        }
        return
      }
      if (dragRef.current.overId === row.dataset.noteId && dragRef.current.after === after) return
      const next = { id: pending.id, overId: row.dataset.noteId, after }
      dragRef.current = next
      setDrag(next)
    }
    const onUp = () => {
      const pending = pendingRef.current
      if (!pending) return
      const state = dragRef.current
      const handle = pending.handle
      clear()
      blurHandle(handle)
      if (state) {
        clearTextSelection()
        armClickSuppress()
      }
      if (state && state.overId) {
        void applyMove(state.id, state.overId, state.after).finally(() => blurHandle(handle, true))
      }
    }
    const onCancel = () => {
      const pending = pendingRef.current
      if (!pending && !dragRef.current) return
      const wasDragging = Boolean(dragRef.current)
      const handle = pending && pending.handle
      clear()
      blurHandle(handle)
      if (wasDragging) clearTextSelection()
    }
    const onKey = event => {
      if (event.key !== 'Escape') return
      if (!pendingRef.current && !dragRef.current) return
      if (typeof event.preventDefault === 'function') event.preventDefault()
      if (typeof event.stopPropagation === 'function') event.stopPropagation()
      onCancel()
    }
    const onSelectOrDragStart = event => {
      if (!pendingRef.current && !dragRef.current) return
      if (typeof event.preventDefault === 'function') event.preventDefault()
    }
    const onSuppressClick = event => {
      if (!suppressClickRef.current) return
      const target = event && event.target
      const el = target && typeof target.closest === 'function' ? target : target && target.parentElement
      if (!el || typeof el.closest !== 'function' || !el.closest('.dsh-an-rows')) return
      if (typeof event.preventDefault === 'function') event.preventDefault()
      if (typeof event.stopPropagation === 'function') event.stopPropagation()
    }
    const onAnyPointerDown = () => {
      if (suppressClickRef.current) disarmClickSuppress()
    }
    window.addEventListener('pointerdown', onAnyPointerDown, true)
    window.addEventListener('pointermove', onMove, { passive: false })
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onCancel)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('selectstart', onSelectOrDragStart)
    window.addEventListener('dragstart', onSelectOrDragStart)
    window.addEventListener('click', onSuppressClick, true)
    window.addEventListener('dblclick', onSuppressClick, true)
    return () => {
      mountedRef.current = false
      disarmClickSuppress()
      window.removeEventListener('pointerdown', onAnyPointerDown, true)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onCancel)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('selectstart', onSelectOrDragStart)
      window.removeEventListener('dragstart', onSelectOrDragStart)
      window.removeEventListener('click', onSuppressClick, true)
      window.removeEventListener('dblclick', onSuppressClick, true)
    }
  }, [])

  const start = (event, item, handle = null) => {
    if (!item || item.done) return
    if (event.button !== undefined && event.button !== 0) return
    refocusRef.current = null
    pendingRef.current = {
      id: item.id,
      x: event.clientX || 0,
      y: event.clientY || 0,
      pointerId: event.pointerId,
      handle,
    }
  }

  const startFromRow = (event, item) => {
    if (!item || item.done) return
    if (event.button !== undefined && event.button !== 0) return
    // Touch swipes on note text must keep scrolling the list naturally; touch
    // reordering uses the always-visible left grip strip (touch-action: none).
    if (event.pointerType === 'touch') return
    if (event.defaultPrevented) return
    const row = event.currentTarget || null
    if (isInteractiveTarget(event.target, row)) return
    start(event, item, null)
  }

  const keyDown = (event, item) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    const down = event.key === 'ArrowDown'
    const open = (latest.current.items || []).filter(candidate => candidate && !candidate.done)
    const index = open.findIndex(candidate => candidate.id === item.id)
    const target = open[index + (down ? 1 : -1)]
    // First note cannot move up, last cannot move down.
    if (index < 0 || !target) return
    event.preventDefault()
    const handle = event.currentTarget || null
    refocusRef.current = { id: item.id, handle }
    void applyMove(item.id, target.id, down).then(ok => {
      if (!ok && refocusRef.current && refocusRef.current.id === item.id) refocusRef.current = null
    })
  }

  const onClick = event => {
    // Release pointer-click focus; keyboard activation keeps event.detail === 0.
    if (event && event.detail > 0) blurHandle(event.currentTarget)
  }

  /** Handlers for an open note's grip & whole-row drag; null hides reordering (done/editing rows). */
  const handleProps = item => {
    if (!item || item.done) return null
    return {
      onPointerDown: event => start(event, item, event.currentTarget || null),
      onRowPointerDown: event => startFromRow(event, item),
      onKeyDown: event => keyDown(event, item),
      onClick,
    }
  }

  return {
    drag,
    announcement,
    handleProps,
    /** Drop marker for the row currently under a dragged note. */
    dropOf: itemId => (drag && drag.overId === itemId ? (drag.after ? 'after' : 'before') : undefined),
    draggingOf: itemId => Boolean(drag && drag.id === itemId),
  }
}
