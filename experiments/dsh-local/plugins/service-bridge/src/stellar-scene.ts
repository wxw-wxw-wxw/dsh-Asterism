// Shared sky for the library overview and single-library graphs. The static star
// field and the lensed disk are rasterized once, not at animation frame rate.
function starRandom(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0
    return (seed >>> 0) / 4294967296
  }
}

function stellarCanvas(width: number, height: number) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
}

function makeStarField(width: number, height: number) {
  const surface = stellarCanvas(width, height)
  const ctx = surface.getContext('2d')!
  const random = starRandom(32517)
  const glow = ctx.createRadialGradient(width * .47, height * .45, 0, width / 2, height / 2, Math.max(width, height) * .65)
  glow.addColorStop(0, '#171826')
  glow.addColorStop(.48, '#0d101e')
  glow.addColorStop(1, '#06070e')
  ctx.fillStyle = glow
  ctx.fillRect(0, 0, width, height)
  // Faint, irregular dust clouds break up the uniform star field. These are
  // cached with the sky and cannot intercept interaction with a real node.
  ctx.save()
  ctx.globalCompositeOperation = 'lighter'
  for (let i = 0; i < 115; i++) {
    const t = random()
    const x = t * width
    const y = height * (.73 - .45 * t + .12 * Math.sin(t * 7) + (random() - .5) * .37)
    const r = width * (.018 + .12 * random())
    const haze = ctx.createRadialGradient(x, y, 0, x, y, r)
    haze.addColorStop(0, i % 2 ? '#4764a00b' : '#985b9308')
    haze.addColorStop(1, '#47349100')
    ctx.fillStyle = haze
    ctx.fillRect(x - r, y - r, r * 2, r * 2)
  }
  ctx.fillStyle = '#c1ddff'
  for (let i = 0; i < width * height / 125; i++) {
    const t = random()
    const y = height * (.73 - .45 * t + .12 * Math.sin(t * 7) + (random() + random() - 1) * .24)
    ctx.globalAlpha = random() * .28
    ctx.fillRect(t * width, y, .85, .85)
  }
  ctx.restore()
  const stars = []
  for (let i = 0; i < width * height / 260; i++) {
    const x = random() * width, y = random() * height, size = random() * .9 + .35
    ctx.fillStyle = i % 37 ? (i % 4 ? '#adc2ee45' : '#d6c3fc66') : '#d6e0ffac'
    ctx.fillRect(x, y, size, size)
    if (i % 22 === 0) stars.push({ x, y, period: 5 + random() * 11, phase: random() })
  }
  return { surface, stars }
}

function paintSky(ctx: CanvasRenderingContext2D, field: ReturnType<typeof makeStarField>, seconds: number) {
  ctx.drawImage(field.surface, 0, 0)
  for (const star of field.stars) {
    const cycle = (seconds / star.period + star.phase) % 1
    if (cycle > .15) continue
    const strength = Math.sin(cycle * Math.PI / .15) ** 2
    ctx.globalAlpha = strength * .8
    ctx.fillStyle = '#d0e0ff'
    ctx.fillRect(star.x, star.y, 1.5, 1.5)
    ctx.globalAlpha *= .53
    ctx.fillRect(star.x - 2 * strength, star.y + .4, 1 + 4 * strength, .6)
    ctx.fillRect(star.x + .4, star.y - 3 * strength, .6, 1 + 6 * strength)
  }
  ctx.globalAlpha = 1
}

// Rear disk light bends over the shadow. The lower image is compressed,
// while the near edge crosses the equator almost edge-on.
function lensBand(ctx: CanvasRenderingContext2D, r: number, side: number) {
  ctx.beginPath()
  ctx.moveTo(-3.7, 0)
  ctx.bezierCurveTo(-1.48 * r, -.10 * side, -1.28 * r, -.055 * side, -r * .91, -.52 * r * side)
  ctx.bezierCurveTo(-r * .50, -1.34 * r * side, r * .50, -1.34 * r * side, r * .91, -.52 * r * side)
  ctx.bezierCurveTo(1.28 * r, -.055 * side, 1.48 * r, -.10 * side, 3.7, 0)
}

