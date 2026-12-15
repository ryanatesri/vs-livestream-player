// Live Video Server stream next to a map, for an ArcGIS Online Experience Builder Embed widget.
// Settings: config.js (each can be overridden with a query parameter of the same name).
const params = new URLSearchParams(location.search)
const cfg = { ...window.PLAYER_CONFIG }
for (const key of Object.keys(cfg)) {
  if (!params.has(key)) continue
  const value = params.get(key)
  if (typeof cfg[key] === 'boolean') cfg[key] = value !== 'false'
  else if (typeof cfg[key] === 'number') cfg[key] = value === '' || isNaN(Number(value)) ? cfg[key] : Number(value)
  else cfg[key] = value
}
const portalUrl = String(cfg.portalUrl || '').replace(/\/+$/, '')
const sharing = `${portalUrl}/sharing`
const portalHost = portalUrl ? new URL(portalUrl).host : ''
const CREDENTIAL_KEY = 'vsLivestream.identity'
const TELEMETRY_DISPLAY = { frameOutline: true, lineOfSight: true, sensorLocation: true, sensorTrail: true, frameCenter: false, frame: false }

const mapEl = document.getElementById('map')
const host = document.getElementById('player-host')
const message = document.getElementById('message')
const messageText = document.getElementById('message-text')
const signInButton = document.getElementById('signin')
const telemetryList = document.getElementById('telemetry-list')
const zoomButton = document.getElementById('zoom-to-video')
const liveBadge = document.getElementById('live-badge')
const liveText = document.getElementById('live-text')
const goLiveButton = document.getElementById('go-live')

