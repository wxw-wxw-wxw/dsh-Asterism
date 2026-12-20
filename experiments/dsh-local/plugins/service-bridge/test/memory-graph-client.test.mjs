import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'

const code = ['stellar-scene.ts', 'memory-graph-client.ts'].map(file =>
  stripTypeScriptTypes(readFileSync(new URL('../src/' + file, import.meta.url), 'utf8'))).join('\n')
const { paintGraphLabels, graphDirection, graphRadius, graphProjection, graphHome, exampleConstellation, smoothGraphZoom, orbitPosition, jumpFrame,
  graphSelectedEdges, graphSelectedDetails, graphNodeDecorations, graphScopeCopy, graphFocusAngles, graphFocusPlan,
  graphFocusRequestIsNew, graphFocusUpdate, graphCameraAt, graphDragCamera, graphZoomCamera, graphPickDot, graphLabelPriority,
  libraryPageCapacity, libraryGalaxySize, libraryCoreRadius, libraryLabelBoxes, libraryLabelVisibility } =
  vm.runInNewContext(code + '\n;({paintGraphLabels, graphDirection, graphRadius, graphProjection, graphHome, exampleConstellation, smoothGraphZoom, orbitPosition, jumpFrame, graphSelectedEdges, graphSelectedDetails, graphNodeDecorations, graphScopeCopy, graphFocusAngles, graphFocusPlan, graphFocusRequestIsNew, graphFocusUpdate, graphCameraAt, graphDragCamera, graphZoomCamera, graphPickDot, graphLabelPriority, libraryPageCapacity, libraryGalaxySize, libraryCoreRadius, libraryLabelBoxes, libraryLabelVisibility})')

const graphNow = Date.parse('2026-12-14T00:00:00Z')

function graphNodes(count = 21) {
  return Array.from({ length: count }, (_, i) => ({
    id: 'e' + (i + 1), title: '复习记录 ' + (i + 1), type: 'work',
    date: '2026-12-01T12:00:00Z', retained: i === 0, released: false,
  }))
}

// Values created inside the VM have that realm's prototypes; compare plain data.
const plain = value => JSON.parse(JSON.stringify(value))

test('retention overrides age, without changing the direction or original activity', () => {
  const now = Date.parse('2026-12-14T00:00:00Z')
  const old = { id: 'old', date: '2024-01-01' }
  const recent = { ...old, activity: { last_used_at: '2026-12-13', active_days_30d: 12 } }
  const pinned = { ...old, retained: true }
  assert.ok(graphRadius(pinned, now) < graphRadius(recent, now))
  assert.ok(graphRadius(recent, now) < graphRadius(old, now))
  assert.deepEqual(graphDirection(pinned.id), graphDirection(recent.id))
  assert.equal(old.retained, undefined)
})

for (const [width, height, limit] of [[744, 520, 9], [344, 280, 4]]) {
  test('captions avoid points, edges and each other at width ' + width, () => {
    const project = graphProjection(graphHome, width, height)
    const dots = Array.from({ length: 20 }, (_, i) => {
      const id = 'fixture-' + i
      const { x, y, z } = graphDirection(id)
      return { ...project(x * 0.78, y * 0.78, z * 0.78), node: { id, title: '一个较长的事件标题测试', type: 'debug' } }
    })
    const ctx = { measureText: t => ({ width: Array.from(t).length * 12 }), beginPath() {}, moveTo() {},
      lineTo() {}, stroke() {}, roundRect() {}, fill() {}, fillText() {} }
    paintGraphLabels(ctx, dots, dots[0].node.id, width, height)
    const boxes = dots.map(d => d.label).filter(Boolean)
    assert.ok(dots[0].label)
    assert.ok(boxes.length >= 2 && boxes.length <= limit)
    for (const a of boxes) {
      assert.ok(a.left >= 0 && a.top >= 0 && a.left + a.width <= width && a.top + a.height <= height)
      for (const b of boxes) if (a !== b) {
        assert.ok(a.left + a.width <= b.left || b.left + b.width <= a.left ||
          a.top + a.height <= b.top || b.top + b.height <= a.top)
      }
      for (const d of dots) assert.ok(d.x < a.left || d.y < a.top || d.x > a.left + a.width || d.y > a.top + a.height)
    }
  })
}

