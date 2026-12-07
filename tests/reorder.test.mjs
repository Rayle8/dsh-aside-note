/**
 * Drag and keyboard reordering cases.
 *
 * The list's stored array is the user's order, so these tests drive the built
 * bundle exactly like the panel: pointer events on the grip, arrow keys on the
 * focused handle, then inspect both the rendered rows and the stored record.
 * Every case is designed in tests/catalog first; acceptance lives there.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { bootBundle } from './testkit/bundle.mjs'

const note = (id, text, createdAt, extra = {}) => ({
  id, text, done: false, createdAt, updatedAt: createdAt, ...extra,
})

const seedSession = (window, items) => {
  window.localStorage.setItem('dsh.aside-note', JSON.stringify({
    version: 1,
    sessions: { 'session-1': { sessionId: 'session-1', updatedAt: 1, items } },
  }))
}

const sessionItems = window => JSON.parse(window.localStorage.getItem('dsh.aside-note'))
  .sessions['session-1'].items
const sessionIds = window => sessionItems(window).map(item => item.id)

const rowsOf = root => [...root.querySelectorAll('.dsh-an-row')]
const textOf = row => row.querySelector('.dsh-an-text')?.textContent ?? ''
const textsOf = root => rowsOf(root).map(textOf)
const rowById = (root, id) => root.querySelector(`.dsh-an-row[data-note-id="${id}"]`)

const gripOf = (root, id) => rowById(root, id)?.querySelector('.dsh-an-grip') ?? null

const pointer = (app, node, type, clientY, extra = {}) => {
  const event = new app.window.MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: 100,
    clientY,
    ...extra,
  })
  if (extra.pointerType !== undefined) {
    Object.defineProperty(event, 'pointerType', { value: extra.pointerType })
  }
  node.dispatchEvent(event)
  return event
}

/** Press the handle, travel to `targetId` and release; `top` drops above it. */
const drag = async (app, sourceId, targetId, { top = false, cancel = false } = {}) => {
  const grip = gripOf(app.popover, sourceId)
  const target = rowById(app.popover, targetId)
  assert.ok(grip, `note ${sourceId} needs a drag handle`)
  assert.ok(target, `note ${targetId} must be rendered`)
  await app.act(async () => {
    // Mirror the browser's default mousedown focus on a button before dragging.
    grip.focus()
    pointer(app, grip, 'pointerdown', 100)
    pointer(app, target, 'pointermove', top ? 2 : 20)
    if (cancel) app.window.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    pointer(app, target, 'pointerup', top ? 2 : 20)
  })
  await app.settle(30)
}

const key = async (app, node, name) => {
  await app.act(async () => {
    node.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: name, bubbles: true }))
  })
  await app.settle(30)
}

const reopen = async app => {
  await app.act(async () => { app.button.click() })
  await app.open()
  await app.settle(20)
}