const showMessage = (text, { error = false, button = null } = {}) => {
  messageText.textContent = text
  message.classList.toggle('error', error)
  message.hidden = false
  signInButton.hidden = !button
  if (button) signInButton.textContent = button
}
const setLive = (state, text) => {
  liveBadge.className = state === 'live' ? 'live' : state === 'behind' ? 'behind' : ''
  liveBadge.textContent = { live: 'LIVE', behind: 'BEHIND LIVE', paused: 'PAUSED', buffering: 'BUFFERING', recorded: 'RECORDED', offline: 'OFFLINE' }[state] ?? state.toUpperCase()
  liveText.textContent = text
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---- telemetry ----
const num = (v, digits, unit = '') => (typeof v === 'number' && isFinite(v) ? `${v.toFixed(digits)}${unit}` : null)
const klvTime = (v) => (typeof v === 'number' ? new Date(v / 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : null)
const TELEMETRY_FIELDS = [
  { tag: 10010, label: 'Platform', format: (v) => (v == null ? null : String(v)) },
  { tag: 10002, label: 'Time', format: klvTime },
  { tag: 10013, label: 'Sensor latitude', format: (v) => num(v, 6, '°') },
  { tag: 10014, label: 'Sensor longitude', format: (v) => num(v, 6, '°') },
  { tag: 10015, label: 'Sensor altitude', format: (v) => num(v, 1, ' m') },
  { tag: 10005, label: 'Platform heading', format: (v) => num(v, 1, '°') },
  { tag: 10056, label: 'Ground speed', format: (v) => num(v, 0, ' m/s') },
  { tag: 10016, label: 'Horizontal field of view', format: (v) => num(v, 1, '°') }
]
const definitionRows = (rows) => rows.flatMap((r) => {
  const dt = document.createElement('dt')
  dt.textContent = r.label
  const dd = document.createElement('dd')
  dd.textContent = r.value
  return [dt, dd]
})
let lastTelemetryAt = 0
const renderTelemetry = (metadata) => {
  if (!metadata?.size) return
  const rows = TELEMETRY_FIELDS
    .map((f) => ({ label: f.label, value: f.format(metadata.get(f.tag)?.value) }))
    .filter((r) => r.value != null)
  lastTelemetryAt = Date.now()
  rows.push({ label: 'Received', value: new Date(lastTelemetryAt).toLocaleTimeString() })
  telemetryList.replaceChildren(...definitionRows(rows))
}

const [VideoLayer, esriId, OAuthInfo, reactiveUtils, projectModule, Graphic, GraphicsLayer] = await $arcgis.import([
  '@arcgis/core/layers/VideoLayer.js',
  '@arcgis/core/identity/IdentityManager.js',
  '@arcgis/core/identity/OAuthInfo.js',
  '@arcgis/core/core/reactiveUtils.js',
  '@arcgis/core/geometry/operators/projectOperator.js',
  '@arcgis/core/Graphic.js',
  '@arcgis/core/layers/GraphicsLayer.js'
])
const projectOperator = projectModule.default ?? projectModule

// goTo only converts between WGS84 and Web Mercator itself; project anything else first.
async function toViewSR (geometry) {
  const viewSR = mapEl.view?.spatialReference
  const sr = geometry?.spatialReference
  if (!geometry || !viewSR || !sr || sr.equals(viewSR) || sr.isWGS84 || sr.isWebMercator) return geometry
  if (!projectOperator.isLoaded()) await projectOperator.load()
  return projectOperator.execute(geometry, viewSR)
}

let layer = null
let player = null
let handles = []

// Frame footprint first, then the sensor, then the service extent (a live service may not have one).
async function zoomToVideo () {
  if (!layer) return
  const t = layer.telemetry
  const footprint = t?.frameOutline
  const point = t?.sensorLocation ?? t?.frameCenter
  try {
    if (footprint?.extent) return await mapEl.goTo((await toViewSR(footprint)).extent.clone().expand(1.6))
    if (point) return await mapEl.goTo({ target: await toViewSR(point), scale: 4000 })
    const extent = layer.initialExtent ?? layer.fullExtent
    if (extent) return await mapEl.goTo((await toViewSR(extent)).clone().expand(1.2))
  } catch { /* interrupted by the user or by following mode */ }
}

// The video player follows the sensor with view.goTo([sensor, frameCenter]) on every telemetry update,
// which refits the map and cancels the user's zooming. With followKeepsZoom it only re-centres, keeps the
// user's scale, and pauses briefly while the user navigates.
let followHoldUntil = 0
const holdFollow = (ms) => { followHoldUntil = Math.max(followHoldUntil, performance.now() + ms) }
function patchFollow (view) {
  const goTo = view.goTo.bind(view)
  let lastFollow = 0
  view.goTo = (target, options) => {
    const isFollow = Array.isArray(target) && target.length > 0 && target.every((g) => g?.type === 'point')
    const isRefit = target != null && layer != null && target === layer.initialExtent
    if (!cfg.followKeepsZoom || (!isFollow && !isRefit)) return goTo(target, options)
    if (isRefit) return Promise.resolve()
    const now = performance.now()
    if (now < followHoldUntil || view.interacting || now - lastFollow < 250) return Promise.resolve()
    lastFollow = now
    return goTo({ center: target[target.length - 1] }, { duration: 200, easing: 'linear' }).catch(() => {})
  }
  for (const name of ['mouse-wheel', 'drag', 'double-click', 'key-down']) view.on(name, () => holdFollow(name === 'drag' ? 2500 : 1500))
}

// Basemap tiles stop at about 1:70; extra levels let the map keep zooming (imagery is upsampled).
function allowCloserZoom (view) {
  const extra = Number(cfg.extraZoomLevels) || 0
  const lods = view.constraints.effectiveLODs
  if (!extra || !lods?.length) return
  const all = lods.map((l) => ({ level: l.level, levelValue: l.levelValue, resolution: l.resolution, scale: l.scale }))
  const last = all[all.length - 1]
  for (let i = 1; i <= extra; i++) {
    all.push({ level: last.level + i, levelValue: String(last.level + i), resolution: last.resolution / 2 ** i, scale: last.scale / 2 ** i })
  }
  view.constraints = { lods: all, snapToZoom: false }
}

// ---- sign-in to the Enterprise portal ----
// Credentials are kept for this browser tab, so a refresh (or the Experience Builder page reloading the
// embed) does not ask again.
function restoreCredentials () {
  try {
    const saved = sessionStorage.getItem(CREDENTIAL_KEY)
    if (saved) esriId.initialize(JSON.parse(saved))
  } catch { /* storage unavailable or stale */ }
  esriId.on('credential-create', () => {
    try { sessionStorage.setItem(CREDENTIAL_KEY, JSON.stringify(esriId.toJSON())) } catch { /* private mode */ }
  })
}

async function isSignedIn () {
  if (esriId.findCredential(sharing)) return true
  try {
    await esriId.checkSignInStatus(sharing)
    return true
  } catch { return false }
}

// Public items need no sign-in; anything else gets a button so the OAuth popup is opened from a click.
async function needsSignIn () {
  if (!cfg.videoItemId) return false
  try {
    const r = await fetch(`${portalUrl}/sharing/rest/content/items/${cfg.videoItemId}?f=json`, { credentials: 'omit' })
    const json = await r.json()
    return !!json.error
  } catch { return true }
}

async function signIn ({ reason } = {}) {
  if (cfg.appId) {
    esriId.registerOAuthInfos([new OAuthInfo({
      appId: cfg.appId,
      portalUrl,
      popup: true,
      popupCallbackUrl: new URL('oauth-callback.html', location.href).href,
      flowType: 'auto'
    })])
  }
  if (!reason && await isSignedIn()) return
  const label = `Sign in to ${portalHost}`
  showMessage(reason ?? `This live stream is secured. Sign in to ${portalHost} to watch it.`, { button: label, error: !!reason })
  setLive('offline', 'Waiting for sign-in')
  await new Promise((resolve) => {
    signInButton.onclick = async () => {
      try {
        await esriId.getCredential(sharing, { oAuthPopupConfirmation: false })
        resolve()
      } catch (e) {
        showMessage(`Sign-in did not complete (${e?.message ?? e}). Try again.`, { error: true, button: label })
      }
    }
  })
}

const isAuthError = (e) => {
  const status = e?.details?.httpStatus ?? e?.details?.messageCode ?? e?.details?.raw?.error?.code
  return [401, 403, 498, 499].includes(Number(status)) || /GWM_0003|not authorized|permission|token/i.test(`${e?.message} ${e?.details?.messageCode ?? ''}`)
}

function newLayer () {
  const common = { telemetryDisplay: { ...TELEMETRY_DISPLAY } }
  if (cfg.videoItemId) return new VideoLayer({ ...common, portalItem: { id: cfg.videoItemId, portal: { url: portalUrl } } })
  return new VideoLayer({ ...common, url: cfg.videoLayerUrl })
}

// ---- live status ----
function updateLiveStatus () {
  if (!layer) return
  const s = layer.livestreamStatus
  const state = layer.state
  if (!layer.isLive) {
    setLive('recorded', 'This item is a recorded (on-demand) video, not a live stream.')
    goLiveButton.hidden = true
    return
  }
  const behind = typeof s?.seekableEnd === 'number' && typeof layer.currentTime === 'number' ? s.seekableEnd - layer.currentTime : null
  const tolerance = Number(cfg.liveEdgeToleranceSeconds) || 6
  const isBehind = s?.behindLiveEdge === true || (behind != null && behind > tolerance)
  if (state === 'waiting') {
    setLive('buffering', 'Buffering the live stream…')
  } else if (!layer.playing) {
    setLive('paused', 'Paused. Press play or Go live to catch up.')
  } else if (isBehind) {
    setLive('behind', behind != null ? `${Math.round(behind)} s behind live` : 'Behind the live edge')
  } else {
    const t = klvTime(layer.metadata?.get?.(10002)?.value)
    setLive('live', t ? `Playing live · ${t}` : 'Playing live')
  }
  goLiveButton.hidden = !(isBehind || (!layer.playing && state !== 'waiting'))
}

function goLive () {
  if (!layer) return
  const s = layer.livestreamStatus
  const edge = s?.seekableEnd ?? s?.liveCurrentTime
  try {
    if (typeof edge === 'number') layer.setCurrentTime(edge)
    if (!layer.playing) layer.play()
  } catch (e) { console.warn('Go live failed', e) }
}
goLiveButton.addEventListener('click', goLive)

// ---- the player ----
function tearDown () {
  for (const h of handles) h.remove()
  handles = []
  player?.remove()
  player = null
  if (layer) {
    try { layer.pause() } catch { /* not ready */ }
    mapEl.map.remove(layer)
    layer.destroy?.()
  }
  layer = null
  window.videoLayer = null
}

function showInPlayer () {
  player = document.createElement('arcgis-video-player')
  player.referenceElement = mapEl
  player.followingMode = cfg.followingMode
  player.showFullscreenToggle = true
  player.layer = layer
  host.appendChild(player)
  message.hidden = true
  zoomButton.hidden = false
  document.title = layer.title || document.title
  telemetryList.replaceChildren(...definitionRows([{ label: 'Status', value: 'Appears as the stream plays.' }]))
  handles.push(reactiveUtils.watch(() => layer.metadata, renderTelemetry, { initial: true }))
  handles.push(reactiveUtils.watch(() => [layer.state, layer.playing, layer.livestreamStatus, layer.currentTime], updateLiveStatus, { initial: true }))
  zoomToVideo()
  handles.push(reactiveUtils.when(() => layer.telemetry?.frameOutline || layer.telemetry?.sensorLocation, () => zoomToVideo(), { once: true }))
  if (cfg.autoplay) {
    handles.push(reactiveUtils.when(() => ['can-play', 'ready', 'data-loaded'].includes(layer.state), () => {
      layer.muted = true
      try { layer.play() } catch (e) { console.warn('Autoplay blocked', e) }
    }, { once: true }))
  }
  window.videoLayer = layer
}

// Loads the stream, and keeps trying while it is offline. Returns when the stream is in the player.
async function connect () {
  const retry = Math.max(0, Number(cfg.retrySeconds) || 0)
  for (let attempt = 1; ; attempt++) {
    tearDown()
    layer = newLayer()
    showMessage(attempt === 1 ? 'Connecting to the live stream…' : `Connecting to the live stream (attempt ${attempt})…`)
    setLive('offline', 'Connecting…')
    try {
      await layer.load()
      mapEl.map.add(layer)
      showInPlayer()
      // A live service that is not broadcasting loads but its player errors; reconnect after a pause.
      handles.push(reactiveUtils.when(() => player?.state === 'error', () => {
        if (!retry) return
        setLive('offline', `The stream stopped. Reconnecting in ${retry} s…`)
        setTimeout(() => connect().catch(fatal), retry * 1000)
      }, { once: true }))
      return
    } catch (e) {
      console.warn('Video layer did not load', e)
      if (isAuthError(e)) {
        tearDown()
        esriId.destroyCredentials()
        try { sessionStorage.removeItem(CREDENTIAL_KEY) } catch { /* ignore */ }
        await signIn({ reason: `Your ${portalHost} account cannot open this video (${e?.message ?? e}). Sign in with an account it is shared with.` })
        continue
      }
      const why = e?.message ?? String(e)
      if (!retry) throw e
      showMessage(`The live stream is not available right now (${why}). Trying again in ${retry} s…`)
      setLive('offline', `Stream unavailable. Retrying in ${retry} s`)
      await sleep(retry * 1000)
    }
  }
}

// ---- traffic camera mode: index.html?cam=<StreamId>&hls=<HlsUrl> ----
// The Experience Builder embed fills these from the camera selected on its map. Empty values (nothing selected,
// or an unresolved {Field} token) fall back to the Video Server stream.
const cleanParam = (name) => {
  const v = (params.get(name) ?? '').trim()
  return /^\{.*\}$/.test(v) ? '' : v
}
const cameraId = cleanParam('cam')
const cameraHls = cleanParam('hls')
const zoomCameraButton = document.getElementById('zoom-camera')
const backButton = document.getElementById('back-to-stream')
const HLS_JS = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.20/dist/hls.min.js'
const COLORS = { camera: [242, 169, 0], selected: [217, 54, 79], outline: [255, 255, 255] }

function loadScript (src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = src
    s.onload = resolve
    s.onerror = () => reject(new Error(`could not load ${src}`))
    document.head.appendChild(s)
  })
}

