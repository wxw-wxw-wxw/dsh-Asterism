type GraphActivity = { last_used_at: string, active_days_30d: number }
type GraphNode = { id: string, title: string, type: string, date: string, retained?: boolean,
  released: boolean, activity?: GraphActivity }
type GraphCamera = { yaw: number, pitch: number, zoom: number }
type GraphPoint = { x: number, y: number, z: number }
type GraphBox = { left: number, top: number, width: number, height: number }
type GraphDot = GraphPoint & { node: GraphNode, size: number, label?: GraphBox }
type GraphEdge = { from: string, to: string, label: string }
type GraphFocusRequest = { id: string, nonce: number }
type GraphFocusAngles = { yaw: number, pitch: number }
type GraphFocusMove = { id: string, nonce: number, from: GraphFocusAngles, to: GraphFocusAngles,
  started: number, duration: number }
type GraphFocusState = { seen?: GraphFocusRequest, move: GraphFocusMove | null }
type GraphFocusUpdate = { seen?: GraphFocusRequest, move: GraphFocusMove | null, turn: number,
  camera: GraphCamera | null, changed: boolean }
type GraphFocusPlan = { camera: GraphCamera, move: GraphFocusMove | null }
type GraphNodeRing = { radius: number, color: string, width: number }
type GraphExtras = {
  scope?: 'page' | 'library'
  highlightIds?: readonly string[]
  focusRequest?: GraphFocusRequest
  edges?: readonly GraphEdge[]
}

const graphDay = 86_400_000
const graphHome: GraphCamera = { yaw: -0.36, pitch: 0.35, zoom: 1 }
const graphColors = new Map([
  ['debug', '#f5ad72'], ['work', '#5fd8bc'], ['architecture', '#b6a3fd'], ['chat', '#f49cbd'],
  ['refactor', '#7abaff'], ['other', '#a8becf'], ['preference', '#e9b3f3'], ['profile', '#70d9c4'],
])
const graphColor = (type: string) => graphColors.get(type) ?? '#a8becf'
const graphType = (type: string) => type === 'preference' ? '偏好' : type === 'profile' ? '个人资料' : eventTypes.get(type) ?? type

/** Stable ID-based directions keep nodes recognizable across sorting, filtering and new arrivals. */
function graphDirection(id: string): GraphPoint {
  const hash = (seed: number) => {
    for (const char of id) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619)
    // Avalanche the last digits as well, especially for consecutive Me IDs.
    seed = Math.imul(seed ^ (seed >>> 16), 0x7feb352d)
    seed = Math.imul(seed ^ (seed >>> 15), 0x846ca68b)
    seed ^= seed >>> 16
    return (seed >>> 0) / 2 ** 32
  }
  const angle = hash(2166136261) * Math.PI * 2, y = hash(747796405) * 2 - 1
  const width = Math.sqrt(1 - y * y)
  return { x: Math.cos(angle) * width, y, z: Math.sin(angle) * width }
}

function graphRadius(node: GraphNode, now: number) {
  if (node.retained) return 0.27 + graphDirection(node.id).y * 0.065
  const date = Date.parse(node.activity?.last_used_at ?? node.date)
  const age = Number.isFinite(date) ? Math.max(0, (now - date) / graphDay) : 365
  const freshness = Math.exp(-age / 55)
  const frequency = Math.min(1, Math.log2(1 + (node.activity?.active_days_30d ?? 0)) / 4)
  // Unobserved nodes use age as a weaker signal. The center remains available to manually retained events.
  const activity = node.activity ? 0.68 * freshness + 0.32 * frequency : 0.37 * freshness
  return 1 - 0.59 * activity
}

function graphProjection(camera: GraphCamera, width: number, height: number) {
  const cy = Math.cos(camera.yaw), sy = Math.sin(camera.yaw)
  const cp = Math.cos(camera.pitch), sp = Math.sin(camera.pitch)
  const scale = Math.min(width, height) * 0.45 * camera.zoom
  return (x: number, y: number, z: number) => {
    const side = x * cy + z * sy, depth = z * cy - x * sy
    const vertical = y * cp - depth * sp, forward = y * sp + depth * cp
    const perspective = 4.4 / (4.4 - forward)
    return { x: width / 2 + side * scale * perspective, y: height / 2 - vertical * scale * perspective, z: forward }
  }
}

function smoothGraphZoom(current: number, target: number, dt: number) {
  if (Math.abs(current - target) < .0005) return target
  return current + (target - current) * (1 - Math.exp(-dt / .095))
}

const graphFocusDuration = 420

// A new nonce is the only trigger for a new camera move. Repeated renders with
// the same request must not steal the view; decreasing/stale nonces are ignored.
function graphFocusRequestIsNew(previous: GraphFocusRequest | undefined, current: GraphFocusRequest | undefined) {
  return !!current && (!previous || current.nonce > previous.nonce)
}

// Keep direct relations only: no inferred edges, self loops, missing endpoints,
// repeated unordered pairs or reverse duplicates. First supplied label wins.
function graphSelectedEdges(edges: readonly GraphEdge[] | undefined, nodes: readonly GraphNode[], selectedId: string) {
  if (!edges?.length || !selectedId) return []
  const ids = new Set(nodes.map(node => node.id))
  if (!ids.has(selectedId)) return []
  const seen = new Set<string>()
  const selected: GraphEdge[] = []
  for (const edge of edges) {
    if (edge.from === edge.to || !ids.has(edge.from) || !ids.has(edge.to)) continue
    if (edge.from !== selectedId && edge.to !== selectedId) continue
    const key = edge.from < edge.to ? edge.from + '\u0000' + edge.to : edge.to + '\u0000' + edge.from
    if (seen.has(key)) continue
    seen.add(key)
    selected.push(edge)
  }
  return selected
}