function makeLensedDisk() {
  const image = stellarCanvas(800, 400)
  const ctx = image.getContext('2d')!
  const random = starRandom(923)
  ctx.translate(400, 200)
  ctx.scale(100, 100)
  const glow = ctx.createRadialGradient(0, 0, .78, 0, 0, 1.96)
  glow.addColorStop(0, '#ffdeb5')
  glow.addColorStop(.45, '#d2633e66')
  glow.addColorStop(1, '#b93a1600')
  ctx.fillStyle = glow
  ctx.fillRect(-2, -2, 4, 4)
  for (const side of [1, -.86]) {
    for (let i = 0; i < 200; i++) {
      const t = random()
      const heat = 1 - t
      lensBand(ctx, .90 + .57 * t, side)
      ctx.strokeStyle = `rgba(255,${139 + 110 * heat},${112 + 112 * heat},${(.1 + random() * .76) * heat})`
      ctx.lineWidth = .004 + random() * .036
      ctx.stroke()
    }
  }
  ctx.beginPath()
  ctx.ellipse(0, -.06, .987, .985, 0, 0, Math.PI * 2)
  ctx.fillStyle = '#030408'
  ctx.fill()
  ctx.strokeStyle = '#ffebcb'
  ctx.lineWidth = .025
  ctx.stroke()
  ctx.beginPath()
  ctx.ellipse(.14, -.052, .84, .91, 0, 0, Math.PI * 2)
  ctx.strokeStyle = '#ffded2bb'
  ctx.lineWidth = .014
  ctx.stroke()

  const edge = ctx.createLinearGradient(-3.68, 0, 3.68, 0)
  for (const [p, color] of [[0, '#ff784300'], [.21, '#ffb28186'], [.41, '#fff4d9'],
    [.65, '#ffffed'], [.81, '#ffaf7c99'], [1, '#ff785000']] as const) edge.addColorStop(p, color)
  ctx.strokeStyle = edge
  for (let i = 0; i < 110; i++) {
    const y = random() - .5
    ctx.globalAlpha = .1 + .86 * (1 - Math.abs(y) * 2) ** 3
    ctx.beginPath()
    ctx.moveTo(-3.7, y * .14)
    ctx.bezierCurveTo(-2.4, y * .42, -1.7, y * .08, 0, .047 + y * .11)
    ctx.bezierCurveTo(1.5, y * .08, 2.7, y * .35, 3.7, y * .08)
    ctx.lineWidth = .006 + random() * .018
    ctx.stroke()
  }
  // Fade the two wings continuously into the sky, including their curved edges.
  const fade = ctx.createLinearGradient(-3.7, 0, 3.7, 0)
  for (const [p, color] of [[0, '#0000'], [.1, '#0002'], [.24, '#0009'], [.35, '#000'],
    [.65, '#000'], [.76, '#0009'], [.9, '#0002'], [1, '#0000']] as const) fade.addColorStop(p, color)
  ctx.globalCompositeOperation = 'destination-in'
  ctx.globalAlpha = 1
  ctx.fillStyle = fade
  ctx.fillRect(-4, -2, 8, 4)
  return image
}

// Orbital debris is procedural and stable across frames. Inner material travels
// faster. The far side is hidden by the shadow, the near side crosses the disk.
const diskDust = (() => {
  const random = starRandom(5099)
  return Array.from({ length: 1350 }, (_, i) => {
    const radius = 1.04 + random() ** 1.75 * 2.95
    return { radius, angle: random() * Math.PI * 2, speed: 1.62 / Math.pow(radius, 1.5),
      height: (random() + random() - 1) * (i % 4 ? .095 : .32), size: .007 + random() ** 3 * .021,
      phase: random() * Math.PI * 2 }
  })
})()

function paintAccretionFlow(ctx: CanvasRenderingContext2D, seconds: number, radius: number) {
  ctx.save()
  ctx.globalCompositeOperation = 'lighter'
  // Layered arcs around the photon ring, with a travelling concentration of light.
  const hot = seconds * .7
  ctx.lineCap = 'round'
  for (let i = 0; i < 32; i++) {
    const r = 1.008 + (i * .618 % 1) * .395
    const a = (seconds * 1.12 / r ** 1.5 + i * 2.42)
    ctx.beginPath()
    ctx.ellipse(0, -.059, r, r * .985, 0, a, a + .15 + i % 5 * .105)
    ctx.strokeStyle = i % 3 ? '#ffe5bd' : '#ff9662'
    ctx.globalAlpha = .14 + .13 * Math.sin(hot - a + i * .4)
    ctx.lineWidth = .008 + i % 4 * .008
    ctx.stroke()
  }
  // A broad luminous arc and finer trailing filaments trace the rotating plasma.
  for (let i = 0; i < 24; i++) {
    const angle = hot - i * .05
    ctx.globalAlpha = .42 * (1 - i / 24)
    ctx.strokeStyle = '#ffba87'
    ctx.beginPath()
    ctx.ellipse(0, -.06, 1.041, 1.04, 0, angle, angle + .058)
    ctx.lineWidth = .057
    ctx.stroke()
  }
  ctx.fillStyle = '#ffc792'
  const budget = radius > 35 ? diskDust.length : 460
  for (let i = 0; i < budget; i++) {
    const p = diskDust[i]
    const a = p.angle + seconds * p.speed
    const depth = Math.sin(a)
    const x = p.radius * Math.cos(a)
    const y = p.radius * (.082 * depth + p.height * (.8 + .2 * Math.sin(a + p.phase)))
    if (depth < 0 && x * x + (y + .06) ** 2 < 1) continue
    const size = Math.max(.55 / radius, p.size)
    ctx.globalAlpha = (.48 + .31 * Math.sin(a * 3 + p.phase)) * (1 - (p.radius - 1) / 3.2)
    ctx.fillRect(x, y, size, size)
  }
  ctx.restore()
}