const typeInto = async (app, node, text) => {
  await app.act(async () => {
    const setter = Object.getOwnPropertyDescriptor(app.window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(node, text)
    node.dispatchEvent(new app.window.Event('input', { bubbles: true }))
  })
}

test('NOTE-010 拖动调整未完成便笺顺序并持久化', async t => {
  const app = await bootBundle(t, {
    prepare: window => seedSession(window, [
      note('a', '甲', 1),
      note('b', '乙', 2),
      note('c', '丙', 3),
      note('d', '丁', 4, { done: true, completedAt: 5 }),
      note('e', '戊', 5, { done: true, completedAt: 6 }),
    ]),
  })
  await app.open()

  assert.deepEqual(textsOf(app.popover), ['甲', '乙', '丙'], 'open notes keep the stored order first')
  assert.ok(gripOf(app.popover, 'a'), 'every open note has a drag handle')

  // Drop 丙 on the top half of 甲 -> it becomes the first open note.
  await drag(app, 'c', 'a', { top: true })
  assert.deepEqual(textsOf(app.popover), ['丙', '甲', '乙'], 'the dropped note moves before its target')
  assert.deepEqual(sessionIds(app.window), ['c', 'a', 'b', 'd', 'e'], 'the new order is written to storage')
  assert.notEqual(app.document.activeElement, gripOf(app.popover, 'c'), 'releasing a pointer drag blurs the handle')

  await reopen(app)
  assert.deepEqual(textsOf(app.popover), ['丙', '甲', '乙'], 'the order survives closing and reopening the panel')

  // Expand completed: its own completion-time order never followed the drag.
  await app.act(async () => { app.popover.querySelector('.dsh-an-doneHead .dsh-an-doneToggle').click() })
  await app.settle(20)
  const doneRows = [...app.popover.querySelectorAll('.dsh-an-doneRows .dsh-an-row')].map(textOf)
  assert.deepEqual(doneRows, ['戊', '丁'], 'completed notes still sort by completion time')
  assert.equal(gripOf(app.popover, 'd'), null, 'completed notes have no drag handle')
  await app.dispose()
})

test('NOTE-011 键盘上下键移动便笺并保持焦点', async t => {
  const app = await bootBundle(t, {
    prepare: window => seedSession(window, [note('a', '甲', 1), note('b', '乙', 2), note('c', '丙', 3)]),
  })
  await app.open()

  const first = gripOf(app.popover, 'b')
  assert.ok(first, 'the keyboard target is the row handle')
  await app.act(async () => { first.focus() })
  await key(app, first, 'ArrowUp')
  assert.deepEqual(textsOf(app.popover), ['乙', '甲', '丙'], 'ArrowUp moves the note one slot up')
  assert.equal(sessionIds(app.window).join(','), 'b,a,c', 'the keyboard move is saved')
  assert.equal(app.document.activeElement, gripOf(app.popover, 'b'), 'focus stays on the moved note')
  assert.equal(app.popover.querySelector('.dsh-an-live')?.textContent, '已移到第 1 位', 'live region announces the new slot')

  const moved = gripOf(app.popover, 'b')
  await key(app, moved, 'ArrowDown')
  assert.deepEqual(textsOf(app.popover), ['甲', '乙', '丙'], 'ArrowDown moves it one slot down')
  assert.equal(app.document.activeElement, gripOf(app.popover, 'b'), 'focus stays on the moved note after ArrowDown')
  assert.equal(app.popover.querySelector('.dsh-an-live')?.textContent, '已移到第 2 位')
  await key(app, gripOf(app.popover, 'b'), 'ArrowDown')
  await key(app, gripOf(app.popover, 'b'), 'ArrowDown')
  assert.deepEqual(textsOf(app.popover), ['甲', '丙', '乙'], 'the last note cannot move past the end')

  await key(app, gripOf(app.popover, 'c'), 'ArrowUp')
  await key(app, gripOf(app.popover, 'a'), 'ArrowUp')
  assert.deepEqual(textsOf(app.popover), ['甲', '丙', '乙'], 'the first note cannot move above the start')
  assert.equal(sessionIds(app.window).join(','), 'a,c,b')
  await app.dispose()
})

test('NOTE-012 已完成与编辑中的行不参与拖动', async t => {
  const app = await bootBundle(t, {
    prepare: window => seedSession(window, [
      note('a', '甲', 1),
      note('b', '乙', 2),
      note('c', '丙', 3, { done: true, completedAt: 3 }),
    ]),
  })
  await app.open()

  // Editing removes the handle from that row without leaving any left-gutter slot.
  const edit = rowById(app.popover, 'a').querySelector('.dsh-an-iconBtn[aria-label="编辑"]')
  await app.act(async () => { edit.click() })
  await app.settle(20)
  assert.equal(gripOf(app.popover, 'a'), null, 'an inline-edited row cannot start a drag')
  assert.equal(app.popover.querySelector('.dsh-an-gripSlot'), null, 'no left-gutter placeholder wastes horizontal width')

  // Expand completed and try to drop 乙 onto the completed row.
  await app.act(async () => { app.popover.querySelector('.dsh-an-doneHead .dsh-an-doneToggle').click() })
  await app.settle(20)
  assert.equal(gripOf(app.popover, 'c'), null, 'a completed row has no handle')
  await drag(app, 'b', 'c', { top: true })

  assert.deepEqual(sessionIds(app.window), ['a', 'b', 'c'], 'dropping on completed changes nothing')
  assert.equal(sessionItems(app.window).find(item => item.id === 'c').done, true)
  await app.dispose()
})

test('NOTE-013 取消拖动不改变顺序', async t => {
  const app = await bootBundle(t, {
    prepare: window => seedSession(window, [note('a', '甲', 1), note('b', '乙', 2), note('c', '丙', 3)]),
  })
  await app.open()

  // Drop on itself.
  await drag(app, 'b', 'b', { top: true })
  assert.deepEqual(textsOf(app.popover), ['甲', '乙', '丙'], 'dropping a note on itself is a no-op')

  // Drop on empty space (the popover itself, not a row).
  await app.act(async () => {
    pointer(app, gripOf(app.popover, 'b'), 'pointerdown', 100)
    pointer(app, app.popover, 'pointermove', 2)
    pointer(app, app.popover, 'pointerup', 2)
  })
  await app.settle(30)
  assert.deepEqual(textsOf(app.popover), ['甲', '乙', '丙'], 'dropping outside a row is a no-op')

  // Escape cancels a drag that already has a target.
  await drag(app, 'b', 'a', { top: true, cancel: true })
  assert.deepEqual(textsOf(app.popover), ['甲', '乙', '丙'], 'Escape cancels the pending move')
  assert.deepEqual(sessionIds(app.window), ['a', 'b', 'c'], 'cancelled drags never reach storage')
  await app.dispose()
})

test('NOTE-014 另一标签页新增便笺后手动顺序仍保留', async t => {
  const app = await bootBundle(t, {
    prepare: window => seedSession(window, [note('a', '甲', 1), note('b', '乙', 2), note('c', '丙', 3)]),
  })
  await app.open()

  await drag(app, 'c', 'a', { top: true })
  assert.equal(sessionIds(app.window).join(','), 'c,a,b')

  // Another tab, which already sees the dragged order, adds a note at the top.
  seedSession(app.window, [note('d', '丁', 4), ...sessionItems(app.window)])

  await typeInto(app, app.popover.querySelector('.dsh-an-input'), '这一页新增')
  await app.act(async () => { app.popover.querySelector('.dsh-an-addBtn').click() })
  await app.settle(30)

  const stored = sessionItems(app.window).map(item => item.text)
  assert.deepEqual(stored, ['丁', '这一页新增', '丙', '甲', '乙'],
    'the other tab’s note survives, the new note stays first, and the manual order is not re-sorted by creation time')
  await app.dispose()
})

test('NOTE-015 宿主模式下拖动只提交顺序并保存', async t => {
  const hostItems = [note('a', '甲', 1), note('b', '乙', 2), note('c', '丙', 3)]
  const snapshot = () => ({
    sessions: { 'session-1': { sessionId: 'session-1', updatedAt: 1, items: hostItems } },
    workspaces: {},
    forwarded: {},
    prefs: {},
  })
  const posts = []
  let rev = 1
  const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
  const app = await bootBundle(t, {
    prepare: window => window.localStorage.setItem('dsh.aside-note.storage-mode', 'host'),
    fetch: async (input, init = {}) => {
      const url = String(input)
      if (url === '/dsh-aside-note/store' && (init.method || 'GET') === 'GET') {
        return json(200, { ok: true, rev, empty: false, data: snapshot() })
      }
      if (url === '/dsh-aside-note/store' && init.method === 'POST') {
        const op = JSON.parse(init.body)
        posts.push(op)
        if (op.op !== 'list.patch') return json(400, { code: 'STORE_BAD_REQUEST', message: 'unexpected op' })
        const base = op.order.map(id => hostItems.find(item => item.id === id)).filter(Boolean)
        // The host keeps ids another tab added; this test only has its own.
        for (const item of hostItems) if (!op.order.includes(item.id)) base.push(item)
        hostItems.splice(0, hostItems.length, ...base)
        rev += 1
        return json(200, {
          ok: true,
          rev,
          record: { sessionId: 'session-1', updatedAt: Date.now(), items: hostItems },
        })
      }
      return json(404, {})
    },
  })
  await app.open()
  assert.deepEqual(textsOf(app.popover), ['甲', '乙', '丙'], 'host notes render in the host order')

  await drag(app, 'c', 'a', { top: true })
  assert.deepEqual(textsOf(app.popover), ['丙', '甲', '乙'])
  assert.equal(posts.length, 1, 'a pure reorder still reaches the host')
  assert.deepEqual(posts[0].order, ['c', 'a', 'b'], 'the patch carries the new order')
  assert.deepEqual(posts[0].upserts, [], 'an order-only drag sends no note bodies')
  assert.deepEqual(posts[0].deletes, [])

  await reopen(app)
  assert.deepEqual(textsOf(app.popover), ['丙', '甲', '乙'], 'reopening reads the reordered host record')
  assert.equal(app.window.localStorage.getItem('dsh.aside-note'), null, 'host mode does not write the browser note key')
  await app.dispose()
})

test('inner-left micro-grip, whole-row drag exclusions, blur on release, and keyboard refocus', async t => {
  const app = await bootBundle(t, {
    prepare: window => seedSession(window, [
      note('a', '甲', 1),
      note('b', '乙', 2),
      note('c', '丙', 3),
      note('d', '丁', 4, { done: true, completedAt: 5 }),
    ]),
  })
  await app.open()

  // The micro-grip sits nestled inside the row's left border (not in the right-hand
  // action bar and with zero left-gutter layout placeholder), leaving row actions purely for content actions.
  const grip = gripOf(app.popover, 'b')
  assert.ok(grip, 'open note exposes an inner-left micro-grip')
  assert.equal(grip.closest('.dsh-an-actions'), null, 'micro-grip is completely removed from the row action bar')
  assert.ok(grip.closest('.dsh-an-gripAnchor'), 'micro-grip sits in its absolute left anchor')
  assert.equal(app.popover.querySelector('.dsh-an-gripSlot'), null, 'no left-gutter placeholder is rendered')
  const actionLabels = [...rowById(app.popover, 'b').querySelectorAll('.dsh-an-actions button')]
    .map(btn => btn.getAttribute('aria-label'))
  assert.deepEqual(actionLabels, ['复制', '转发到会话', '编辑', '删除'], 'row action bar keeps pure content actions only')

  // Whole-row drag from a non-interactive region (.dsh-an-text) past threshold reorders
  // and also releases any prior grip focus so no focus ring lingers after drop.
  const textC = rowById(app.popover, 'c').querySelector('.dsh-an-text')
  await app.act(async () => {
    gripOf(app.popover, 'c').focus()
    pointer(app, textC, 'pointerdown', 100)
    pointer(app, rowById(app.popover, 'a'), 'pointermove', 2)
    pointer(app, rowById(app.popover, 'a'), 'pointerup', 2)
  })
  await app.settle(30)
  assert.deepEqual(textsOf(app.popover), ['丙', '甲', '乙'], 'dragging from non-interactive row text reorders the list')
  assert.deepEqual(sessionIds(app.window), ['c', 'a', 'b', 'd'], 'whole-row drag persists to storage')
  assert.equal(app.document.activeElement?.tagName, 'BODY', 'whole-row drag leaves document.activeElement at BODY')

  // Whole-row drag from the row footer/meta area also works cleanly.
  const metaB = rowById(app.popover, 'b').querySelector('.dsh-an-meta')
  await app.act(async () => {
    pointer(app, metaB, 'pointerdown', 100)
    pointer(app, rowById(app.popover, 'c'), 'pointermove', 2)
    pointer(app, rowById(app.popover, 'c'), 'pointerup', 2)
  })
  await app.settle(30)
  assert.deepEqual(textsOf(app.popover), ['乙', '丙', '甲'], 'dragging from non-interactive row footer reorders the list')

  // Below-threshold travel (3px < 4px) on row text never starts a drag and double-click still enters inline edit.
  const textA = rowById(app.popover, 'a').querySelector('.dsh-an-text')
  assert.equal(rowById(app.popover, 'a').dataset.draggable, 'true', 'open non-editing row exposes data-draggable="true"')
  await app.act(async () => {
    pointer(app, textA, 'pointerdown', 100)
    pointer(app, textA, 'pointermove', 103)
    pointer(app, textA, 'pointerup', 103)
  })
  await app.settle(20)
  assert.deepEqual(textsOf(app.popover), ['乙', '丙', '甲'], 'small pointer jitter below 4px threshold does not drag')
  await app.act(async () => {
    textA.dispatchEvent(new app.window.MouseEvent('dblclick', { bubbles: true }))
  })
  await app.settle(20)
  const editInput = rowById(app.popover, 'a').querySelector('.dsh-an-editInput')
  assert.ok(editInput, 'double-clicking row text still enters inline edit')
  assert.equal(rowById(app.popover, 'a').dataset.draggable, undefined, 'editing row clears data-draggable')
  // While editing, dragging the row body or textarea cannot trigger reorder.
  await app.act(async () => {
    pointer(app, editInput, 'pointerdown', 100)
    pointer(app, rowById(app.popover, 'b'), 'pointermove', 2)
    pointer(app, rowById(app.popover, 'b'), 'pointerup', 2)
  })
  await app.settle(20)
  assert.deepEqual(textsOf(app.popover).filter(Boolean), ['乙', '丙'], 'editing row ignores pointer drag')
  // Exit inline edit via cancel button.
  await app.act(async () => {
    rowById(app.popover, 'a').querySelector('.dsh-an-mini:not(.dsh-an-miniPrimary)').click()
  })
  await app.settle(20)

  // Moving >= 4px immediately activates drag, blocks selectstart/dragstart, and suppresses trailing dblclick edit.
  const textA2 = rowById(app.popover, 'a').querySelector('.dsh-an-text')
  let selectPrevented = false
  let dragStartPrevented = false
  await app.act(async () => {
    pointer(app, textA2, 'pointerdown', 100)
    pointer(app, textA2, 'pointermove', 104)
  })
  const enteredReordering = app.popover.dataset.reordering === 'true'
  await app.act(async () => {
    const selectEv = new app.window.Event('selectstart', { bubbles: true, cancelable: true })
    textA2.dispatchEvent(selectEv)
    selectPrevented = selectEv.defaultPrevented
    const dragEv = new app.window.Event('dragstart', { bubbles: true, cancelable: true })
    textA2.dispatchEvent(dragEv)
    dragStartPrevented = dragEv.defaultPrevented
    pointer(app, textA2, 'pointerup', 104)
    // Immediate trailing dblclick right after drag release must not open inline edit.
    textA2.dispatchEvent(new app.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }))
  })
  await app.settle(20)
  assert.equal(enteredReordering, true, 'moving 4px on row text immediately activates dragging')
  assert.equal(selectPrevented, true, 'selectstart is prevented while dragging so text is never highlighted')
  assert.equal(dragStartPrevented, true, 'native dragstart is prevented while dragging')
  assert.equal(rowById(app.popover, 'a').querySelector('.dsh-an-editInput'), null, 'trailing dblclick after drag release does not open inline edit')

  // Touch swipe on row text keeps native scrolling (no whole-row drag hijack), while touch drag on grip reorders.
  await app.act(async () => {
    pointer(app, textA2, 'pointerdown', 100, { pointerType: 'touch' })
    pointer(app, rowById(app.popover, 'b'), 'pointermove', 2, { pointerType: 'touch' })
    pointer(app, rowById(app.popover, 'b'), 'pointerup', 2, { pointerType: 'touch' })
  })
  await app.settle(20)
  assert.deepEqual(textsOf(app.popover), ['乙', '丙', '甲'], 'touch drag on row text does not hijack vertical scroll')
  await app.act(async () => {
    const gripA = gripOf(app.popover, 'a')
    pointer(app, gripA, 'pointerdown', 100, { pointerType: 'touch' })
    pointer(app, rowById(app.popover, 'b'), 'pointermove', 2, { pointerType: 'touch' })
    pointer(app, rowById(app.popover, 'b'), 'pointerup', 2, { pointerType: 'touch' })
  })
  await app.settle(30)
  assert.deepEqual(textsOf(app.popover), ['甲', '乙', '丙'], 'touch drag on the left grip strip reorders cleanly')
  // Move back to ['乙', '丙', '甲'] for subsequent assertions.
  await drag(app, 'a', 'c', { top: false })
  assert.deepEqual(textsOf(app.popover), ['乙', '丙', '甲'])

  // Interactive children (checkbox, action buttons, links, contenteditable) never start a whole-row drag.
  const checkA = rowById(app.popover, 'a').querySelector('.dsh-an-check')
  await app.act(async () => {
    pointer(app, checkA, 'pointerdown', 100)
    pointer(app, rowById(app.popover, 'b'), 'pointermove', 2)
    pointer(app, rowById(app.popover, 'b'), 'pointerup', 2)
  })
  await app.settle(20)
  assert.deepEqual(textsOf(app.popover), ['乙', '丙', '甲'], 'pointer drag starting on checkbox is ignored')

  const copyBtn = rowById(app.popover, 'a').querySelector('.dsh-an-iconBtn[aria-label="复制"]')
  await app.act(async () => {
    pointer(app, copyBtn, 'pointerdown', 100)
    pointer(app, rowById(app.popover, 'b'), 'pointermove', 2)
    pointer(app, rowById(app.popover, 'b'), 'pointerup', 2)
  })
  await app.settle(20)
  assert.deepEqual(textsOf(app.popover), ['乙', '丙', '甲'], 'pointer drag starting on an action button is ignored')

  const fakeLink = app.document.createElement('a')
  fakeLink.href = 'https://example.test'
  fakeLink.textContent = 'link'
  rowById(app.popover, 'a').querySelector('.dsh-an-text').appendChild(fakeLink)
  await app.act(async () => {
    pointer(app, fakeLink, 'pointerdown', 100)
    pointer(app, rowById(app.popover, 'b'), 'pointermove', 2)
    pointer(app, rowById(app.popover, 'b'), 'pointerup', 2)
  })
  await app.settle(20)
  fakeLink.remove()
  assert.deepEqual(textsOf(app.popover), ['乙', '丙', '甲'], 'pointer drag starting on a link inside a row is ignored')

  const editableProbe = app.document.createElement('span')
  editableProbe.setAttribute('contenteditable', 'true')
  rowById(app.popover, 'a').querySelector('.dsh-an-text').appendChild(editableProbe)
  await app.act(async () => {
    pointer(app, editableProbe, 'pointerdown', 100)
    pointer(app, rowById(app.popover, 'b'), 'pointermove', 2)
    pointer(app, rowById(app.popover, 'b'), 'pointerup', 2)
  })
  await app.settle(20)
  editableProbe.remove()
  assert.deepEqual(textsOf(app.popover), ['乙', '丙', '甲'], 'pointer drag starting on a contenteditable element is ignored')

  // Short pointer press + release below drag threshold on the grip blurs immediately.
  const gripB = gripOf(app.popover, 'b')
  await app.act(async () => {
    gripB.focus()
    pointer(app, gripB, 'pointerdown', 100)
    pointer(app, gripB, 'pointerup', 100)
  })
  await app.settle(20)
  assert.notEqual(app.document.activeElement, gripB, 'short pointer release blurs the grip')

  // Mouse click (detail > 0) also leaves no focus on the grip.
  await app.act(async () => {
    gripB.focus()
    gripB.dispatchEvent(new app.window.MouseEvent('click', { bubbles: true, detail: 1 }))
  })
  await app.settle(20)
  assert.notEqual(app.document.activeElement, gripB, 'mouse click blurs the grip')

  // No-op drag dropped on self blurs on release.
  await drag(app, 'b', 'b', { top: true })
  assert.notEqual(app.document.activeElement, gripOf(app.popover, 'b'), 'no-op drag blurs the grip')

  // pointercancel blurs the grip cleanly.
  const gripA = gripOf(app.popover, 'a')
  await app.act(async () => {
    gripA.focus()
    pointer(app, gripA, 'pointerdown', 100)
    pointer(app, rowById(app.popover, 'b'), 'pointermove', 2)
    pointer(app, app.window, 'pointercancel', 2)
  })
  await app.settle(20)
  assert.notEqual(app.document.activeElement, gripOf(app.popover, 'a'), 'pointercancel blurs the grip')

  // Escape cancel blurs the grip cleanly.
  await drag(app, 'a', 'b', { top: true, cancel: true })
  assert.notEqual(app.document.activeElement, gripOf(app.popover, 'a'), 'Escape cancel blurs the grip')

  // Keyboard ArrowUp still restores focus on the moved grip even if focus was dropped mid-move.
  const kbGrip = gripOf(app.popover, 'a')
  await app.act(async () => {
    kbGrip.focus()
    kbGrip.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    // Simulate Chromium dropping focus when insertBefore moves a focused row upward.
    kbGrip.blur()
  })
  await app.settle(30)
  assert.deepEqual(textsOf(app.popover), ['乙', '甲', '丙'])
  assert.equal(app.document.activeElement, gripOf(app.popover, 'a'), 'keyboard reorder restores focus on the moved handle')

  // Stylesheet reveals desktop grip & actions on :has(:focus-visible), never broad :focus-within,
  // expands the left-edge grip hit zone to full row height from left:0 up to the checkbox boundary,
  // exposes explicit cursor:grab on draggable open rows & text, and keeps .dsh-an-rows overflow:hidden.
  const styleText = [...app.document.head.querySelectorAll('style')].map(el => el.textContent).join('\n')
  assert.match(styleText, /\.dsh-an-row:has\(:focus-visible\) \.dsh-an-grip/, 'desktop grip reveals on keyboard :focus-visible')
  assert.match(styleText, /\.dsh-an-row:has\(:focus-visible\) \.dsh-an-actions/, 'desktop actions reveal on keyboard :focus-visible')
  assert.doesNotMatch(styleText, /\.dsh-an-row:focus-within/, 'row controls must not stay open on mouse :focus-within')
  assert.match(styleText, /\.dsh-an-rows\{[^}]*overflow:hidden/, 'card container keeps crisp rounded edges with inner-left grip')
  assert.match(styleText, /\.dsh-an-gripAnchor\{[^}]*left:0;top:0;bottom:0[^}]*width:15px/, 'left grip hotzone spans full row height from card left edge')
  assert.match(styleText, /\.dsh-an-grip:focus-visible \.dsh-an-gripBadge\{[^}]*outline:2px solid/, 'keyboard focus ring wraps the inner badge without corner clipping')
  assert.doesNotMatch(styleText, /\.dsh-an-grip:hover\{[^}]*background/, 'hovering the left grip strip adds no separate background tint')
  assert.doesNotMatch(styleText, /\.dsh-an-grip:active\{[^}]*background/, 'pressing the left grip strip adds no separate background tint')
  assert.doesNotMatch(styleText, /\.dsh-an-row\[data-dragging="true"\] \.dsh-an-grip\{[^}]*background/, 'dragging adds no separate background tint on the left grip strip')
  assert.match(styleText, /\.dsh-an-row\[data-draggable="true"\]\{[^}]*cursor:grab/, 'draggable open rows advertise cursor:grab')
  assert.match(styleText, /\.dsh-an-row\[data-draggable="true"\] \.dsh-an-text\{[^}]*cursor:grab/, 'open note text advertises cursor:grab')
  assert.doesNotMatch(styleText, /--dsh-an-listLeftGutter/, 'no outer negative left-gutter hack remains')
  await app.dispose()
})