// Point `meters` from (lon, lat) along `bearing` degrees from north, on a sphere.
function destination (lon, lat, bearing, meters) {
  const R = 6371008.8, d = meters / R, t = (bearing * Math.PI) / 180
  const p1 = (lat * Math.PI) / 180, l1 = (lon * Math.PI) / 180
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(t))
  const l2 = l1 + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2))
  return [(l2 * 180) / Math.PI, (p2 * 180) / Math.PI]
}

function cameraGraphics (cam) {
  const sr = { wkid: 4326 }
  const point = { type: 'point', x: cam.lon, y: cam.lat, spatialReference: sr }
  const out = { point: new Graphic({ geometry: point, attributes: { id: cam.id }, symbol: { type: 'simple-marker', style: 'circle', size: 14, color: COLORS.selected, outline: { color: COLORS.outline, width: 2 } } }) }
  if (cam.direction != null && cam.hfov && cam.distance) {
    const ring = [[cam.lon, cam.lat]]
    for (let i = 0; i <= 24; i++) ring.push(destination(cam.lon, cam.lat, cam.direction - cam.hfov / 2 + (cam.hfov * i) / 24, cam.distance))
    ring.push([cam.lon, cam.lat])
    out.wedge = new Graphic({ geometry: { type: 'polygon', rings: [ring], spatialReference: sr }, symbol: { type: 'simple-fill', color: [...COLORS.selected, 0.22], outline: { color: [...COLORS.selected, 0.9], width: 1.5 } } })
    out.line = new Graphic({ geometry: { type: 'polyline', paths: [[[cam.lon, cam.lat], destination(cam.lon, cam.lat, cam.direction, cam.distance)]], spatialReference: sr }, symbol: { type: 'simple-line', color: COLORS.outline, width: 2, style: 'dash' } })
  }
  return out
}