let lensedDisk: HTMLCanvasElement | undefined
function paintBlackHole(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, seconds: number) {
  ctx.save()
  ctx.translate(x, y)
  ctx.rotate(-.08 + .118 * Math.sin(seconds * .21))
  ctx.scale(1, 1 + .025 * Math.sin(seconds * .22 + 1.2))
  ctx.scale(r, r)
  ctx.drawImage(lensedDisk ??= makeLensedDisk(), -4, -2, 8, 4)
  paintAccretionFlow(ctx, seconds, r)
  // Near-side light streams follow the horizontal disk, including two softer
  // lanes offset from its brightest edge. Smooth profiles avoid discrete dashes.
  ctx.globalCompositeOperation = 'lighter'
  for (let i = 0; i < 9; i++) {
    const a = seconds * (.62 + .056 * i) + 2.4 * i
    const offset = 2.8 * Math.cos(a)
    const y = Math.sin(a) * (.035 + i * .006)
    const band = ctx.createLinearGradient(offset - .8, 0, offset + .8, 0)
    band.addColorStop(0, '#ffc68000')
    band.addColorStop(.5, i % 3 ? '#ffbb7966' : '#fff3c9a8')
    band.addColorStop(1, '#ffc68000')
    ctx.globalAlpha = .2 + .8 * Math.abs(Math.sin(a))
    ctx.fillStyle = band
    ctx.fillRect(-3.5, y, 7, .018 + i % 3 * .014)
  }
  ctx.restore()
}

type StellarFrame = {
  ctx: CanvasRenderingContext2D, width: number, height: number, seconds: number, dt: number, reduced: boolean,
}

// A single clock per mounted canvas. No React renders for idle animation.
// Repaint on input/resize even with reduced motion or animation paused.
function useStellarFrame(canvas, paused: boolean, draw: (frame: StellarFrame) => boolean, backdrop = false) {
  const scene = React.useRef({ paused, draw })
  const wake = React.useRef(null)
  React.useLayoutEffect(() => {
    scene.current = { paused, draw }
    wake.current?.()
  })
  React.useEffect(() => {
    const element = canvas.current
    const ctx = element?.getContext('2d')
    if (!ctx) return
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let frame = 0, last = 0, seconds = 0, busy = false, dirty = true
    let field: ReturnType<typeof makeStarField> | undefined
    let width = 0, height = 0
    function schedule() {
      if (!frame && !document.hidden && width && height) frame = requestAnimationFrame(render)
    }
    function refresh() {
      dirty = true
      if (document.hidden) {
        cancelAnimationFrame(frame)
        frame = last = 0
      } else schedule()
    }
    function render(time: number) {
      frame = 0
      if (!width || !height || document.hidden) return
      if (!dirty && !busy && time - last < 32) return schedule()
      const dt = last ? Math.min(.064, (time - last) / 1000) : 1 / 60
      last = time
      dirty = false
      const moving = !motion.matches && !scene.current.paused
      if (moving) seconds += dt
      const ratio = Math.min(2, window.devicePixelRatio || 1)
      if (element.width !== Math.round(width * ratio) || element.height !== Math.round(height * ratio)) {
        element.width = Math.round(width * ratio)
        element.height = Math.round(height * ratio)
      }
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
      if (backdrop) {
        field ??= makeStarField(width, height)
        paintSky(ctx, field, seconds)
      } else ctx.clearRect(0, 0, width, height)
      busy = scene.current.draw({ ctx, width, height, seconds, dt, reduced: motion.matches })
      if (moving || busy) schedule()
      else last = 0
    }
    const observer = new ResizeObserver(([entry]) => {
      width = Math.round(entry.contentRect.width)
      height = Math.round(entry.contentRect.height)
      field = undefined
      refresh()
    })
    observer.observe(element)
    wake.current = refresh
    document.addEventListener('visibilitychange', refresh)
    motion.addEventListener('change', refresh)
    return () => {
      wake.current = null
      cancelAnimationFrame(frame)
      observer.disconnect()
      document.removeEventListener('visibilitychange', refresh)
      motion.removeEventListener('change', refresh)
    }
  }, [])
}

