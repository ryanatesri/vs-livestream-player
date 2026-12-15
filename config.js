// Player settings. Any value can be overridden with a URL query parameter of the same name,
// e.g. index.html?videoItemId=<32-hex item id>  or  index.html?videoLayerUrl=https://host/video/rest/services/Name/VideoServer/0
window.PLAYER_CONFIG = {
  // ArcGIS Enterprise portal that owns the video item and is federated with the Video Server (where viewers sign in).
  portalUrl: 'https://devbg01700.esri.com/portal',
  // Portal item of the Video Server live stream. Used when set; the layer URL is read from the item after sign-in.
  videoItemId: '0a9d1d187b484e8d8e252c568353ce73',
  // Video layer URL (…/VideoServer/0). Used only when videoItemId is empty.
  videoLayerUrl: '',
  // Client ID of OAuth 2.0 developer credentials created in that portal. Leave empty to use the SDK's
  // username/password dialog (built-in portal accounts; devbg01700 has SAML turned off).
  appId: '',
  // follow-both | follow-sensor | follow-frame | none
  followingMode: 'follow-both',
  // true: following only re-centres the map, so you can zoom in while the stream plays.
  followKeepsZoom: true,
  // Zoom levels allowed past the basemap's last level (about 1:70); each one halves the scale.
  extraZoomLevels: 4,
  // Start playing (muted) as soon as the stream is ready. Browsers only allow muted autoplay.
  autoplay: true,
  // When the stream is offline or cannot be loaded, try again every this many seconds (0 = never).
  retrySeconds: 15,
  // Seconds behind the live edge before the page offers "Go live".
  liveEdgeToleranceSeconds: 6
}
