// Conexión directa teleprompter ↔ control remoto por la RED LOCAL
// (WebRTC DataChannel). Es el ÚNICO camino por el que viajan los comandos
// y el estado de reproducción: nada pasa por un servidor ni por internet,
// así que la demora es la de la WiFi (milisegundos), y solo funciona si
// los dos dispositivos están en la misma red.
//
// Cómo se garantiza "solo misma red":
//   1. Sin servidores STUN ni TURN (iceServers vacío): ninguno de los dos
//      lados descubre ni anuncia su IP pública, y no hay relay por el que
//      el tráfico pueda salir a internet.
//   2. Solo se anuncian y se aceptan candidatos "host" con dirección local
//      (IPs privadas 10/8, 172.16/12, 192.168/16, enlace local, IPv6 ULA,
//      o nombres mDNS ".local", que solo resuelven dentro de la misma red).
//      Cualquier otro candidato se borra del SDP antes de mandarlo y antes
//      de aplicarlo (filterSdpToLan).
//   3. Al abrirse el canal se revisa por getStats() el par de candidatos
//      que quedó elegido: si el otro extremo resultó tener una dirección
//      pública (p. ej. un cliente modificado a propósito desde otra red),
//      se corta la conexión de inmediato.
//
// La negociación es "no trickle": se espera a juntar todos los candidatos
// locales (con iceServers vacío tarda milisegundos) y se manda una sola
// oferta y una sola respuesta completas — menos mensajes por los relays de
// señalización (ver remoteSignaling.ts), que limitan la frecuencia.
//
// Además hay un latido (ping) propio cada PING_INTERVAL_MS: si el otro
// lado deja de responder (pantalla apagada, salió de la WiFi), se detecta
// en pocos segundos en vez de esperar el timeout interno de WebRTC (~30s),
// y quien corresponda vuelve a negociar solo.
const DATA_CHANNEL_LABEL = 'robress-remote'
const GATHER_TIMEOUT_MS = 2500
// Desde que se aplica la descripción remota, cuánto se espera a que el
// canal abra antes de concluir que los dos dispositivos no se ven en la
// red (distinta WiFi, o una red que aísla a los clientes entre sí).
const CONNECT_TIMEOUT_MS = 10_000
const PING_INTERVAL_MS = 1500
const PEER_SILENCE_TIMEOUT_MS = 6000

export type RemoteWireEvent = 'command' | 'playback' | 'calibration' | 'scriptList' | 'notice' | 'ended'

interface WireEnvelope {
  kind: RemoteWireEvent | 'ping'
  payload?: unknown
}

// Por qué se cerró un enlace — lo usa remoteSession.ts para decidir qué
// mensaje mostrar y cuándo reintentar.
//   - 'different-network': hubo oferta y respuesta, pero los dos
//     dispositivos no lograron verse por la red local (o el otro extremo
//     resultó estar fuera de la red local).
//   - 'lost': estaba abierto y se perdió (pantalla apagada, salió de la
//     WiFi, recargó la página).
//   - 'closed': lo cerró este mismo lado a propósito.
export type LinkCloseReason = 'different-network' | 'lost' | 'closed'

export interface PeerLink {
  // Solo el remoto (quien ofrece): crea el DataChannel y la oferta.
  startAsOfferer(): Promise<void>
  // Solo el host: aplica la oferta recibida y genera la respuesta.
  acceptOffer(sdp: RTCSessionDescriptionInit): Promise<void>
  // Solo el remoto: aplica la respuesta del host.
  acceptAnswer(sdp: RTCSessionDescriptionInit): Promise<void>
  hasRemoteDescription(): boolean
  isOpen(): boolean
  send(kind: RemoteWireEvent, payload: unknown): boolean
  close(): void
}

interface CreatePeerLinkOptions {
  // Descripción local COMPLETA (con candidatos ya filtrados a red local),
  // lista para mandar por la señalización.
  onLocalDescription: (sdp: RTCSessionDescriptionInit) => void
  onOpen: () => void
  onMessage: (kind: RemoteWireEvent, payload: unknown) => void
  onClose: (reason: LinkCloseReason) => void
}

export function isWebrtcSupported(): boolean {
  return typeof RTCPeerConnection !== 'undefined'
}

// ---------------------------------------------------------------------
// Direcciones de red local
// ---------------------------------------------------------------------
export function isLanAddress(address: string | null | undefined): boolean {
  if (!address) return false
  const addr = address.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (addr.endsWith('.local')) return true
  const v4 = addr.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    if (a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    if (a === 127) return true
    return false
  }
  if (addr.includes(':')) {
    if (addr === '::1') return true
    // fe80::/10 (enlace local) y fc00::/7 (ULA: fc.. / fd..).
    if (/^fe[89ab][0-9a-f]?:/.test(addr)) return true
    if (/^f[cd][0-9a-f]{0,2}:/.test(addr)) return true
    return false
  }
  return false
}