/** One decorative spiral per catalog entry. Its dust never represents a memory count. */
function makeSpiral(color: string, index: number) {
  const image = stellarCanvas(260, 260)
  const ctx = image.getContext('2d')!
  const random = starRandom(128 + index * 771)
  const arms = 2 + index % 3
  const offset = 2.4 * index
  const tilt = .85 * Math.sin(offset + .7)
  const flattening = .52 + .42 * random()
  const speed = (.12 + .135 * random()) * (index % 3 ? 1 : -1)
  ctx.translate(130, 130)
  const light = ctx.createRadialGradient(0, 0, 0, 0, 0, 122)
  light.addColorStop(0, '#fff9eb')
  light.addColorStop(.08, color + 'c8')
  light.addColorStop(.36, color + '28')
  light.addColorStop(1, color + '00')
  ctx.fillStyle = light
  ctx.fillRect(-130, -130, 260, 260)
  ctx.globalCompositeOperation = 'lighter'
  for (let i = 0; i < 5600; i++) {
    const radius = random() ** .78
    const phase = i % arms * Math.PI * 2 / arms - radius * (3.5 + .32 * index) + (random() + random() - 1) * (i % 4 ? .55 : 2.4)
    const r = radius * 116 + (random() - .5) * 5
    const size = random() * 1.7 + .48
    ctx.globalAlpha = (1 - radius ** 2) * (.23 + random() * .63)
    ctx.fillStyle = i % 7 ? color : '#fff9ee'
    ctx.fillRect(r * Math.cos(phase), r * Math.sin(phase), size, size)
  }
  const particles = Array.from({ length: 164 }, () => {
    const r = 12 + random() * 121
    return { r, angle: random() * Math.PI * 2, size: 1.2 + random() * 2.7, speed: speed * 1.4 / (r / 48) }
  })
  return { image, particles, color, tilt, flattening, speed, offset }
}

// Library planets sit on a real spherical shell, like the in-library event star
// chart, with a uniform radius and a slow spin.
const librarySpherePitch = .38
const librarySpherePerspective = .12
const librarySphereSpinSpeed = .05

function librarySize(width: number, height: number) {
  return width < 510 || height < 460 ? 'compact' : width >= 820 && height >= 600 ? 'large' : 'regular'
}

function libraryLabelMetrics(width: number, size: string) {
  const compact = size === 'compact', roomy = size === 'large'
  return {
    buttonWidth: compact ? 56 : roomy ? 84 : 70,
    buttonHeight: compact ? 32 : roomy ? 48 : 40,
    labelWidth: compact ? 96 : roomy ? 124 : 112,
    labelHeight: compact ? 16 : 33,
    labelGap: 2,
  }
}

function libraryCoreRadius(width: number, height: number) {
  const compact = width < 510 || height < 460
  const roomy = width >= 820 && height >= 600
  // Half of the previous center: the small black hole leaves the orbit room.
  return Math.max(7, Math.min(width, height) * (compact ? .032 : roomy ? .0525 : .0425))
}

function librarySphereSpin(seconds: number) {
  return seconds * librarySphereSpinSpeed
}

function libraryOrbitGeometry(width: number, height: number) {
  const size = librarySize(width, height)
  const metrics = libraryLabelMetrics(width, size)
  const compact = size === 'compact', roomy = size === 'large'
  const cx = width / 2, cy = height / 2
  const side = compact ? 68 : roomy ? 82 : 76
  const footer = compact ? 34 : roomy ? 42 : 38
  const labelBottom = metrics.buttonHeight / 2 + metrics.labelGap + metrics.labelHeight
  const bottom = height - labelBottom - footer - 1
  const horizontal = Math.max(1, width / 2 - side)
  const vertical = Math.max(1, Math.min(cy - 56, bottom - cy))
  return { cx, cy, r: Math.max(1, Math.min(horizontal, vertical) / 1.01) }
}

function librarySpherePoint(x: number, y: number, z: number,
  frame: ReturnType<typeof libraryOrbitGeometry>, spin: number) {
  const cosSpin = Math.cos(spin), sinSpin = Math.sin(spin)
  const cosPitch = Math.cos(librarySpherePitch), sinPitch = Math.sin(librarySpherePitch)
  const side = x * cosSpin + z * sinSpin
  const depth = z * cosSpin - x * sinSpin
  const vertical = y * cosPitch - depth * sinPitch
  const forward = y * sinPitch + depth * cosPitch
  const perspective = 1 + forward * librarySpherePerspective
  return {
    x: frame.cx + side * frame.r * perspective,
    y: frame.cy - vertical * frame.r * perspective,
    depth: forward,
  }
}