function graphSelectedDetails(nodes: readonly GraphNode[], focus: string, edges?: readonly GraphEdge[]) {
  const node = nodes.find(candidate => candidate.id === focus)
  if (!node) return { node: undefined, relations: [] as { id: string, title: string, label: string }[] }
  const byId = new Map(nodes.map(candidate => [candidate.id, candidate]))
  const relations = graphSelectedEdges(edges, nodes, focus).map(edge => {
    const id = edge.from === focus ? edge.to : edge.from
    return { id, title: byId.get(id)?.title ?? id, label: edge.label }
  })
  return { node, relations }
}

// Decoration is layered over the existing unchanged dot. Selection and retention
// keep their original rings; hits and hover add distinct outer rings.
function graphNodeDecorations(node: GraphNode, focus: string, hover: string, highlights: ReadonlySet<string>) {
  const selected = node.id === focus
  const hovered = node.id === hover
  const hit = highlights.has(node.id)
  const rings: GraphNodeRing[] = []
  if (node.retained || selected) {
    rings.push({ radius: selected ? 6 : 4, color: node.retained ? '#ffda86' : '#f6fbff', width: 1 })
  }
  if (hit) rings.push({ radius: 9, color: '#9fe7ff', width: 1.4 })
  if (hovered && !selected) rings.push({ radius: 11, color: '#ffffff80', width: 1 })
  return {
    selected, hovered, hit, retained: !!node.retained, released: node.released,
    alpha: node.released && !selected ? 0.5 : 1,
    halo: selected ? 7 : hit ? 6 : hovered ? 5.5 : 5,
    rings,
  }
}

// The caller promises that nodes is the complete library set when scope is
// 'library'; page/example/Me callers keep their original copy and counts.
function graphScopeCopy(nodes: readonly GraphNode[], highlightIds: readonly string[] | undefined,
  scope: 'page' | 'library' | undefined, example = false) {
  const library = scope === 'library'
  const hits = new Set(highlightIds ?? [])
  const hitCount = nodes.filter(node => hits.has(node.id)).length
  const retainedCount = nodes.filter(node => node.retained).length
  const activeCount = nodes.filter(node => node.activity?.active_days_30d).length
  const searching = highlightIds !== undefined
  return {
    library,
    nodeCount: nodes.length,
    hitCount,
    retainedCount,
    activeCount,
    searching,
    stagePrefix: example ? '示例' : library ? '库内' : '本页',
    emptyNote: library ? '当前库暂无记忆。' : '当前页没有可显示的记忆。',
    overviewTitle: library ? '库内概览' : '本页概览',
    overviewNote: library
      ? `库内 ${nodes.length} 个节点 · ${searching ? `命中 ${hitCount} 条 · ` : ''}已标记保留 ${retainedCount} 条 · 近 30 天有读取 ${activeCount} 条`
      : `已标记保留 ${retainedCount} 条 · 近 30 天有读取 ${activeCount} 条`,
    selectPlaceholder: library ? '浏览全库记忆' : '浏览本页记忆',
  }
}

// Reuse the same direction, radius and camera projection as the scene: rotate
// the target to the front and pitch it to the center at the current zoom.
function graphFocusAngles(node: GraphNode, now: number): GraphFocusAngles {
  const direction = graphDirection(node.id), radius = graphRadius(node, now)
  const x = direction.x * radius, y = direction.y * radius, z = direction.z * radius
  return {
    yaw: -Math.atan2(x, z),
    pitch: Math.max(-1.55, Math.min(1.55, Math.atan2(y, Math.hypot(x, z)))),
  }
}

function graphFocusPlan(node: GraphNode, request: GraphFocusRequest, now: number, from: GraphCamera,
  time: number, paused: boolean, reduced: boolean): GraphFocusPlan {
  const angles = graphFocusAngles(node, now)
  if (paused || reduced) return { camera: { ...from, yaw: angles.yaw, pitch: angles.pitch }, move: null }
  return {
    camera: from,
    move: { id: request.id, nonce: request.nonce, from: { yaw: from.yaw, pitch: from.pitch },
      to: angles, started: time, duration: graphFocusDuration },
  }
}

// Pure focus-request state transition used by the component effect. A missing
// target cancels an old move at the current view without jumping elsewhere.
function graphFocusUpdate(state: GraphFocusState, request: GraphFocusRequest | undefined,
  nodes: readonly GraphNode[], camera: GraphCamera, turn: number, time: number, now: number,
  paused: boolean, reduced: boolean): GraphFocusUpdate {
  if (!request || !graphFocusRequestIsNew(state.seen, request)) {
    return { seen: state.seen, move: state.move, turn, camera: null, changed: false }
  }
  const current = graphCameraAt(camera, state.move, turn, time)
  const node = nodes.find(candidate => candidate.id === request.id)
  if (!node) {
    const hadMove = state.move !== null
    return { seen: request, move: null, turn: hadMove ? 0 : turn, camera: hadMove ? current : null, changed: true }
  }
  const plan = graphFocusPlan(node, request, now, current, time, paused, reduced)
  return plan.move
    ? { seen: request, move: plan.move, turn: 0, camera: null, changed: true }
    : { seen: request, move: null, turn: 0, camera: plan.camera, changed: true }
}