// "candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> ..."
function isLanCandidateLine(line: string): boolean {
  const body = line.replace(/^a=/, '').replace(/^candidate:/, '')
  const parts = body.split(/\s+/)
  const address = parts[4]
  const typIndex = parts.indexOf('typ')
  const type = typIndex >= 0 ? parts[typIndex + 1] : undefined
  return type === 'host' && isLanAddress(address)
}

export function filterSdpToLan(sdp: string): string {
  return sdp
    .split(/\r\n|\n/)
    .filter((line) => !line.startsWith('a=candidate:') || isLanCandidateLine(line))
    .join('\r\n')
}

function filterDescription(desc: RTCSessionDescriptionInit): RTCSessionDescriptionInit {
  return { type: desc.type, sdp: desc.sdp ? filterSdpToLan(desc.sdp) : desc.sdp }
}

// Espera a tener los candidatos locales. Sin STUN, todos los candidatos
// "host" salen casi juntos en los primeros milisegundos, pero algunos
// navegadores (Chromium) nunca marcan la recolección como 'complete' — por
// eso, además de 'complete', se da por terminada GATHER_SETTLE_MS después
// del último candidato recibido, con GATHER_TIMEOUT_MS como tope.
const GATHER_SETTLE_MS = 350

function waitForIceGathering(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(done, GATHER_TIMEOUT_MS)
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    function done() {
      clearTimeout(timer)
      if (settleTimer) clearTimeout(settleTimer)
      pc.removeEventListener('icegatheringstatechange', onChange)
      pc.removeEventListener('icecandidate', onCandidate)
      resolve()
    }
    function onChange() {
      if (pc.iceGatheringState === 'complete') done()
    }
    function onCandidate(event: RTCPeerConnectionIceEvent) {
      if (!event.candidate) {
        done()
        return
      }
      if (settleTimer) clearTimeout(settleTimer)
      settleTimer = setTimeout(done, GATHER_SETTLE_MS)
    }
    pc.addEventListener('icegatheringstatechange', onChange)
    pc.addEventListener('icecandidate', onCandidate)
    // Candidatos que ya salieron antes de empezar a escuchar.
    if (pc.localDescription?.sdp.includes('a=candidate:')) settleTimer = setTimeout(done, GATHER_SETTLE_MS)
  })
}

// Revisa el par de candidatos elegido: si el otro extremo no es una
// dirección local, el enlace no se acepta. Si el navegador no expone la
// dirección (mDNS ofuscado), se acepta: con los candidatos ya filtrados y
// sin STUN/TURN, un par sin dirección visible solo puede ser local.
async function isSelectedPairLocal(pc: RTCPeerConnection): Promise<boolean> {
  try {
    const stats = await pc.getStats()
    let pairId: string | undefined
    stats.forEach((report) => {
      if (report.type === 'transport' && report.selectedCandidatePairId) pairId = report.selectedCandidatePairId
    })
    let pair: RTCIceCandidatePairStats | undefined
    if (pairId) pair = stats.get(pairId) as RTCIceCandidatePairStats | undefined
    if (!pair) {
      stats.forEach((report) => {
        if (report.type === 'candidate-pair' && report.state === 'succeeded' && (report.nominated || report.selected)) {
          pair = report as RTCIceCandidatePairStats
        }
      })
    }
    if (!pair) return true
    const remote = stats.get(pair.remoteCandidateId) as
      | { candidateType?: string; address?: string; ip?: string }
      | undefined
    if (!remote) return true
    if (remote.candidateType === 'relay' || remote.candidateType === 'srflx') return false
    const address = remote.address ?? remote.ip
    if (!address) return true
    return isLanAddress(address)
  } catch {
    return true
  }
}