function libraryPageCapacity(size: string) {
  return size === 'large' ? 15 : size === 'compact' ? 10 : 12
}

function libraryGalaxySize(size: string, count: number) {
  const base = size === 'compact' ? 50 : size === 'large' ? 96 : 72
  // Keep 12-node pages at full size; very dense 15-node pages tighten slightly.
  return base * Math.min(1, Math.sqrt(12 / Math.max(12, count)))
}

function orbitPosition(index: number, count: number, width: number, height: number, seconds: number) {
  const frame = libraryOrbitGeometry(width, height)
  const total = Math.max(1, count)
  const latitude = 1 - 2 * (index + .5) / total
  const shell = Math.sqrt(Math.max(0, 1 - latitude * latitude))
  const theta = index * 2.39996
  const point = librarySpherePoint(Math.cos(theta) * shell, latitude, Math.sin(theta) * shell,
    frame, librarySphereSpin(seconds))
  return {
    ...point,
    scale: 1 + point.depth * .22,
    alpha: .64 + .36 * (point.depth + 1) / 2,
  }
}

function libraryLabelBoxes(points: readonly { id: string, x: number, y: number, depth: number }[],
  width: number, size: string) {
  const metrics = libraryLabelMetrics(width, size)
  const labelTop = metrics.buttonHeight / 2 + metrics.labelGap
  return points.map(point => ({
    id: point.id, depth: point.depth,
    left: point.x - metrics.labelWidth / 2,
    right: point.x + metrics.labelWidth / 2,
    top: point.y + labelTop,
    bottom: point.y + labelTop + metrics.labelHeight,
  }))
}

/** Show as many captions as fit; selected, hovered and keyboard-focused nodes always win. */
function libraryLabelVisibility(points: readonly { id: string, x: number, y: number, depth: number }[],
  width: number, height: number, size: string, selected = '', hovered = '', focused = '') {
  const boxes = libraryLabelBoxes(points, width, size)
  const forced = new Set([selected, hovered, focused])
  const taken: { left: number, right: number, top: number, bottom: number }[] = []
  const visible = new Set<string>()
  for (const box of boxes) {
    if (!forced.has(box.id)) continue
    visible.add(box.id)
    taken.push(box)
  }
  const core = libraryCoreRadius(width, height)
  const extraX = size === 'compact' ? 30 : size === 'large' ? 40 : 36
  const extraY = size === 'compact' ? 8 : size === 'large' ? 14 : 12
  taken.push({ left: width / 2 - core - extraX, right: width / 2 + core + extraX,
    top: height / 2 - core - extraY, bottom: height / 2 + core + extraY })
  for (const box of boxes.filter(box => !visible.has(box.id)).sort((a, b) => b.depth - a.depth)) {
    if (box.left < 0 || box.right > width || box.top < 0 || box.bottom > height) continue
    if (taken.some(other => box.left < other.right && box.right > other.left &&
      box.top < other.bottom && box.bottom > other.top)) continue
    visible.add(box.id)
    taken.push(box)
  }
  return visible
}

function paintSpiral(ctx: CanvasRenderingContext2D, spiral: ReturnType<typeof makeSpiral>, seconds: number,
  x: number, y: number, size: number, alpha = 1) {
  const { image, tilt, flattening, speed, offset, particles, color } = spiral
  const rotation = seconds * speed + offset
  ctx.save()
  ctx.translate(x, y)
  ctx.rotate(tilt + .075 * Math.sin(seconds * .085 + offset))
  ctx.scale(size / 260, size / 260 * flattening)
  ctx.rotate(rotation)
  ctx.globalAlpha = alpha
  ctx.drawImage(image, -130, -130)
  // Material travels relative to the spiral pattern instead of spinning as a rigid image.
  ctx.globalCompositeOperation = 'lighter'
  ctx.fillStyle = color
  for (const star of particles) {
    const angle = star.angle + seconds * star.speed
    const pulse = .58 + .39 * Math.cos(seconds * 1.7 + star.angle * 15)
    ctx.globalAlpha = alpha * pulse * (1 - star.r / 162)
    ctx.fillRect(star.r * Math.cos(angle), star.r * Math.sin(angle), star.size, star.size)
  }
  ctx.restore()
}

// One uninterrupted background spans both panes, independent of the view or divider.
function WorkspaceSky({ paused }: { paused: boolean }) {
  const canvas = React.useRef(null)
  useStellarFrame(canvas, paused, () => false, true)
  return h('canvas', { className: 'aster-backdrop', ref: canvas, 'aria-hidden': true })
}

type SkyMotion = { paused: boolean, setPaused: (paused: boolean) => void }
const galaxyColors = ['#ffae8c', '#96baff', '#9aefd1', '#d8b8ff', '#ffbbdc', '#ffdf98']
type GalaxyJump = { id: string, x: number, y: number, color: string, returning?: boolean }