function cameraTelemetryRows (cam) {
  const deg = (v) => num(v, 0, '°')
  return [
    { label: 'Camera', value: cam.num != null ? `#${cam.num}` : null },
    { label: 'Location', value: cam.name },
    { label: 'Direction', value: num(cam.direction, 0, '° from north') },
    { label: 'Tilt', value: deg(cam.tilt) },
    { label: 'Height', value: num(cam.height, 0, ' m') },
    { label: 'Horizontal field of view', value: deg(cam.hfov) },
    { label: 'Vertical field of view', value: deg(cam.vfov) },
    { label: 'View distance', value: num(cam.distance, 0, ' m') },
    { label: 'Sensor relative azimuth', value: deg(cam.azimuth) },
    { label: 'Sensor relative elevation', value: deg(cam.elevation) },
    { label: 'Sensor relative roll', value: deg(cam.roll) },
    { label: 'Latitude', value: num(cam.lat, 6, '°') },
    { label: 'Longitude', value: num(cam.lon, 6, '°') },
    { label: 'Stream id', value: cam.id }
  ].filter((r) => r.value != null && r.value !== '')
}

function isAllowedHls (url, knownHosts) {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && /\.m3u8$/i.test(u.pathname) && (knownHosts.has(u.host) || /\.sha\.maryland\.gov$/i.test(u.host))
  } catch { return false }
}