test('consecutive numeric IDs occupy distinct directions on the sphere', () => {
  const directions = Array.from({ length: 32 }, (_, i) => graphDirection(String(i + 1)))
  const octants = new Set()
  for (const { x, y, z } of directions) {
    assert.ok(Math.abs(Math.hypot(x, y, z) - 1) < 1e-8)
    octants.add([x, y, z].map(n => n > 0).join())
  }
  assert.ok(octants.size >= 6)
})

test('example stars are self-contained, reset on reopen and move inwards on retention', () => {
  const now = Date.UTC(2026, 11, 14)
  const { nodes, notes } = exampleConstellation(now)
  assert.equal(nodes.length, 24)
  assert.equal(notes.size, nodes.length)
  assert.ok(nodes.every(node => node.id.startsWith('sample-') && notes.get(node.id)))
  const older = nodes.find(node => !node.activity)
  const radius = graphRadius(older, now)
  older.retained = true
  assert.ok(graphRadius(older, now) < radius)
  assert.equal(exampleConstellation(now).nodes.find(node => node.id === older.id).retained, false)
})

test('zoom eases to the target with the same timing at different refresh rates', () => {
  const run = hz => {
    let zoom = 1
    for (let i = 0; i < hz / 5; i++) zoom = smoothGraphZoom(zoom, 2, 1 / hz)
    return zoom
  }
  assert.ok(run(60) > 1 && run(60) < 2)
  assert.ok(Math.abs(run(30) - run(120)) < 1e-10)
  assert.equal(smoothGraphZoom(.6501, .65, .016), .65)
})

test('library captions prefer selected, hovered and focused nodes and hide overlaps', () => {
  const width = 744, height = 520, size = 'regular'
  const points = [
    { id: 'selected', x: 430, y: 200, depth: .9 },
    { id: 'hovered', x: 520, y: 200, depth: .8 },
    { id: 'focused', x: 250, y: 200, depth: .7 },
    { id: 'covered', x: 435, y: 200, depth: .6 },
    { id: 'free', x: 640, y: 120, depth: .5 },
    { id: 'center', x: 372, y: 240, depth: .4 },
  ]
  const visible = new Set(Array.from(libraryLabelVisibility(points, width, height, size,
    'selected', 'hovered', 'focused')))
  for (const id of ['selected', 'hovered', 'focused', 'free']) assert.ok(visible.has(id))
  assert.ok(!visible.has('covered'))
  assert.ok(!visible.has('center'))
})

test('jump follows the chosen galaxy and covers the view change before fading out', () => {
  const target = { x: .14, y: .81 }
  const start = jumpFrame(0, target)
  assert.ok(Math.abs(start.x - target.x) < 1e-10 && Math.abs(start.y - target.y) < 1e-10)
  assert.equal(start.opacity, 0)
  assert.equal(jumpFrame(.54, target).opacity, 1)
  assert.equal(jumpFrame(.5, target).speed, 1)
  const end = jumpFrame(1, target)
  assert.equal(end.opacity, 0)
  assert.equal(end.x, .5)
  assert.equal(end.y, .5)
})

test('the overview pages hold 10 to 15 planets after the larger 3D layout', () => {
  assert.equal(libraryPageCapacity('compact'), 10)
  assert.equal(libraryPageCapacity('regular'), 12)
  assert.equal(libraryPageCapacity('large'), 15)
  assert.equal(libraryPageCapacity('unknown'), 12)
})

test('library galaxies grow slightly, dense pages tighten, and the black hole is half size', () => {
  assert.ok(libraryGalaxySize('compact', 6) > 46)
  assert.ok(libraryGalaxySize('regular', 6) > 66)
  assert.ok(libraryGalaxySize('large', 6) > 86)
  assert.equal(libraryGalaxySize('regular', 12), 72)
  assert.ok(libraryGalaxySize('large', 15) < libraryGalaxySize('large', 12))
  assert.ok(Math.abs(libraryCoreRadius(744, 520) - 520 * .0425) < 1e-12)
  assert.ok(Math.abs(libraryCoreRadius(843, 824) - 824 * .0525) < 1e-12)
  assert.ok(Math.abs(libraryCoreRadius(344, 280) - 280 * .032) < 1e-12)
})