// The focal point starts on the clicked galaxy. Swap views under the opaque
// part of the flight so the destination can paint before the trails fade.
function jumpFrame(t: number, jump: GalaxyJump) {
  const progress = Math.max(0, Math.min(1, t))
  const approach = Math.min(1, progress / .58)
  const remaining = (1 - approach) ** 3
  return {
    x: .5 + (jump.x - .5) * remaining, y: .5 + (jump.y - .5) * remaining,
    opacity: Math.min(1, progress / .21, (1 - progress) / .32),
    speed: Math.sin(progress * Math.PI) ** 2,
  }
}

function GalaxyTransit({ jump, arrive, finish }: { jump: GalaxyJump, arrive: () => void, finish: () => void }) {
  const canvas = React.useRef(null)
  const callbacks = React.useRef({ arrive, finish })
  React.useLayoutEffect(() => { callbacks.current = { arrive, finish } })
  React.useLayoutEffect(() => {
    const element = canvas.current as HTMLCanvasElement
    const ctx = element.getContext('2d')
    if (!ctx || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      callbacks.current.arrive()
      callbacks.current.finish()
      return
    }
    const random = starRandom(1204)
    const stars = Array.from({ length: 530 }, () => {
      const angle = random() * Math.PI * 2
      return { dx: Math.cos(angle), dy: Math.sin(angle), depth: random(), size: random(), rate: .5 + random() }
    })
    const started = performance.now()
    let frame = 0, arrived = false
    function draw(time: number) {
      const t = Math.min(1, (time - started) / 920)
      if (!arrived && t >= .54) { arrived = true; callbacks.current.arrive() }
      if (t >= 1) { callbacks.current.finish(); return }
      const { x, y, speed, opacity } = jumpFrame(t, jump)
      const w = element.clientWidth, h = element.clientHeight
      const scale = Math.min(2, window.devicePixelRatio || 1)
      if (element.width !== Math.round(w * scale) || element.height !== Math.round(h * scale)) {
        element.width = Math.round(w * scale)
        element.height = Math.round(h * scale)
      }
      element.style.opacity = String(opacity)
      ctx!.setTransform(scale, 0, 0, scale, 0, 0)
      ctx!.fillStyle = '#060919'
      ctx!.fillRect(0, 0, w, h)
      ctx!.translate(w * x, h * y)
      const radius = Math.max(1, Math.hypot(w, h) * .6)
      const glow = ctx!.createRadialGradient(0, 0, 0, 0, 0, radius * (.08 + speed * .58))
      glow.addColorStop(0, '#fff')
      glow.addColorStop(.04, jump.color)
      glow.addColorStop(.24, jump.color + '40')
      glow.addColorStop(1, '#2844b000')
      ctx!.fillStyle = glow
      ctx!.fillRect(-2 * radius, -2 * radius, 4 * radius, 4 * radius)
      // Project successive points along each ray. Stars accelerate as they pass the camera.
      const travel = t - Math.sin(t * 2 * Math.PI) / (2 * Math.PI)
      for (const star of stars) {
        const z = (star.depth + travel * star.rate) % 1
        const r = radius * z ** 3
        ctx!.strokeStyle = star.size < .28 ? jump.color : star.size < .7 ? '#aacbff' : '#f6fcff'
        ctx!.globalAlpha = Math.min(1, z * 3, (1 - z) * 8) * (.32 + star.size * .65)
        ctx!.lineWidth = .45 + star.size * z * 1.65
        const tail = Math.max(0, r * (1 - speed * (.2 + star.size * .42)) - 1)
        ctx!.beginPath()
        ctx!.moveTo(star.dx * tail, star.dy * tail)
        ctx!.lineTo(star.dx * r, star.dy * r)
        ctx!.stroke()
      }
      ctx!.globalAlpha = 1
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(frame)
  }, [jump])
  return h('canvas', { className: 'aster-transit', ref: canvas, 'aria-hidden': true })
}

// Navigation uses only the existing catalog. No cross-library content requests.
function LibraryUniverse({ libraries, selected, onChoose, onJump, paused, setPaused }: SkyMotion & {
  libraries: TimelineLibrary[], selected?: string, onChoose: (id: string) => void, onJump: (jump: GalaxyJump) => void,
}) {
  const canvas = React.useRef(null)
  const buttons = React.useRef([])
  const [page, setPage] = React.useState(0)
  const [hovered, setHovered] = React.useState(false)
  const [focused, setFocused] = React.useState(false)
  // The map can be half the workspace or stacked above the feed. Measure the
  // drawing surface itself, including sidebar resizes that don't resize the window.
  const [size, setSize] = React.useState('regular')
  const compact = size === 'compact', roomy = size === 'large'
  React.useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      setSize(width < 510 || height < 460 ? 'compact' : width >= 820 && height >= 600 ? 'large' : 'regular')
    })
    observer.observe(canvas.current)
    return () => observer.disconnect()
  }, [])
  const entries = [...libraries, { id: 'knowledge', kind: 'knowledge' as const, name: 'Knowledge' }]
  const capacity = libraryPageCapacity(size)
  React.useEffect(() => {
    const index = entries.findIndex(entry => entry.id === selected)
    if (index >= 0) setPage(Math.floor(index / capacity))
    else setPage(previous => Math.min(previous, Math.ceil(entries.length / capacity) - 1))
  }, [selected, capacity, libraries])
  const current = entries.slice(page * capacity, (page + 1) * capacity)
  const spirals = React.useMemo(() => galaxyColors.map(makeSpiral), [])
  const orbit = React.useRef(0)
  const hoveredEntry = React.useRef('')
  const focusedEntry = React.useRef('')
  useStellarFrame(canvas, paused, ({ ctx, width, height, seconds, dt, reduced }) => {
    if (!reduced && !hovered && !focused && !paused) orbit.current += dt
    const frame = libraryOrbitGeometry(width, height)
    const placed = current.map((entry, index) => ({ id: entry.id, index,
      ...orbitPosition(index, current.length, width, height, orbit.current) }))
    ctx.save()
    ctx.lineWidth = 1
    for (const point of placed) {
      const color = galaxyColors[(page * capacity + point.index) % galaxyColors.length]
      const line = ctx.createLinearGradient(frame.cx, frame.cy, point.x, point.y)
      line.addColorStop(0, color + '03')
      line.addColorStop(1, color + '26')
      ctx.strokeStyle = line
      ctx.beginPath(); ctx.moveTo(frame.cx, frame.cy); ctx.lineTo(point.x, point.y); ctx.stroke()
    }
    ctx.restore()
    paintBlackHole(ctx, frame.cx, frame.cy, libraryCoreRadius(width, height), seconds)
    const visibleLabels = libraryLabelVisibility(placed, width, height, size, selected ?? '',
      hoveredEntry.current, focusedEntry.current)
    for (const point of placed) {
      const button = buttons.current[point.index]
      if (!button) continue
      button.style.transform = `translate3d(${point.x}px,${point.y}px,0) translate(-50%,-50%)`
      button.style.zIndex = String(1 + Math.round((point.depth + 1) * 20))
      const label = button.firstElementChild
      if (label) {
        const shown = visibleLabels.has(point.id)
        label.style.opacity = shown ? '1' : '0'
        label.style.pointerEvents = shown ? '' : 'none'
      }
    }
    const galaxySize = libraryGalaxySize(size, current.length)
    for (const point of placed.slice().sort((a, b) => a.depth - b.depth)) {
      paintSpiral(ctx, spirals[(page * capacity + point.index) % spirals.length], seconds,
        point.x, point.y, galaxySize * point.scale, point.alpha)
    }
    return false
  })
  function activate(event, id: string, color: string) {
    if (event.key !== 'Enter') return
    event.preventDefault()
    navigate(event, id, color)
  }
  function navigate(event, id: string, color: string) {
    const button = event.currentTarget.getBoundingClientRect()
    const pane = event.currentTarget.closest('.aster-panes').getBoundingClientRect()
    onJump({ id, color, x: (button.left + button.width / 2 - pane.left) / pane.width,
      y: (button.top + button.height / 2 - pane.top) / pane.height })
  }
  const action = (label: string, onClick: () => void, disabled = false) =>
    h('button', { type: 'button', style: timelineStyles.control, onClick, disabled }, label)
  return h('section', { id: 'aster-universe', 'aria-label': '星系总览', 'data-size': size },
    h('style', null, `
      #aster-universe {position:relative;overflow:hidden;color:#f5f6ff;min-height:0}
      #aster-universe .aster-orbits,#aster-universe canvas {position:absolute;inset:0;width:100%;height:100%}
      #aster-universe .aster-orbits {container-type:size}
      #aster-universe .aster-galaxy {position:absolute;top:0;left:0;width:70px;height:40px;background:none;
        padding:0;border:0;color:#f5f6ff;font-weight:550;font-size:13px;border-radius:50%;text-shadow:0 1px 6px #000}
      #aster-universe .aster-galaxy span {position:absolute;left:50%;right:auto;top:calc(100% + 2px);display:block;
        width:max-content;max-width:112px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
        transform:translateX(-50%);text-align:center;line-height:1.4}
      #aster-universe .aster-galaxy small {display:block;font-size:10px;color:#b0b8d2;font-weight:400}
      #aster-universe .aster-galaxy[aria-pressed=true] {color:#ffe3ad}
      #aster-universe .aster-galaxy[aria-pressed=true] span:before {content:"";display:inline-block;width:5px;height:5px;
        margin:0 6px 3px 0;border-radius:50%;background:#ffda90;box-shadow:0 0 8px #ffcd74}
      #aster-universe .aster-galaxy:is(:hover,:focus-visible) {color:#ffe2b3;box-shadow:0 0 28px #aecaff21;outline:1px solid #eef3ff45}
      #aster-universe header,#aster-universe footer {position:absolute;left:20px;right:20px;display:flex;align-items:center;gap:12px;pointer-events:none;z-index:50}
      #aster-universe header {top:16px;font-size:17px}
      #aster-universe footer {bottom:14px;color:#afb7d2;font-size:12px;justify-content:space-between}
      #aster-universe header button {margin-left:auto}
      #aster-universe :is(header,footer) button {pointer-events:auto;background:#12182bb0!important;color:#e1e6fa!important;border:1px solid #c0ccf322!important}
      #aster-universe :is(header,footer) button:hover {background:#2c3653!important}
      #aster-universe button:disabled {opacity:.45}
      #aster-universe[data-size=large] .aster-galaxy {width:84px;height:48px}
      #aster-universe[data-size=large] .aster-galaxy span {max-width:124px}
      #aster-universe[data-size=compact] .aster-galaxy {font-size:11px;height:32px;width:56px}
      #aster-universe[data-size=compact] .aster-galaxy span {max-width:96px}
      #aster-universe[data-size=compact] .aster-galaxy small,#aster-universe[data-size=compact] footer>span {display:none}
      #aster-universe[data-size=compact] header {top:8px;left:14px;right:12px;font-size:15px}
      #aster-universe[data-size=compact] footer {bottom:6px;justify-content:center}
    `),
    h('div', { className: 'aster-orbits',
      onFocus: () => setFocused(true),
      onBlur: () => { setFocused(false); focusedEntry.current = '' },
      onPointerLeave: () => { setHovered(false); hoveredEntry.current = '' } },
      h('canvas', { ref: canvas, 'aria-hidden': true }),
      h('button', { type: 'button', className: 'aster-galaxy', 'aria-pressed': selected === 'me', style: {
        top: '50%', left: '50%', transform: 'translate(-50%,-50%)', zIndex: 0,
        height: compact ? '17cqmin' : roomy ? '32cqmin' : '26cqmin', width: compact ? 80 : '23%',
      }, onClick: () => onChoose('me'), onKeyDown: event => activate(event, 'me', '#ffd39e'),
        onDoubleClick: event => navigate(event, 'me', '#ffd39e') }, h('span', null, 'Me', h('small', null, '个人记忆'))),
      current.map((entry, i) => {
        const name = entry.kind === 'chat' ? 'Chat' : entry.name
        const type = { chat: '闲聊', knowledge: '文档库', project: '项目库', custom: '自建库' }[entry.kind]
        return h('button', { key: entry.id, className: 'aster-galaxy', type: 'button', title: name + ' · ' + type,
          'aria-pressed': selected === entry.id, ref: el => { buttons.current[i] = el },
          onClick: () => { if (entry.id !== 'knowledge') onChoose(entry.id) },
          onKeyDown: event => activate(event, entry.id, galaxyColors[(page * capacity + i) % galaxyColors.length]),
          onDoubleClick: event => navigate(event, entry.id, galaxyColors[(page * capacity + i) % galaxyColors.length]),
          onFocus: () => { focusedEntry.current = entry.id },
          onBlur: () => { if (focusedEntry.current === entry.id) focusedEntry.current = '' },
          onPointerEnter: () => { setHovered(true); hoveredEntry.current = entry.id },
          onPointerLeave: () => { setHovered(false); if (hoveredEntry.current === entry.id) hoveredEntry.current = '' } },
        h('span', null, name, h('small', null, entry.id === 'knowledge' ? '双击进入文档库' : type)))
      })),
    h('header', null, h('strong', null, '星系总览'),
      workspaceAction(paused ? 'play' : 'pause', paused ? '继续动画' : '暂停动画', () => setPaused(!paused), true)),
    h('footer', null,
      h('span', null, '单击切换 · 双击进入'),
      entries.length > capacity && h('div', { style: graphStyles.controls },
        action('上一页', () => setPage(page - 1), !page),
        h('span', null, page + 1, ' / ', Math.ceil(entries.length / capacity)),
        action('下一页', () => setPage(page + 1), (page + 1) * capacity >= entries.length))))
}