function graphCameraAt(camera: GraphCamera, move: GraphFocusMove | null, turn: number, time: number): GraphCamera {
  if (!move) return { ...camera, yaw: camera.yaw + turn }
  const progress = move.duration > 0 ? (time - move.started) / move.duration : 1
  const t = Math.max(0, Math.min(1, progress))
  const eased = t * t * (3 - 2 * t)
  const yawDelta = Math.atan2(Math.sin(move.to.yaw - move.from.yaw), Math.cos(move.to.yaw - move.from.yaw))
  return {
    ...camera,
    yaw: move.from.yaw + yawDelta * eased,
    pitch: move.from.pitch + (move.to.pitch - move.from.pitch) * eased,
  }
}

function graphDragCamera(camera: GraphCamera, dx: number, dy: number): GraphCamera {
  return {
    ...camera,
    yaw: camera.yaw + dx * .012,
    pitch: Math.max(-1.55, Math.min(1.55, camera.pitch + dy * .012)),
  }
}

function graphZoomCamera(camera: GraphCamera, factor: number): GraphCamera {
  return { ...camera, zoom: Math.max(0.65, Math.min(2.25, camera.zoom * factor)) }
}

function graphPickDot(points: readonly GraphDot[], x: number, y: number) {
  for (let index = points.length - 1; index >= 0; index--) {
    const point = points[index]
    const label = point.label
    if (Math.hypot(point.x - x, point.y - y) <= point.size + 6 ||
      (label && x >= label.left && x <= label.left + label.width && y >= label.top && y <= label.top + label.height)) {
      return point
    }
  }
  return undefined
}

function graphLabelPriority(dot: GraphDot, focus: string) {
  return (dot.node.id === focus ? 10 : dot.node.retained ? 5 : 0) + dot.z
}

// The sphere is scenery, not a memory. Project a rotating cloud belt onto the
// visible hemisphere, keeping the terminator fixed relative to the light.
function makeLibraryPlanet(color: string) {
  const surface = stellarCanvas(96, 96)
  const ctx = surface.getContext('2d')!
  const pixels = ctx.createImageData(96, 96)
  const tint = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16))
  const random = starRandom(281)
  const normals = []
  for (let y = 0; y < 96; y++) for (let x = 0; x < 96; x++) {
    const u = (x - 47.5) / 48, v = (y - 47.5) / 48
    if (u * u + v * v > 1) continue
    const z = Math.sqrt(1 - u * u - v * v)
    const light = Math.max(0, -.67 * u - .55 * v + .48 * z)
    const offset = (y * 96 + x) * 4
    pixels.data[offset + 3] = 255
    normals.push({ offset, longitude: Math.atan2(u, z), latitude: Math.asin(v),
      light, rim: (1 - z) ** 3 * (.16 + light * .33) })
  }
  const dust = Array.from({ length: 205 }, () => {
    const orbit = 1.28 + .94 * random()
    return { orbit, phase: random() * Math.PI * 2, rate: .97 / orbit ** 1.5,
      tilt: .27 + .07 * random(), height: (random() - .5) * .12, size: .42 + random() ** 3 * 1.15 }
  })
  return { surface, ctx, pixels, tint, normals, dust }
}

function paintLibraryPlanet(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number, seconds: number,
  planet: ReturnType<typeof makeLibraryPlanet>, color: string) {
  const { pixels, normals, tint, dust, surface } = planet
  const r = radius * .92
  for (const p of normals) {
    const lon = p.longitude - seconds * .39
    const lat = p.latitude + .054 * Math.sin(3 * lon + p.latitude * 5) + .019 * Math.sin(7 * lon - p.latitude * 9)
    const bands = .65 + .096 * Math.sin(lat * 16) + .07 * Math.sin(lat * 29 + lon) + .06 * Math.cos(lat * 48)
    const light = (.09 + p.light) * bands + p.rim
    pixels.data[p.offset] = 7 + tint[0] * light
    pixels.data[p.offset + 1] = 12 + tint[1] * light
    pixels.data[p.offset + 2] = 29 + tint[2] * light
  }
  planet.ctx.putImageData(pixels, 0, 0)
  ctx.save()
  ctx.translate(x, y)
  ctx.rotate(-.34)
  const haze = ctx.createRadialGradient(0, 0, r * .84, 0, 0, r * 2.8)
  haze.addColorStop(0, color + '34')
  haze.addColorStop(1, color + '00')
  ctx.fillStyle = haze
  ctx.fillRect(-3 * r, -3 * r, 6 * r, 6 * r)
  // Split the inclined orbit at the sky plane so the planet occludes its far side.
  for (const near of [false, true]) {
    if (near) {
      ctx.globalAlpha = 1
      ctx.drawImage(surface, -r, -r, r * 2, r * 2)
    }
    ctx.fillStyle = color
    for (const particle of dust) {
      const angle = particle.phase + seconds * particle.rate
      const depth = Math.sin(angle)
      if ((depth >= 0) !== near) continue
      ctx.globalAlpha = (near ? .48 : .26) * particle.size
      const size = particle.size * Math.min(1.35, Math.max(.75, r / 16))
      const px = Math.cos(angle) * particle.orbit * r
      const py = (depth * particle.orbit * particle.tilt + particle.height) * r
      ctx.fillRect(px - size / 2, py - size / 2, size, size)
    }
  }
  ctx.restore()
}