const cameraUrl = (cam) => `${location.pathname}?cam=${encodeURIComponent(cam.id)}&hls=${encodeURIComponent(cam.hls)}`

async function startCamera () {
  let cameras = []
  try {
    const r = await fetch('cameras.json?v=20261215b', { cache: 'no-cache' })
    if (r.ok) cameras = await r.json()
  } catch { /* the hls parameter still works without the list */ }
  const knownHosts = new Set(cameras.map((c) => { try { return new URL(c.hls).host } catch { return '' } }))
  const cam = cameras.find((c) => c.id === cameraId) ?? cameras.find((c) => c.hls === cameraHls) ??
    (isAllowedHls(cameraHls, knownHosts) ? { id: cameraId, name: 'Traffic camera', hls: cameraHls } : null)

  backButton.hidden = false
  backButton.onclick = () => { location.href = location.pathname }
  document.getElementById('panel-title').textContent = 'Camera telemetry'
  if (!cam?.hls) {
    showMessage('This camera has no playable feed.', { error: true })
    setLive('offline', 'No feed for this camera')
    return
  }
  document.title = `${cam.name} - Camera feed`
  telemetryList.replaceChildren(...definitionRows(cameraTelemetryRows(cam)))

  // Map: every camera, with the selected one's view wedge and line of sight. Click a camera to switch.
  const view = mapEl.view
  const others = new GraphicsLayer({ title: 'Traffic cameras', listMode: 'hide' })
  const selected = new GraphicsLayer({ title: 'Selected camera', listMode: 'hide' })
  for (const c of cameras) {
    if (c.id === cam.id || c.lon == null) continue
    others.add(new Graphic({ geometry: { type: 'point', x: c.lon, y: c.lat, spatialReference: { wkid: 4326 } }, attributes: { id: c.id }, symbol: { type: 'simple-marker', style: 'circle', size: 10, color: COLORS.camera, outline: { color: COLORS.outline, width: 1.5 } } }))
  }
  const g = cam.lon != null ? cameraGraphics(cam) : null
  if (g) selected.addMany([g.wedge, g.line, g.point].filter(Boolean))
  mapEl.map.addMany([others, selected])
  view.on('click', async (event) => {
    const hit = (await view.hitTest(event, { include: [others] })).results[0]?.graphic
    const next = hit && cameras.find((c) => c.id === hit.attributes?.id)
    if (next) location.href = cameraUrl(next)
  })

  const zoomToCamera = async () => {
    if (!g) return
    try {
      if (g.wedge) await view.goTo(g.wedge.geometry.extent.clone().expand(1.4))
      else await view.goTo({ target: g.point.geometry, scale: 3000 })
    } catch { /* interrupted */ }
  }
  if (g) {
    zoomCameraButton.hidden = false
    zoomCameraButton.onclick = zoomToCamera
    zoomButton.text = zoomButton.title = 'Zoom to camera'
    zoomButton.hidden = false
    zoomButton.addEventListener('click', zoomToCamera)
    // Start with every camera in view, the selected one highlighted; "Zoom to camera" goes in close.
    try { await view.goTo([...others.graphics.toArray(), g.point]) } catch { /* interrupted */ }
  }

  // Video: hls.js, or native HLS (Safari).
  const video = document.createElement('video')
  Object.assign(video, { muted: true, playsInline: true, autoplay: true, controls: true })
  video.setAttribute('aria-label', `Live feed: ${cam.name}`)
  host.appendChild(video)
  let hls = null, attempts = 0, timer = null
  const liveEdge = () => {
    if (hls?.liveSyncPosition != null) return hls.liveSyncPosition
    const r = video.seekable
    return r?.length ? r.end(r.length - 1) - 3 : null
  }
  const status = () => {
    if (!message.hidden) return
    const edge = liveEdge()
    const behind = edge != null ? edge - video.currentTime : null
    if (video.paused) setLive('paused', `Paused · ${cam.name}`)
    else if (behind != null && behind > (Number(cfg.liveEdgeToleranceSeconds) || 6) + 4) setLive('behind', `${Math.round(behind)} s behind live · ${cam.name}`)
    else setLive('live', `Playing live · ${cam.name}`)
    goLiveButton.hidden = !(video.paused || (behind != null && behind > (Number(cfg.liveEdgeToleranceSeconds) || 6) + 4))
  }
  const retryLater = (why) => {
    const delay = Math.min(30000, 2000 * 2 ** attempts++)
    showMessage(`${why} Retrying in ${Math.round(delay / 1000)} s…`, { error: true })
    setLive('offline', 'Camera feed not responding')
    clearTimeout(timer)
    timer = setTimeout(play, delay)
  }
  function play () {
    showMessage('Connecting to the camera…')
    setLive('buffering', `Connecting · ${cam.name}`)
    hls?.destroy()
    hls = null
    if (window.Hls?.isSupported()) {
      hls = new window.Hls({ lowLatencyMode: true, liveSyncDurationCount: 3, manifestLoadingMaxRetry: 2, levelLoadingMaxRetry: 4, fragLoadingMaxRetry: 4 })
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}))
      hls.on(window.Hls.Events.ERROR, (_, data) => {
        if (!data.fatal) return
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) return hls.recoverMediaError()
        retryLater(data.type === window.Hls.ErrorTypes.NETWORK_ERROR ? 'The camera feed is not responding.' : 'The camera feed could not be played.')
      })
      hls.loadSource(cam.hls)
      hls.attachMedia(video)
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = cam.hls
      video.play().catch(() => {})
    } else {
      showMessage('This browser cannot play HLS video.', { error: true })
      setLive('offline', 'Unsupported browser')
    }
  }
  video.addEventListener('playing', () => { attempts = 0; message.hidden = true; status() })
  video.addEventListener('error', () => { if (!hls) retryLater('The camera feed could not be played.') })
  for (const name of ['timeupdate', 'pause', 'waiting']) video.addEventListener(name, status)
  goLiveButton.addEventListener('click', () => {
    const edge = liveEdge()
    if (edge != null) video.currentTime = edge
    video.play().catch(() => {})
  })
  if (!window.Hls) {
    await loadScript(HLS_JS).catch((e) => { if (!video.canPlayType('application/vnd.apple.mpegurl')) throw e })
  }
  play()
}

function fatal (e) {
  showMessage(`Something went wrong: ${e?.message ?? e}`, { error: true })
  setLive('offline', 'Not connected')
}

async function start () {
  await mapEl.viewOnReady()
  reactiveUtils.when(() => mapEl.view.constraints.effectiveLODs?.length, () => allowCloserZoom(mapEl.view), { once: true, initial: true })
  if (cameraId || cameraHls) return startCamera()
  patchFollow(mapEl.view)
  projectOperator.load().catch(() => {})
  zoomButton.addEventListener('click', () => zoomToVideo())
  if (!cfg.videoItemId && !cfg.videoLayerUrl) {
    showMessage('No video is configured (videoItemId or videoLayerUrl).', { error: true })
    return
  }
  restoreCredentials()
  if (cfg.appId || await needsSignIn()) await signIn()
  await connect()
}

start().catch(fatal)
