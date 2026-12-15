// Camera feed page for the VS Livestream experience.
// The ExB Embed widget loads camera.html?id={StreamId}&hls={HlsUrl} from the map's selected camera.
// `id` looks up the camera in cameras.json (written by scripts/build_camera_layer.mjs); `hls` is used when the
// camera is not in the list. Feeds are public HLS (CORS *), played with hls.js or native HLS (Safari).
(() => {
  'use strict'
  const $ = (id) => document.getElementById(id)
  const video = $('video'), message = $('message'), badge = $('badge'), title = $('title'), meta = $('meta'), goLive = $('go-live')
  const params = new URLSearchParams(location.search)
  // The embed substitutes an empty string (or leaves the token) when nothing is selected.
  const clean = (v) => (v && !/^\{.*\}$/.test(v.trim()) ? v.trim() : '')
  const id = clean(params.get('id'))
  const hlsParam = clean(params.get('hls'))
  let hls = null, retry = 0, retryTimer = null

  function setMessage(text, isError) {
    message.textContent = text
    message.classList.toggle('error', !!isError)
    message.hidden = !text
  }
  function setBadge(state) {
    badge.className = state === 'live' ? 'live' : state === 'behind' ? 'behind' : ''
    badge.textContent = { live: 'LIVE', behind: 'BEHIND LIVE', connecting: 'CONNECTING', offline: 'OFFLINE', none: 'NO CAMERA' }[state]
  }
  function isAllowedHls(url, knownHosts) {
    try {
      const u = new URL(url)
      return u.protocol === 'https:' && /\.m3u8$/i.test(u.pathname) && (knownHosts.has(u.host) || /\.sha\.maryland\.gov$/i.test(u.host))
    } catch { return false }
  }
  function showMeta(cam) {
    const item = (label, value, unit = '') => (value == null || value === '' ? '' : `<span>${label} <b>${value}${unit}</b></span>`)
    meta.innerHTML = [
      item('Camera', cam.num != null ? `#${cam.num}` : null),
      item('Direction', cam.direction, '°'),
      item('HFOV', cam.hfov, '°'),
      item('Tilt', cam.tilt, '°'),
      item('Height', cam.height, ' ft'),
    ].join('')
    meta.hidden = !meta.innerHTML
  }

  function scheduleRetry(reason) {
    setBadge('offline')
    const delay = Math.min(30000, 2000 * 2 ** retry++)
    setMessage(`${reason} Retrying in ${Math.round(delay / 1000)} s…`, true)
    clearTimeout(retryTimer)
    retryTimer = setTimeout(() => start(currentUrl), delay)
  }

  let currentUrl = ''
  function start(url) {
    currentUrl = url
    setBadge('connecting')
    setMessage('Connecting to the camera…')
    if (hls) { hls.destroy(); hls = null }
    if (window.Hls && Hls.isSupported()) {
      hls = new Hls({ lowLatencyMode: true, liveSyncDurationCount: 3, manifestLoadingMaxRetry: 2, levelLoadingMaxRetry: 4, fragLoadingMaxRetry: 4 })
      hls.on(Hls.Events.MANIFEST_PARSED, () => { video.play().catch(() => {}) })
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (!data.fatal) return
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) { hls.recoverMediaError(); return }
        scheduleRetry(data.type === Hls.ErrorTypes.NETWORK_ERROR ? 'The camera feed is not responding.' : 'The camera feed could not be played.')
      })
      hls.loadSource(url)
      hls.attachMedia(video)
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url
      video.play().catch(() => {})
    } else {
      setBadge('offline')
      setMessage('This browser cannot play HLS video.', true)
    }
  }

  video.addEventListener('playing', () => { retry = 0; setMessage(''); updateLive() })
  video.addEventListener('error', () => { if (currentUrl && !hls) scheduleRetry('The camera feed could not be played.') })
  video.addEventListener('timeupdate', updateLive)
  video.addEventListener('pause', updateLive)
  function liveEdge() {
    if (hls && hls.liveSyncPosition != null) return hls.liveSyncPosition
    const r = video.seekable
    return r && r.length ? r.end(r.length - 1) - 3 : null
  }
  function updateLive() {
    if (!currentUrl || message.hidden === false) return
    const edge = liveEdge()
    const behind = video.paused || (edge != null && edge - video.currentTime > 10)
    setBadge(behind ? 'behind' : 'live')
    goLive.hidden = !behind
  }
  goLive.addEventListener('click', () => {
    const edge = liveEdge()
    if (edge != null) video.currentTime = edge
    video.play().catch(() => {})
  })

  async function main() {
    let cameras = []
    try {
      const res = await fetch('cameras.json?v=20261215a', { cache: 'no-cache' })
      if (res.ok) cameras = await res.json()
    } catch { /* the hls parameter still works without the list */ }
    const knownHosts = new Set(cameras.map((c) => { try { return new URL(c.hls).host } catch { return '' } }))
    const cam = (id && cameras.find((c) => c.id === id)) || (hlsParam && cameras.find((c) => c.hls === hlsParam)) || null
    const url = cam ? cam.hls : hlsParam && isAllowedHls(hlsParam, knownHosts) ? hlsParam : ''
    if (!url) {
      setBadge('none')
      title.textContent = 'Camera feed'
      setMessage(id || hlsParam ? 'This camera has no playable feed.' : 'Click a camera on the map to see its live feed.', !!(id || hlsParam))
      return
    }
    title.textContent = cam && cam.name ? cam.name : 'Camera feed'
    title.title = title.textContent
    document.title = `${title.textContent} - Camera feed`
    if (cam) showMeta(cam)
    start(url)
  }
  main()
})()