function paintMemoryGraph({ ctx, width, height, seconds }: StellarFrame, nodes: GraphNode[], focus: string,
  camera: GraphCamera, now: number, coreColor: string, planet: ReturnType<typeof makeLibraryPlanet>,
  extras: { hover?: string, highlights?: ReadonlySet<string>, edges?: readonly GraphEdge[] } = {}): GraphDot[] {
  const project = graphProjection(camera, width, height)
  const cx = width / 2, cy = height / 2
  const core = Math.max(8, Math.min(35, Math.min(width, height) * .036 * camera.zoom))
  const highlights = extras.highlights ?? new Set<string>()
  const hover = extras.hover ?? ''
  for (const radius of [0.52, 1.01]) {
    ctx.beginPath()
    for (let i = 0; i <= 104; i++) {
      const a = i / 104 * Math.PI * 2
      const p = project(Math.cos(a) * radius, 0, Math.sin(a) * radius)
      if (i === 0) ctx.moveTo(p.x, p.y)
      else ctx.lineTo(p.x, p.y)
    }
    ctx.strokeStyle = '#a2a9db15'
    ctx.stroke()
  }
  const dots: GraphDot[] = nodes.map(node => {
    const direction = graphDirection(node.id), radius = graphRadius(node, now)
    const point = project(direction.x * radius, direction.y * radius, direction.z * radius)
    return { ...point, node, size: (node.retained ? 3.1 : 2.35) * (1 + point.z * 0.32) }
  }).sort((a, b) => a.z - b.z)
  for (const { x, y, node } of dots) {
    const color = graphColor(node.type)
    const line = ctx.createLinearGradient(cx, cy, x, y)
    line.addColorStop(0, color + '0e')
    line.addColorStop(1, color + (focus === node.id ? 'ec' : node.released ? '24' : '64'))
    ctx.strokeStyle = line
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(x, y); ctx.stroke()
  }
  const dotsById = new Map(dots.map(dot => [dot.node.id, dot]))
  const selectedDot = dotsById.get(focus)
  const relations = selectedDot ? graphSelectedEdges(extras.edges, nodes, focus) : []
  if (selectedDot && relations.length) {
    ctx.save()
    ctx.beginPath()
    for (const edge of relations) {
      const other = dotsById.get(edge.from === focus ? edge.to : edge.from)
      if (!other) continue
      ctx.moveTo(selectedDot.x, selectedDot.y)
      ctx.lineTo(other.x, other.y)
    }
    ctx.strokeStyle = '#ffdf9bd9'
    ctx.lineWidth = 1.2
    ctx.setLineDash([5, 4])
    ctx.stroke()
    ctx.restore()
  }
  paintLibraryPlanet(ctx, cx, cy, core, seconds, planet, coreColor)
  for (const { x, y, size, node } of dots) {
    const decoration = graphNodeDecorations(node, focus, hover, highlights)
    ctx.globalAlpha = decoration.alpha
    const color = graphColor(node.type)
    const reach = size * decoration.halo
    const halo = ctx.createRadialGradient(x, y, 0, x, y, reach)
    halo.addColorStop(0, color); halo.addColorStop(.25, color + '52'); halo.addColorStop(1, color + '00')
    ctx.fillStyle = halo; ctx.fillRect(x - reach, y - reach, reach * 2, reach * 2)
    ctx.beginPath(); ctx.arc(x, y, size, 0, Math.PI * 2)
    ctx.fillStyle = color; ctx.fill()
    ctx.beginPath(); ctx.arc(x, y, size * 0.56, 0, Math.PI * 2)
    ctx.fillStyle = '#ffffffdc'; ctx.fill()
    for (const ring of decoration.rings) {
      ctx.beginPath(); ctx.arc(x, y, size + ring.radius, 0, Math.PI * 2)
      ctx.strokeStyle = ring.color
      ctx.lineWidth = ring.width
      ctx.stroke()
    }
    ctx.globalAlpha = 1
  }
  ctx.lineWidth = 1
  paintGraphLabels(ctx, dots, focus, width, height, core)
  return dots
}