test('spherical library layout keeps planets and captions in bounds through rotation', () => {
  for (const [width, height, size] of [[344, 280, 'compact'], [360, 390, 'compact'], [620, 576, 'regular'],
    [744, 520, 'regular'], [843, 824, 'large'], [978, 620, 'large']]) {
    const capacity = libraryPageCapacity(size)
    const compact = size === 'compact'
    const footer = compact ? 34 : size === 'large' ? 42 : 38
    const buttonHeight = compact ? 32 : size === 'large' ? 48 : 40
    const labelHeight = compact ? 16 : 33
    for (const count of [6, capacity]) {
      let minDepth = 2, maxDepth = -2
      for (let t = 0; t < 360; t += 4) {
        const points = Array.from({ length: count }, (_, i) => ({
          ...orbitPosition(i, count, width, height, t), id: 'e' + i,
        }))
        for (const point of points) {
          assert.ok(point.x >= Math.min(52, width * .14) && point.x <= width - Math.min(52, width * .14))
          assert.ok(point.y > 56 && point.y + buttonHeight / 2 + 2 + labelHeight < height - footer)
          assert.ok(point.depth >= -1 && point.depth <= 1)
          assert.ok(Math.abs(point.scale - (1 + point.depth * .22)) < 1e-12)
          assert.ok(Math.abs(point.alpha - (.64 + .36 * (point.depth + 1) / 2)) < 1e-12)
          minDepth = Math.min(minDepth, point.depth)
          maxDepth = Math.max(maxDepth, point.depth)
        }
        for (const box of libraryLabelBoxes(points, width, size)) {
          assert.ok(box.left >= 0 && box.right <= width && box.top >= 0 && box.bottom < height - footer)
        }
      }
      assert.ok(maxDepth > .5 && minDepth < -.5)
      const start = orbitPosition(0, count, width, height, 0)
      const rotated = orbitPosition(0, count, width, height, 40)
      assert.ok(Math.hypot(start.x - rotated.x, start.y - rotated.y) > 1)
    }
  }
})

test('library scope adds full-library copy and hit counts only when requested', () => {
  const nodes = graphNodes(3)
  nodes[1].activity = { last_used_at: '2026-12-13T00:00:00Z', active_days_30d: 2 }
  const snapshot = JSON.stringify(nodes)
  const page = graphScopeCopy(nodes, undefined, undefined)
  assert.equal(page.library, false)
  assert.equal(page.stagePrefix, '本页')
  assert.equal(page.nodeCount, 3)
  assert.equal(page.emptyNote, '当前页没有可显示的记忆。')
  assert.equal(page.overviewTitle, '本页概览')
  assert.equal(page.overviewNote, '已标记保留 1 条 · 近 30 天有读取 1 条')
  assert.equal(page.selectPlaceholder, '浏览本页记忆')
  assert.equal(page.hitCount, 0)
  assert.equal(graphScopeCopy(nodes, undefined, undefined, true).stagePrefix, '示例')

  const pageWithHits = graphScopeCopy(nodes, ['e2'], undefined)
  assert.equal(pageWithHits.stagePrefix, '本页')
  assert.equal(pageWithHits.overviewNote, page.overviewNote)
  assert.ok(!pageWithHits.overviewNote.includes('库内') && !pageWithHits.overviewNote.includes('命中'))

  const library = graphScopeCopy(nodes, ['e2'], 'library')
  assert.equal(library.library, true)
  assert.equal(library.stagePrefix, '库内')
  assert.equal(library.emptyNote, '当前库暂无记忆。')
  assert.equal(library.overviewTitle, '库内概览')
  assert.equal(library.overviewNote, '库内 3 个节点 · 命中 1 条 · 已标记保留 1 条 · 近 30 天有读取 1 条')
  assert.equal(library.selectPlaceholder, '浏览全库记忆')
  assert.equal(library.hitCount, 1)

  const cleared = graphScopeCopy(nodes, [], 'library')
  assert.equal(cleared.hitCount, 0)
  assert.equal(cleared.overviewNote, '库内 3 个节点 · 命中 0 条 · 已标记保留 1 条 · 近 30 天有读取 1 条')
  const noSearch = graphScopeCopy(nodes, undefined, 'library')
  assert.equal(noSearch.overviewNote, '库内 3 个节点 · 已标记保留 1 条 · 近 30 天有读取 1 条')
  assert.equal(JSON.stringify(nodes), snapshot)
})