export function createPeerLink({ onLocalDescription, onOpen, onMessage, onClose }: CreatePeerLinkOptions): PeerLink {
  const pc = new RTCPeerConnection({ iceServers: [] })
  let channel: RTCDataChannel | null = null
  let closed = false
  let opened = false
  let remoteDescriptionSet = false
  let connectTimer: ReturnType<typeof setTimeout> | null = null
  let pingTimer: ReturnType<typeof setInterval> | null = null
  let lastHeardAt = 0
  // El enlace se da por abierto recién cuando se cumplen las DOS cosas:
  //   - verifiedLocal: ESTE lado comprobó (getStats) que el otro está en la
  //     red local;
  //   - peerReady: llegó algo del otro lado — y el otro solo empieza a
  //     mandar (su primer ping) después de pasar SU propia verificación.
  // Así ninguno de los dos muestra "Conectado" un instante para después
  // cortarse si el otro extremo lo rechaza.
  let verifiedLocal = false
  let peerReady = false
  // Lo que llega antes de abrir (el otro lado ya se considera abierto y
  // manda enseguida su estado inicial) se guarda y se entrega al abrir.
  let pendingBeforeOpen: WireEnvelope[] = []

  function finish(reason: LinkCloseReason): void {
    if (closed) return
    closed = true
    if (connectTimer) clearTimeout(connectTimer)
    if (pingTimer) clearInterval(pingTimer)
    connectTimer = null
    pingTimer = null
    try {
      channel?.close()
    } catch {
      /* ya cerrado */
    }
    try {
      pc.close()
    } catch {
      /* ya cerrado */
    }
    onClose(reason)
  }

  function startConnectTimer(): void {
    if (connectTimer || opened) return
    connectTimer = setTimeout(() => {
      connectTimer = null
      if (!opened) finish('different-network')
    }, CONNECT_TIMEOUT_MS)
  }

  function maybeOpen(): void {
    if (closed || opened || !verifiedLocal || !peerReady) return
    opened = true
    if (connectTimer) clearTimeout(connectTimer)
    connectTimer = null
    const pending = pendingBeforeOpen
    pendingBeforeOpen = []
    onOpen()
    for (const envelope of pending) {
      if (closed) return
      onMessage(envelope.kind as RemoteWireEvent, envelope.payload)
    }
  }

  async function handleChannelOpen(): Promise<void> {
    if (closed || verifiedLocal) return
    if (!(await isSelectedPairLocal(pc))) {
      console.warn('[remote-webrtc] el otro dispositivo no está en la red local: se corta la conexión')
      finish('different-network')
      return
    }
    if (closed) return
    verifiedLocal = true
    lastHeardAt = Date.now()
    sendEnvelope({ kind: 'ping' })
    pingTimer = setInterval(() => {
      if (closed) return
      if (Date.now() - lastHeardAt > PEER_SILENCE_TIMEOUT_MS) {
        finish(opened ? 'lost' : 'different-network')
        return
      }
      sendEnvelope({ kind: 'ping' })
    }, PING_INTERVAL_MS)
    maybeOpen()
  }

  function wireChannel(dc: RTCDataChannel): void {
    channel = dc
    dc.onopen = () => void handleChannelOpen()
    dc.onclose = () => {
      if (!closed) finish(opened ? 'lost' : 'different-network')
    }
    dc.onmessage = (event: MessageEvent) => {
      lastHeardAt = Date.now()
      peerReady = true
      if (typeof event.data !== 'string') return
      let envelope: WireEnvelope
      try {
        envelope = JSON.parse(event.data) as WireEnvelope
      } catch {
        return
      }
      if (envelope.kind !== 'ping') {
        if (!opened) {
          if (pendingBeforeOpen.length < 50) pendingBeforeOpen.push(envelope)
        } else {
          onMessage(envelope.kind, envelope.payload)
        }
      }
      maybeOpen()
    }
    if (dc.readyState === 'open') void handleChannelOpen()
  }

  function sendEnvelope(envelope: WireEnvelope): boolean {
    if (!channel || channel.readyState !== 'open') return false
    try {
      channel.send(JSON.stringify(envelope))
      return true
    } catch {
      return false
    }
  }

  pc.ondatachannel = (event) => wireChannel(event.channel)
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') finish(opened ? 'lost' : 'different-network')
  }

  async function publishLocalDescription(): Promise<void> {
    await waitForIceGathering(pc)
    if (closed || !pc.localDescription) return
    onLocalDescription(filterDescription(pc.localDescription.toJSON()))
  }

  return {
    async startAsOfferer() {
      try {
        wireChannel(pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true }))
        await pc.setLocalDescription(await pc.createOffer())
        await publishLocalDescription()
      } catch (err) {
        console.error('[remote-webrtc] no se pudo crear la oferta:', err)
        finish('closed')
      }
    },
    async acceptOffer(sdp) {
      try {
        await pc.setRemoteDescription(filterDescription(sdp))
        remoteDescriptionSet = true
        startConnectTimer()
        await pc.setLocalDescription(await pc.createAnswer())
        await publishLocalDescription()
      } catch (err) {
        console.error('[remote-webrtc] no se pudo responder la oferta:', err)
        finish('closed')
      }
    },
    async acceptAnswer(sdp) {
      if (remoteDescriptionSet || closed) return
      try {
        remoteDescriptionSet = true
        await pc.setRemoteDescription(filterDescription(sdp))
        startConnectTimer()
      } catch (err) {
        console.error('[remote-webrtc] no se pudo aplicar la respuesta:', err)
        finish('closed')
      }
    },
    hasRemoteDescription: () => remoteDescriptionSet,
    isOpen: () => opened && !closed && channel?.readyState === 'open',
    send(kind, payload) {
      if (!opened || closed) return false
      return sendEnvelope({ kind, payload })
    },
    close() {
      finish('closed')
    },
  }
}