/** Reserve nodes before placing captions. A leader connects a title only to its own node. */
function paintGraphLabels(ctx: CanvasRenderingContext2D, dots: GraphDot[], focus: string, width: number, height: number, core = 12) {
  const occupied = dots.map(({ x, y }) =>
    ({ left: x - 12, top: y - 12, width: 24, height: 24 }))
  occupied.push({ left: width / 2 - 3.1 * core, top: height / 2 - 1.5 * core, width: 6.2 * core, height: 3 * core })
  const priority = (dot: GraphDot) => graphLabelPriority(dot, focus)
  let remaining = width < 460 ? 4 : 9
  ctx.font = '500 12px system-ui, "Microsoft YaHei", sans-serif'
  ctx.textBaseline = 'middle'
  for (const dot of [...dots].sort((a, b) => priority(b) - priority(a))) {
    const { x, y, node } = dot
    if (!remaining || x < 0 || y < 0 || x > width || y > height) continue
    const active = node.id === focus
    const chars = Array.from(node.title), limit = width < 460 ? 7 : active ? 16 : 10
    const label = chars.slice(0, limit).join('') + (chars.length > limit ? '…' : '')
    const w = Math.ceil(ctx.measureText(label).width) + 18
    const direction = x > width / 2 ? 1 : -1
    for (const dy of [0, -30, 30, -60, 60, -90, 90]) {
      for (const side of [direction, -direction]) {
        const edge = x + side * (24 + Math.abs(dy) / 2)
        const left = edge - (side < 0 ? w : 0), top = y + dy - 12
        if (left < 9 || left + w > width - 9 || top < 12 || top + 24 > height - 12) continue
        if (occupied.some(b => left < b.left + b.width + 4 && left + w + 4 > b.left &&
            top < b.top + b.height + 4 && top + 28 > b.top)) continue
        const color = graphColor(node.type)
        const angle = Math.atan2(dy, edge - x)
        ctx.beginPath(); ctx.moveTo(x + 12 * Math.cos(angle), y + 12 * Math.sin(angle))
        ctx.lineTo(edge, top + 12); ctx.strokeStyle = color + '98'; ctx.stroke()
        ctx.beginPath(); ctx.roundRect(left, top, w, 24, 6)
        ctx.fillStyle = active ? color : '#10121ed9'; ctx.fill()
        if (active) { ctx.strokeStyle = '#ffffff99'; ctx.stroke() }
        ctx.fillStyle = active ? '#0a1a2d' : '#d8dded'
        ctx.fillText(label, left + 9, top + 12)
        dot.label = { left, top, width: w, height: 24 }
        occupied.push(dot.label)
        remaining--
        break
      }
      if (dot.label) break
    }
  }
}