test('hit, selected, hovered, retained and released decorations are distinguishable', () => {
  const node = { id: 'x', title: 'x', type: 'work', date: '', released: false }
  const none = graphNodeDecorations(node, '', '', new Set())
  const hit = graphNodeDecorations(node, '', '', new Set(['x']))
  const selected = graphNodeDecorations(node, 'x', '', new Set())
  const hovered = graphNodeDecorations(node, '', 'x', new Set())
  const retained = graphNodeDecorations({ ...node, retained: true }, '', '', new Set())
  const released = graphNodeDecorations({ ...node, released: true }, '', '', new Set())
  const signature = decoration => JSON.stringify([decoration.selected, decoration.hovered, decoration.hit,
    decoration.retained, decoration.released, decoration.alpha, decoration.halo, decoration.rings])
  assert.equal(new Set([none, hit, selected, hovered, retained, released].map(signature)).size, 6)
  assert.deepEqual(plain(none.rings), [])
  assert.equal(none.alpha, 1)
  assert.ok(hit.rings.some(ring => ring.color === '#9fe7ff' && ring.radius === 9))
  assert.equal(hit.hit, true)
  assert.ok(selected.rings.some(ring => ring.color === '#f6fbff' && ring.radius === 6))
  assert.ok(selected.halo > hit.halo)
  assert.ok(hovered.rings.some(ring => ring.radius === 11))
  assert.ok(retained.rings.some(ring => ring.color === '#ffda86'))
  assert.equal(released.alpha, .5)
  assert.deepEqual(plain(graphNodeDecorations(node, '', '', new Set())), plain(none))
})

test('the 21-node sample keeps e1 central, highlights both hits and relates e21', () => {
  const nodes = graphNodes(21).map(node => ({ ...node, released: false }))
  const edges = [{ from: 'e2', to: 'e21', label: '共同标签 · MVCC' }]
  const details = graphSelectedDetails(nodes, 'e21', edges)
  assert.equal(details.node.id, 'e21')
  assert.deepEqual(plain(details.relations), [{ id: 'e2', title: '复习记录 2', label: '共同标签 · MVCC' }])
  const decor = new Set(['e2', 'e21'])
  assert.equal(graphNodeDecorations(nodes[1], 'e21', '', decor).hit, true)
  assert.equal(graphNodeDecorations(nodes[20], 'e21', '', decor).selected, true)
  assert.equal(graphNodeDecorations(nodes[20], 'e21', '', decor).hit, true)
  assert.ok(graphRadius(nodes[0], graphNow) < graphRadius(nodes[1], graphNow))

  const focus = graphFocusUpdate({ seen: undefined, move: null }, { id: 'e21', nonce: 1 }, nodes,
    graphHome, 0, 100, graphNow, false, false)
  assert.equal(focus.move.id, 'e21')
  const camera = { ...graphHome, ...focus.move.to }
  const project = graphProjection(camera, 744, 520)
  const direction = graphDirection('e21'), radius = graphRadius(nodes[20], graphNow)
  const point = project(direction.x * radius, direction.y * radius, direction.z * radius)
  assert.ok(Math.hypot(point.x - 372, point.y - 260) < 8)
})

test('focus requests trigger on a new nonce and ignore repeated or stale requests', () => {
  const nodes = graphNodes(3)
  assert.equal(graphFocusRequestIsNew(undefined, { id: 'e1', nonce: 1 }), true)
  assert.equal(graphFocusRequestIsNew(undefined, undefined), false)
  assert.equal(graphFocusRequestIsNew({ id: 'e1', nonce: 1 }, { id: 'e1', nonce: 1 }), false)
  assert.equal(graphFocusRequestIsNew({ id: 'e1', nonce: 2 }, { id: 'e1', nonce: 1 }), false)
  assert.equal(graphFocusRequestIsNew({ id: 'e1', nonce: 1 }, { id: 'e2', nonce: 2 }), true)

  const first = graphFocusUpdate({ seen: undefined, move: null }, { id: 'e3', nonce: 1 }, nodes,
    graphHome, 0, 100, graphNow, false, false)
  assert.equal(first.changed, true)
  assert.ok(first.move)
  const replay = graphFocusUpdate({ seen: first.seen, move: first.move }, { id: 'e3', nonce: 1 }, nodes,
    graphHome, 0, 150, graphNow, false, false)
  assert.equal(replay.changed, false)
  assert.equal(replay.move, first.move)
  const stale = graphFocusUpdate({ seen: first.seen, move: null }, { id: 'e1', nonce: 0 }, nodes,
    graphHome, 0, 200, graphNow, false, false)
  assert.equal(stale.changed, false)

  const again = graphFocusUpdate({ seen: first.seen, move: null }, { id: 'e3', nonce: 2 }, nodes,
    graphHome, 0, 200, graphNow, false, false)
  assert.equal(again.changed, true)
  assert.equal(again.move.id, 'e3')
  assert.equal(again.move.nonce, 2)
  const interrupted = graphFocusUpdate({ seen: again.seen, move: again.move }, { id: 'e1', nonce: 3 }, nodes,
    graphHome, 0, 260, graphNow, false, false)
  assert.equal(interrupted.changed, true)
  assert.equal(interrupted.move.id, 'e1')
  const expectedFrom = graphCameraAt(graphHome, again.move, 0, 260)
  assert.deepEqual(plain(interrupted.move.from), { yaw: expectedFrom.yaw, pitch: expectedFrom.pitch })

  const missing = graphFocusUpdate({ seen: interrupted.seen, move: interrupted.move }, { id: 'missing', nonce: 4 },
    nodes, graphHome, 0, 320, graphNow, false, false)
  assert.equal(missing.changed, true)
  assert.equal(missing.move, null)
  assert.equal(missing.seen.nonce, 4)
  assert.deepEqual(plain(missing.camera), plain(graphCameraAt(graphHome, interrupted.move, 0, 320)))
})

test('paused or reduced-motion focus snaps directly without starting a move', () => {
  const nodes = graphNodes(3)
  const node = nodes[2]
  const angles = graphFocusAngles(node, graphNow)
  for (const [paused, reduced] of [[true, false], [false, true]]) {
    const update = graphFocusUpdate({ seen: undefined, move: null }, { id: 'e3', nonce: 1 }, nodes,
      graphHome, 0, 100, graphNow, paused, reduced)
    assert.equal(update.changed, true)
    assert.equal(update.move, null)
    assert.equal(update.camera.yaw, angles.yaw)
    assert.equal(update.camera.pitch, angles.pitch)
    assert.equal(update.turn, 0)
  }
  const plan = graphFocusPlan(node, { id: 'e3', nonce: 2 }, graphNow,
    { ...graphHome, yaw: .4, pitch: -.2 }, 200, true, false)
  assert.equal(plan.move, null)
  assert.equal(plan.camera.zoom, graphHome.zoom)
  assert.equal(plan.camera.yaw, angles.yaw)
})

test('focus easing starts at the current view and reaches the target without overshooting', () => {
  const nodes = graphNodes(3)
  const angles = graphFocusAngles(nodes[2], graphNow)
  const from = { ...graphHome, yaw: -2.2, pitch: -.3, zoom: 1.2 }
  const plan = graphFocusPlan(nodes[2], { id: 'e3', nonce: 1 }, graphNow, from, 1000, false, false)
  assert.ok(plan.move)
  const start = graphCameraAt(from, plan.move, 0, 1000)
  assert.deepEqual(plain(start), from)
  const middle = graphCameraAt(from, plan.move, 0, 1000 + plan.move.duration / 2)
  assert.ok(middle.yaw !== start.yaw || middle.pitch !== start.pitch)
  const end = graphCameraAt(from, plan.move, 0, 1000 + plan.move.duration)
  assert.ok(Math.abs(Math.atan2(Math.sin(end.yaw - angles.yaw), Math.cos(end.yaw - angles.yaw))) < 1e-9)
  assert.ok(Math.abs(end.pitch - angles.pitch) < 1e-9)
  assert.equal(end.zoom, from.zoom)
  assert.deepEqual(plain(graphCameraAt(from, plan.move, 0, 5000)), plain(end))
  assert.equal(graphCameraAt(from, null, .5, 1000).yaw, from.yaw + .5)
})

test('focus angles center nodes for clickable picking at both viewport sizes', () => {
  const nodes = graphNodes(21)
  for (const [width, height] of [[744, 520], [344, 280]]) {
    for (const node of nodes) {
      const angles = graphFocusAngles(node, graphNow)
      const camera = { ...graphHome, ...angles }
      const project = graphProjection(camera, width, height)
      const direction = graphDirection(node.id), radius = graphRadius(node, graphNow)
      const point = project(direction.x * radius, direction.y * radius, direction.z * radius)
      assert.ok(Math.abs(point.x - width / 2) < 8 && Math.abs(point.y - height / 2) < 8)
      const dot = { ...point, node, size: 2.35 }
      assert.equal(graphPickDot([dot], point.x + 1, point.y + 1).node.id, node.id)
      assert.equal(graphPickDot([], point.x, point.y), undefined)
    }
  }
})