function MemoryGraph({ nodes, paused, setPaused, coreColor = '#ffd39e', focus, onFocus, onOpen, itemLabel, onToggleRetention, retentionDisabled, exampleNotes, scope, highlightIds, focusRequest, edges }: SkyMotion & {
  nodes: GraphNode[], coreColor?: string, focus: string, onFocus: (id: string) => void, onOpen?: (id: string) => void, itemLabel?: string, exampleNotes?: Map<string, string>,
  onToggleRetention?: (id: string) => void, retentionDisabled?: boolean,
} & GraphExtras) {
  const planet = React.useMemo(() => makeLibraryPlanet(coreColor), [coreColor])
  const home = exampleNotes ? { ...graphHome, yaw: -0.8, zoom: 1.12 } : graphHome
  const [camera, setCamera] = React.useState(home)
  const [now] = React.useState(Date.now)
  const view = React.useRef({
    zoom: home.zoom, turn: 0, holdUntil: 0, base: home,
    focus: { seen: undefined, move: null } as GraphFocusState,
  })
  view.current.base = camera
  const canvas = React.useRef(null as HTMLCanvasElement | null)
  const drag = React.useRef(null as { id: number, x: number, y: number, moved: boolean } | null)
  const pixels = React.useRef([] as GraphDot[])
  const [hover, setHover] = React.useState('')
  const highlights = new Set(highlightIds ?? [])
  const detail = graphSelectedDetails(nodes, focus, edges)
  const selected = detail.node
  const relations = detail.relations
  const copy = graphScopeCopy(nodes, highlightIds, scope, !!exampleNotes)
  const preview = nodes.find(node => node.id === hover)
  const types = [...new Set(nodes.map(node => node.type))]

  function zoom(factor: number) {
    const current = view.current, time = performance.now()
    current.holdUntil = time + 1200
    const move = current.focus.move
    if (move) {
      const base = graphCameraAt(current.base, move, current.turn, time)
      current.focus = { seen: current.focus.seen, move: null }
      current.turn = 0
      setCamera(value => graphZoomCamera({ ...value, yaw: base.yaw, pitch: base.pitch }, factor))
      return
    }
    setCamera(value => graphZoomCamera(value, factor))
  }
  React.useEffect(() => {
    const element = canvas.current
    if (!element) return
    const sensitiveWheel = (event: WheelEvent) => {
      event.preventDefault()
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1
      if (event.deltaY) zoom(Math.exp(-Math.max(-160, Math.min(160, event.deltaY * unit)) * .00155))
    }
    element.addEventListener('wheel', sensitiveWheel, { passive: false })
    return () => element.removeEventListener('wheel', sensitiveWheel)
  }, [])
  React.useEffect(() => {
    const current = view.current
    const update = graphFocusUpdate(current.focus, focusRequest, nodes, camera, current.turn,
      performance.now(), now, paused, window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    if (!update.changed) return
    current.focus = { seen: update.seen, move: update.move }
    current.turn = update.turn
    if (update.camera) {
      current.base = update.camera
      setCamera(update.camera)
    }
  }, [focusRequest?.id, focusRequest?.nonce, nodes, paused])
  useStellarFrame(canvas, paused, frame => {
    const current = view.current, time = performance.now()
    const move = current.focus.move
    if (!frame.reduced && !paused && !hover && !drag.current && !move && time > current.holdUntil) {
      current.turn += frame.dt * .034
    }
    let frameCamera: GraphCamera
    if (move && (paused || frame.reduced)) {
      frameCamera = { ...current.base, yaw: move.to.yaw, pitch: move.to.pitch }
      current.focus = { seen: current.focus.seen, move: null }
      current.turn = 0
      current.holdUntil = time + 1800
      setCamera(value => ({ ...value, yaw: move.to.yaw, pitch: move.to.pitch }))
    } else if (move) {
      frameCamera = graphCameraAt(current.base, move, current.turn, time)
      if (time - move.started >= move.duration) {
        current.focus = { seen: current.focus.seen, move: null }
        current.turn = 0
        current.holdUntil = time + 1800
        setCamera(value => ({ ...value, yaw: move.to.yaw, pitch: move.to.pitch }))
      }
    } else {
      frameCamera = graphCameraAt(current.base, null, current.turn, time)
    }
    current.zoom = frame.reduced ? current.base.zoom : smoothGraphZoom(current.zoom, current.base.zoom, frame.dt)
    pixels.current = paintMemoryGraph(frame, nodes, focus, {
      yaw: frameCamera.yaw, pitch: frameCamera.pitch, zoom: current.zoom,
    }, now, coreColor, planet, { hover, highlights, edges })
    return current.focus.move !== null || current.zoom !== current.base.zoom
  })

  function pick(event: PointerEvent) {
    const { left, top } = canvas.current!.getBoundingClientRect()
    return graphPickDot(pixels.current, event.clientX - left, event.clientY - top)
  }
  const control = (name: string, action: () => void, props = {}) =>
    h('button', { type: 'button', onClick: action, style: timelineStyles.control, ...props }, name)
  return h('section', { 'aria-label': '三维记忆图', style: graphStyles.container },
    h('style', null, `
      .aster-atlas {display:flex;flex-direction:column;min-height:100%}
      /* Anchor the plot to the same split as the overview. Only the inspector scrolls. */
      .aster-plot {position:absolute;inset:0 var(--rail) 0 0;overflow:hidden;color:#d1e0ef}
      .aster-sky {position:absolute;inset:0;overflow:hidden}
      .aster-comet {position:absolute;pointer-events:none;opacity:0;width:96px;height:1px;left:0;top:14%;
        background:linear-gradient(90deg,transparent,#a6c5ff55 65%,#f0f6ff);transform-origin:right;
        animation:aster-trail 54s linear 5s infinite}
      .aster-comet::after {content:'';position:absolute;right:-1px;top:-1px;width:3px;height:3px;border-radius:50%;
        background:#fafcff;box-shadow:0 0 6px 1px #91bfff}
      .aster-comet:nth-of-type(2) {top:53%;left:32%;animation-delay:25s;width:62px}
      .aster-comet:nth-of-type(3) {top:5%;left:42%;animation-delay:42s;width:80px}
      @keyframes aster-trail {
        0% {transform:rotate(26deg) translateX(-80px);opacity:0}
        0.75% {opacity:.75}
        2.8% {transform:rotate(26deg) translateX(370px);opacity:0}
        100% {opacity:0}
      }
      .aster-atlas[data-paused=true] .aster-comet {animation-play-state:paused}
      @media(prefers-reduced-motion:reduce){.aster-comet {display:none}}
      .aster-atlas button:disabled {opacity:0.45}
      @container workspace (max-width:770px) {
        .aster-plot {right:0;bottom:auto;height:var(--plot-height)}
      }
    `),
    h('div', { className: 'aster-atlas', 'data-paused': paused },
    h('div', { className: 'aster-plot' },
      h('div', { style: graphStyles.stageTop }, h('strong', null, copy.stagePrefix, ' · ', nodes.length, ' 个节点'),
        h('span', null, '拖动旋转 · 滚轮缩放')),
      h('div', { className: 'aster-sky' },
      h('canvas', { ref: canvas, 'aria-hidden': true, style: { ...graphStyles.canvas, cursor: preview ? 'pointer' : 'grab' },
        onPointerDown: event => {
          if (event.button !== 0 || drag.current) return
          setHover('')
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false }
        },
        onPointerMove: event => {
          const start = drag.current
          if (!start) return setHover(pick(event)?.node.id ?? '')
          if (start.id !== event.pointerId) return
          const dx = event.clientX - start.x, dy = event.clientY - start.y
          if (!start.moved && Math.hypot(dx, dy) < 4) return
          drag.current = { id: start.id, x: event.clientX, y: event.clientY, moved: true }
          const current = view.current
          if (current.focus.move) {
            const base = graphCameraAt(current.base, current.focus.move, current.turn, performance.now())
            current.focus = { seen: current.focus.seen, move: null }
            current.turn = 0
            setCamera(value => graphDragCamera({ ...value, yaw: base.yaw, pitch: base.pitch }, dx, dy))
          } else {
            setCamera(value => graphDragCamera(value, dx, dy))
          }
        },
        onPointerUp: event => {
          if (drag.current?.id !== event.pointerId) return
          view.current.holdUntil = performance.now() + 1800
          if (!drag.current.moved) onFocus(pick(event)?.node.id ?? '')
          drag.current = null
        },
        onPointerLeave: () => setHover(''),
        onLostPointerCapture: event => { if (drag.current?.id === event.pointerId) drag.current = null },
      }),
      [1, 2, 3].map(key => h('i', { key, className: 'aster-comet', 'aria-hidden': true }))),
      preview && h('div', { style: graphStyles.tooltip }, preview.title),
      h('div', { style: graphStyles.legend }, types.map(type => h('span', { key: type, style: graphStyles.legendItem },
        h('i', { style: { ...graphStyles.swatch, background: graphColor(type) } }), graphType(type))),
      nodes.some(node => node.retained) && h('span', { style: graphStyles.legendItem },
        h('i', { style: { ...graphStyles.swatch, border: '1px solid #ffdf8f' } }), '已标记保留'))),
    h('div', { style: graphStyles.selection },
      nodes.length > 0 && h('label', { style: { ...timelineStyles.searchLabel, color: 'var(--dsw-alias-label-secondary,#50677f)' } }, '选择节点',
        h('select', { value: selected?.id ?? '', style: { ...timelineStyles.control, width: '100%', minWidth: 0 },
          onChange: event => onFocus(event.target.value) },
        h('option', { value: '' }, copy.selectPlaceholder), nodes.map(node => h('option', { key: node.id, value: node.id }, node.title)))),
      !nodes.length && h('div', { role: 'status' },
        h('strong', { style: graphStyles.title }, '暂无星点'),
        h('p', { style: graphStyles.note }, copy.emptyNote)),
      !selected && nodes.length > 0 && h('div', null,
        h('strong', { style: graphStyles.title }, copy.overviewTitle),
        h('p', { style: graphStyles.note }, copy.overviewNote),
        h('p', { style: graphStyles.note }, '点击节点或标题查看使用记录，也可以从上方列表选择。')),
      selected && h('div', { 'aria-live': 'polite' },
        h('div', { style: { ...graphStyles.legendItem, color: 'var(--dsw-alias-label-secondary,#516278)', fontSize: 12 } },
          h('i', { style: { ...graphStyles.swatch, background: graphColor(selected.type) } }), graphType(selected.type),
          selected.released ? ' · 已退出使用' : '', selected.retained ? ' · 已标记保留' : '',
          highlights.has(selected.id) ? ' · 命中搜索' : ''),
        h('h3', { style: graphStyles.title }, selected.title),
        exampleNotes && h('p', { style: graphStyles.note }, exampleNotes.get(selected.id)),
        selected.activity ? h(React.Fragment, null,
          h('p', { style: graphStyles.note }, '近 30 天活跃 ', h('strong', { style: { fontSize: 20, color: 'var(--dsw-alias-label-primary,#14746c)' } },
            selected.activity.active_days_30d), ' 天'),
          h('div', { 'aria-hidden': true, style: { height: 5, background: 'var(--dsw-alias-interactive-bg-hover,#e2eaf0)', borderRadius: 5 } },
            h('div', { style: { background: 'var(--dsw-alias-state-business-primary,#5286ed)', width: selected.activity.active_days_30d / 30 * 100 + '%', height: '100%', borderRadius: 5 } })),
          h('p', { style: graphStyles.note }, 'Agent 最近读取', h('br'), timeFormat.format(new Date(selected.activity.last_used_at))))
          : h('p', { style: graphStyles.note }, '无使用记录', h('br'), '记录日期 ',
            Number.isFinite(Date.parse(selected.date)) ? timeFormat.format(new Date(selected.date)) : '未知')),
        relations.length > 0 && h('div', { style: graphStyles.relations, 'aria-label': '关系说明' },
          h('strong', { style: { ...graphStyles.note, display: 'block', margin: 0 } }, '关系说明'),
          h('ul', { style: graphStyles.relationList }, relations.map(relation =>
            h('li', { key: relation.id, style: { ...graphStyles.note, margin: '3px 0' } },
              relation.title, '：', relation.label)))),
      selected && h('div', { style: graphStyles.controls },
        onOpen && itemLabel && control(itemLabel, () => onOpen(selected.id), { style: { ...timelineStyles.control, background: 'var(--dsw-alias-button-primary-fill,#212226)', color: 'var(--dsw-alias-label-primary-foreground,#fff)' } }),
        onToggleRetention && control(selected.retained ? '取消保留' : '标记保留', () => onToggleRetention(selected.id),
          { disabled: retentionDisabled })),
      h('div', { style: { marginTop: 'auto', borderTop: '1px solid var(--dsw-alias-border-l3,#dae5eb)' } },
        h('p', { style: graphStyles.note }, '越靠中心越活跃。保留标记优先靠近中心，无使用记录时参考记录日期。'),
        h('div', { style: graphStyles.controls },
          control('缩小', () => zoom(1 / 1.2), { disabled: camera.zoom <= 0.65 }),
          control('放大', () => zoom(1.2), { disabled: camera.zoom >= 2.25 }),
          control('复位视角', () => {
            view.current.turn = 0
            view.current.focus = { seen: view.current.focus.seen, move: null }
            view.current.holdUntil = performance.now() + 1400
            setCamera({ ...home })
          }),
          control(paused ? '继续动画' : '暂停动画', () => setPaused(!paused)))))))
}