test('drag and zoom stay bounded while reset, pause and detail logic remain unchanged', () => {
  const homeBefore = JSON.stringify(graphHome)
  assert.equal(graphDragCamera({ ...graphHome, pitch: 1.54 }, 10, 100).pitch, 1.55)
  assert.equal(graphDragCamera({ ...graphHome, pitch: -1.54 }, 0, -100).pitch, -1.55)
  assert.equal(graphDragCamera({ ...graphHome, yaw: .1 }, 10, 0).yaw, .22)
  assert.equal(graphZoomCamera({ ...graphHome, zoom: 2.2 }, 2).zoom, 2.25)
  assert.equal(graphZoomCamera({ ...graphHome, zoom: .66 }, .5).zoom, .65)
  assert.deepEqual(graphCameraAt(graphHome, null, 0, 0), graphHome)
  assert.equal(JSON.stringify(graphHome), homeBefore)

  const nodes = graphNodes(3)
  const paused = graphFocusPlan(nodes[2], { id: 'e3', nonce: 1 }, graphNow, graphHome, 100, true, false)
  assert.equal(paused.move, null)
  const details = graphSelectedDetails(nodes, 'e3', [{ from: 'e2', to: 'e3', label: '共同标签 · MVCC' }])
  assert.equal(details.node.id, 'e3')
  assert.equal(details.relations[0].label, '共同标签 · MVCC')
  assert.equal(graphSelectedDetails(nodes, '', [{ from: 'e2', to: 'e3', label: 'x' }]).node, undefined)
  assert.equal(JSON.stringify(graphHome), homeBefore)
})

test('relations keep only supplied direct neighbors and disappear with selection, removal or a new library', () => {
  const nodes = graphNodes(3)
  const edges = [
    { from: 'e2', to: 'e1', label: '共同标签 · A' },
    { from: 'e1', to: 'e2', label: '反向重复' },
    { from: 'e2', to: 'e2', label: '自环' },
    { from: 'e2', to: 'missing', label: '缺失' },
    { from: 'e2', to: 'e3', label: '共同标签 · B' },
    { from: 'e3', to: 'e2', label: '共同标签 · B' },
  ]
  assert.deepEqual(plain(graphSelectedEdges(edges, nodes, 'e2')), [
    { from: 'e2', to: 'e1', label: '共同标签 · A' },
    { from: 'e2', to: 'e3', label: '共同标签 · B' },
  ])
  assert.deepEqual(plain(graphSelectedDetails(nodes, 'e2', edges).relations.map(relation => relation.id)), ['e1', 'e3'])
  assert.deepEqual(plain(graphSelectedDetails(nodes, 'e1', edges).relations.map(relation => relation.id)), ['e2'])
  assert.deepEqual(plain(graphSelectedEdges(edges, nodes, '')), [])
  assert.deepEqual(plain(graphSelectedEdges(edges, nodes.slice(1), 'e2').map(edge => edge.to)), ['e3'])
  assert.equal(graphSelectedDetails(nodes.filter(node => node.id !== 'e2'), 'e2', edges).node, undefined)
  const next = graphNodes(3).map(node => ({ ...node, id: 'next-' + node.id }))
  assert.deepEqual(plain(graphSelectedEdges(edges, next, 'e2')), [])
  assert.deepEqual(plain(graphSelectedDetails(nodes, 'e2', edges).relations.map(relation => relation.id)), ['e1', 'e3'])
})

test('selection, highlighting and relations match raw IDs rather than titles', () => {
  const suffix = '00000000-0000-4000-8000-000000000001'
  const nodes = [
    { id: suffix, title: '同名', type: 'work', date: '2026-12-01T12:00:00Z', released: false },
    { id: 'session-' + suffix, title: '同名', type: 'work', date: '2026-12-01T12:00:00Z', released: false },
  ]
  const edges = [{ from: suffix, to: 'session-' + suffix, label: '共同标签 · MVCC' }]
  const details = graphSelectedDetails(nodes, 'session-' + suffix, edges)
  assert.equal(details.node.id, 'session-' + suffix)
  assert.deepEqual(plain(details.relations), [{ id: suffix, title: '同名', label: '共同标签 · MVCC' }])
  assert.equal(graphNodeDecorations(nodes[0], '', '', new Set(['session-' + suffix])).hit, false)
  assert.equal(graphNodeDecorations(nodes[1], '', '', new Set(['session-' + suffix])).hit, true)
  assert.notDeepEqual(graphDirection(nodes[0].id), graphDirection(nodes[1].id))
})