const graphStyles = {
  container: { minWidth: 0 },
  canvas: { position: 'absolute', inset: 0, width: '100%', height: '100%', touchAction: 'none' },
  stageTop: { position: 'absolute', zIndex: 1, top: 12, left: 18, right: 136, display: 'flex', flexDirection: 'column', gap: 2,
    justifyContent: 'space-between', flexWrap: 'wrap', pointerEvents: 'none', fontSize: 12 },
  legend: { position: 'absolute', left: 18, right: 16, bottom: 14, display: 'flex', flexWrap: 'wrap',
    gap: '5px 16px', pointerEvents: 'none', fontSize: 12 },
  tooltip: { position: 'absolute', left: 10, right: 134, zIndex: 1, top: 12, padding: 6, textAlign: 'center', background: '#090a12',
    color: '#fff', pointerEvents: 'none', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  legendItem: { display: 'inline-flex', alignItems: 'center', gap: 5, overflowWrap: 'anywhere' },
  swatch: { display: 'inline-block', width: 8, height: 8, borderRadius: '50%', flexShrink: 0 },
  controls: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  title: { display: 'block', fontSize: 17, fontWeight: 650, lineHeight: 1.55, margin: '6px 0', overflowWrap: 'anywhere' },
  note: { margin: '10px 0', lineHeight: 1.7, fontSize: 12, color: 'var(--dsw-alias-label-secondary,#51677d)' },
  relations: { margin: '10px 0 0', padding: '10px 12px', border: '1px solid var(--dsw-alias-border-l3,#dae5eb)', borderRadius: 8 },
  relationList: { margin: '4px 0 0', paddingLeft: 18 },
  selection: { display: 'flex', flex: 1, flexDirection: 'column', minWidth: 0, padding: 18, gap: 12 },
}

// This local constellation has no library ID, API client or event-detail action.
function exampleConstellation(now: number) {
  const examples: [string, string, number, number, string][] = [
    ['项目记忆隔离', 'architecture', 1, 19, '每个工程单独归档。跨项目检索需要手动选库。'],
    ['双层文档检索', 'work', 2, 16, '先定位文档，再按段落阅读。回答时附上页码或行号。'],
    ['断线重连', 'debug', 45, 0, '从休眠恢复后重新检查本地服务，避免显示旧状态。'],
    ['切分长篇笔记', 'work', 41, 0, '把长笔记按章节切分，保留每节的标题和相邻上下文。'],
    ['周末观星', 'chat', 138, 0, '计划去郊外看流星雨，出发前先查月相和云量。'],
    ['向量索引重建', 'refactor', 31, 0, '将索引重建移到后台，前台仍可使用关键词查询。'],
    ['工作区迁移', 'work', 18, 2, '迁移本地工作区时一并检查相对路径和库绑定。'],
    ['缓存失效', 'debug', 7, 6, '文档替换后按版本使旧缓存失效。'],
    ['个人画像', 'architecture', 2, 14, '个人画像独立保存。只有确认过的偏好才允许进入长期记忆。'],
    ['读书清单', 'chat', 90, 0, '下个月读一本天文摄影入门和一本科普随笔。'],
    ['导出时间线', 'work', 9, 5, '支持按日期范围导出时间线，保留事件标题和来源。'],
    ['拆分数据层', 'refactor', 85, 0, '将访问数据库的代码与请求处理分开，便于测试。'],
    ['星图布局', 'work', 4, 11, '对连续编号打散分布，给中心和标签留白。'],
    ['夜间主题', 'work', 6, 4, '统一跟随宿主主题，降低夜间大面积亮色。'],
    ['并发写入', 'debug', 48, 0, '为同一轮归档增加幂等检查，避免产生重复记录。'],
    ['插件边界', 'architecture', 37, 0, '桌面插件提供本地面板，服务通过宿主接口访问。'],
    ['咖啡手记', 'chat', 62, 0, '记录两种浅烘焙豆的萃取时间和口感差异。'],
    ['模糊搜索', 'work', 5, 8, '为原文保存检索别名，命中后可以回查对应轮次。'],
    ['分页漏项', 'debug', 34, 0, '在相同时间戳下增加稳定的第二排序键。'],
    ['统一来源引用', 'refactor', 16, 2, '把文档版本、片段和页码集中到一个引用格式中。'],
    ['登山路线', 'chat', 105, 0, '备选两条观景路线，一条沿山脊，另一条穿过竹林。'],
    ['权限设计', 'architecture', 8, 7, '手动选库只对当前一次查询生效。'],
    ['扫描件导入', 'work', 27, 1, '先提取可读文本，单独处理没有文字层的页面。'],
    ['崩溃恢复', 'debug', 57, 0, '重启后检查上一轮操作，避免重复提交。'],
  ]
  const notes = new Map<string, string>()
  const nodes = examples.map(([title, type, age, days, note], i) => {
    const id = 'sample-' + i
    const date = new Date(now - age * graphDay).toISOString()
    notes.set(id, note)
    return { id, title, type, retained: i < 2, released: false, date,
      activity: days ? { last_used_at: date, active_days_30d: days } : undefined }
  })
  return { nodes, notes }
}

function ExampleAtlas(motion: SkyMotion) {
  const [{ nodes, notes }, setData] = React.useState(() => exampleConstellation(Date.now()))
  const [focus, setFocus] = React.useState(nodes[0].id)
  return h(React.Fragment, null,
    h('header', { className: 'aster-feed-head' },
      h('h2', null, '示例星图'),
      h('span', { style: timelineStyles.rowMeta }, '仅供演示，改动不会保存')),
    h(MemoryGraph, { ...motion, nodes, focus, onFocus: setFocus, exampleNotes: notes,
      onToggleRetention: id => setData({ notes, nodes: nodes.map(node => node.id === id
        ? { ...node, retained: !node.retained } : node) }) }))
}