test('overview, focus and relation helpers handle 0, 1, 21, 200 and 1,000 nodes', () => {
  for (const count of [0, 1, 21, 200, 1000]) {
    const nodes = graphNodes(count)
    const focus = count ? nodes[count - 1].id : 'missing'
    const other = count > 1 ? nodes[0].id : focus
    const edges = count > 1 ? [
      { from: focus, to: other, label: '共同标签 · MVCC' },
      { from: other, to: focus, label: '共同标签 · MVCC' },
      { from: focus, to: focus, label: '自环' },
      { from: focus, to: 'missing', label: '缺失' },
    ] : []
    const started = performance.now()
    const copy = graphScopeCopy(nodes, count ? [focus] : [], 'library')
    const details = graphSelectedDetails(nodes, focus, edges)
    const update = graphFocusUpdate({ seen: undefined, move: null }, { id: focus, nonce: 1 }, nodes,
      graphHome, 0, 100, graphNow, false, false)
    const elapsed = performance.now() - started
    assert.equal(copy.nodeCount, count)
    assert.equal(copy.hitCount, count ? 1 : 0)
    if (count) {
      assert.equal(details.node.id, focus)
      assert.equal(update.move.id, focus)
      const angles = graphFocusAngles(nodes[0], graphNow)
      assert.ok(angles.pitch > -1.56 && angles.pitch < 1.56)
    } else {
      assert.equal(details.node, undefined)
      assert.equal(update.changed, true)
      assert.equal(update.move, null)
      assert.equal(update.camera, null)
    }
    if (count > 1) {
      assert.deepEqual(plain(details.relations), [{ id: other, title: nodes[0].title, label: '共同标签 · MVCC' }])
    } else {
      assert.deepEqual(plain(details.relations), [])
    }
    assert.ok(elapsed < 1000)
  }
})

test('label avoidance and priority stay bounded from 0 through 1,000 nodes', () => {
  const normal = { node: { id: 'n', title: 'n', type: 'work', date: '', released: false }, z: 0 }
  const retained = { ...normal, node: { ...normal.node, id: 'r', retained: true } }
  const focused = { ...normal, node: { ...normal.node, id: 'f' } }
  assert.ok(graphLabelPriority(focused, 'f') > graphLabelPriority(retained, 'f'))
  assert.ok(graphLabelPriority(retained, 'f') > graphLabelPriority(normal, 'f'))

  for (const [width, height] of [[744, 520], [344, 280]]) {
    for (const count of [0, 1, 21, 200, 1000]) {
      const project = graphProjection(graphHome, width, height)
      const dots = graphNodes(count).map(node => {
        const direction = graphDirection(node.id), radius = graphRadius(node, graphNow)
        return { ...project(direction.x * radius, direction.y * radius, direction.z * radius), node }
      })
      const ctx = { measureText: text => ({ width: Array.from(text).length * 12 }), beginPath() {}, moveTo() {},
        lineTo() {}, stroke() {}, roundRect() {}, fill() {}, fillText() {} }
      paintGraphLabels(ctx, dots, count ? dots[dots.length - 1].node.id : '', width, height)
      const boxes = dots.map(dot => dot.label).filter(Boolean)
      assert.ok(boxes.length <= (width < 460 ? 4 : 9))
      for (const box of boxes) {
        assert.ok(box.left >= 0 && box.top >= 0 && box.left + box.width <= width && box.top + box.height <= height)
        for (const other of boxes) if (box !== other) {
          assert.ok(box.left + box.width <= other.left || other.left + other.width <= box.left ||
            box.top + box.height <= other.top || other.top + other.height <= box.top)
        }
        for (const dot of dots) assert.ok(dot.x < box.left || dot.y < box.top ||
          dot.x > box.left + box.width || dot.y > box.top + box.height)
      }
      if (!count) assert.equal(boxes.length, 0)
    }
  }
})
