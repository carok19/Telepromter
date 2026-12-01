// Señalización del control remoto: el "primer saludo" entre el
// teleprompter y el celular que hace de control, para que puedan abrir
// después una conexión directa por la red local (ver remoteWebrtc.ts).
//
// Por qué existe: un navegador no puede descubrir por sí solo a otro
// dispositivo de la misma WiFi (no puede escuchar en un puerto ni hacer
// broadcast en la red). Para intercambiar la oferta/respuesta de WebRTC
// hace falta un punto de encuentro. Antes eso era una base de datos propia
// en Supabase (que además se "dormía" por inactividad); ahora son varios
// relays públicos de Nostr a la vez, con eventos EFÍMEROS (los relays los
// reenvían a quien esté escuchando en ese momento y no los guardan).
//
// Qué viaja por acá y qué no:
//   - SOLO la negociación (oferta/respuesta de WebRTC, "ocupado",
//     "sesión terminada"): un puñado de mensajes chicos al emparejar o al
//     reconectar. Los comandos (play/pausa/velocidad...) y el estado de
//     reproducción NUNCA pasan por acá: van por el DataChannel directo, por
//     la WiFi, sin salir a internet.
//   - Todo va cifrado (AES-GCM) con una clave derivada del código secreto
//     del QR — los relays solo ven bytes opacos y un "tema" que es un hash
//     de ese código, nunca el código en sí.
//   - Aunque alguien leyera el QR desde otra ciudad, no podría controlar
//     nada: la conexión directa solo se permite entre direcciones de red
//     local (ver remoteWebrtc.ts), así que la negociación falla sola.
//
// Se conecta a varios relays en paralelo y publica en todos: alcanza con
// que UNO funcione para los dos dispositivos. Si se cae uno, los demás
// siguen; si se caen todos (sin internet), se reintenta con espera
// creciente y se reconecta apenas vuelve la red o la pantalla.
import { schnorr } from '@noble/secp256k1'

// Elegidos de los relays que hoy aceptan eventos efímeros sin registro ni
// prueba de trabajo. Se pueden reemplazar sin tocar código definiendo
// VITE_REMOTE_SIGNALING_RELAYS (lista separada por comas de URLs wss://).
const DEFAULT_RELAYS = [
  'wss://relay.primal.net',
  'wss://relay.snort.social',
  'wss://relay.nostr.net',
  'wss://nostr-pub.wellorder.net',
  'wss://relay.ditto.pub',
  'wss://yabu.me',
  'wss://relay.damus.io',
]

function getRelayUrls(): string[] {
  const fromEnv = import.meta.env.VITE_REMOTE_SIGNALING_RELAYS
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    const urls = fromEnv
      .split(',')
      .map((u) => u.trim())
      .filter((u) => /^wss?:\/\//.test(u))
    if (urls.length > 0) return urls
  }
  return DEFAULT_RELAYS
}

export type SignalingStatus = 'connecting' | 'online' | 'offline'

export interface SignalingRoom {
  publish(message: object): void
  status(): SignalingStatus
  // Fuerza un reintento inmediato de los relays caídos (p. ej. al volver
  // la pantalla o la red) en vez de esperar el backoff.
  wake(): void
  close(): void
}

interface OpenSignalingRoomOptions {
  secret: string
  onMessage: (message: unknown) => void
  onStatus?: (status: SignalingStatus) => void
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))
}

// Mismo criterio que usa Trystero: reparte los temas entre los 10000 kinds
// efímeros (20000–29999) en vez de usar siempre el mismo — algunos relays
// limitan por kind.
function topicToKind(topic: string): number {
  let h = 2166136261
  for (let i = 0; i < topic.length; i++) h = Math.imul(h ^ topic.charCodeAt(i), 16777619)
  return ((h >>> 0) % 10000) + 20000
}

const SUBSCRIBE_SINCE_SKEW_S = 60
const MAX_SEEN_EVENTS = 500
const MAX_QUEUE_AGE_MS = 15_000
const MAX_BACKOFF_MS = 30_000

interface RelayConnection {
  url: string
  socket: WebSocket | null
  open: boolean
  backoffMs: number
  retryTimer: ReturnType<typeof setTimeout> | null
}

export async function openSignalingRoom({ secret, onMessage, onStatus }: OpenSignalingRoomOptions): Promise<SignalingRoom> {
  const topic = toHex(await sha256(`robress-remote/topic/v1:${secret}`))
  const kind = topicToKind(topic)
  const key = await crypto.subtle.importKey(
    'raw',
    (await sha256(`robress-remote/key/v1:${secret}`)) as BufferSource,
    'AES-GCM',
    false,
    ['encrypt', 'decrypt'],
  )
  // Identidad descartable por pestaña: los relays exigen eventos firmados,
  // pero esta firma no identifica a nadie (se genera nueva en cada carga).
  const { secretKey, publicKey } = schnorr.keygen()
  const pubkey = toHex(publicKey)
  const subId = toHex(crypto.getRandomValues(new Uint8Array(8)))

  let closed = false
  let lastStatus: SignalingStatus = 'connecting'
  const seen = new Set<string>()
  // Mensajes publicados mientras ningún relay estaba abierto todavía (el
  // primerísimo instante tras abrir la sala) — se mandan al abrir, salvo
  // que ya sean viejos.
  const queue: { at: number; frame: string }[] = []

  const relays: RelayConnection[] = getRelayUrls().map((url) => ({
    url,
    socket: null,
    open: false,
    backoffMs: 1000,
    retryTimer: null,
  }))

  function computeStatus(): SignalingStatus {
    if (relays.some((r) => r.open)) return 'online'
    if (relays.some((r) => r.socket && r.socket.readyState === WebSocket.CONNECTING)) return 'connecting'
    return 'offline'
  }

  function updateStatus(): void {
    const next = computeStatus()
    if (next === lastStatus) return
    lastStatus = next
    onStatus?.(next)
  }

  async function handleEvent(event: { id?: string; pubkey?: string; content?: string; tags?: unknown[] }) {
    if (!event.id || !event.content || event.pubkey === pubkey) return
    if (seen.has(event.id)) return
    seen.add(event.id)
    if (seen.size > MAX_SEEN_EVENTS) {
      const first = seen.values().next().value
      if (first) seen.delete(first)
    }
    const hasTopic = Array.isArray(event.tags) && event.tags.some((t) => Array.isArray(t) && t[0] === 'x' && t[1] === topic)
    if (!hasTopic) return
    try {
      const raw = fromBase64(event.content)
      const iv = raw.slice(0, 12)
      const data = raw.slice(12)
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data)
      if (closed) return
      onMessage(JSON.parse(decoder.decode(plain)))
    } catch {
      // No es nuestro (otra sesión que cayó en el mismo kind/tema por
      // casualidad) o está corrupto: se descarta en silencio.
    }
  }

  function connect(relay: RelayConnection): void {
    if (closed) return
    if (relay.retryTimer) {
      clearTimeout(relay.retryTimer)
      relay.retryTimer = null
    }
    let socket: WebSocket
    try {
      socket = new WebSocket(relay.url)
    } catch {
      scheduleReconnect(relay)
      return
    }
    relay.socket = socket
    updateStatus()

    socket.onopen = () => {
      if (closed || relay.socket !== socket) return
      relay.open = true
      relay.backoffMs = 1000
      const since = Math.max(0, Math.floor(Date.now() / 1000) - SUBSCRIBE_SINCE_SKEW_S)
      socket.send(JSON.stringify(['REQ', subId, { kinds: [kind], '#x': [topic], since }]))
      const now = Date.now()
      for (const item of queue) {
        if (now - item.at <= MAX_QUEUE_AGE_MS) socket.send(item.frame)
      }
      updateStatus()
    }
    socket.onmessage = (msg: MessageEvent) => {
      if (typeof msg.data !== 'string') return
      let parsed: unknown
      try {
        parsed = JSON.parse(msg.data)
      } catch {
        return
      }
      if (!Array.isArray(parsed)) return
      if (parsed[0] === 'EVENT' && parsed[1] === subId && parsed[2] && typeof parsed[2] === 'object') {
        void handleEvent(parsed[2] as Parameters<typeof handleEvent>[0])
      } else if (parsed[0] === 'CLOSED' && parsed[1] === subId) {
        // El relay cortó la suscripción (límite, reinicio): se cierra el
        // socket para volver a entrar limpio con backoff.
        try {
          socket.close()
        } catch {
          /* ya cerrado */
        }
      }
      // OK / EOSE / NOTICE / AUTH: nada que hacer para efímeros.
    }
    socket.onclose = () => {
      if (relay.socket !== socket) return
      relay.open = false
      relay.socket = null
      updateStatus()
      scheduleReconnect(relay)
    }
    socket.onerror = () => {
      // onclose llega igual a continuación; ahí se reprograma.
    }
  }

  function scheduleReconnect(relay: RelayConnection): void {
    if (closed || relay.retryTimer) return
    const delay = relay.backoffMs
    relay.backoffMs = Math.min(relay.backoffMs * 2, MAX_BACKOFF_MS)
    relay.retryTimer = setTimeout(() => {
      relay.retryTimer = null
      connect(relay)
    }, delay)
  }

  function wake(): void {
    if (closed) return
    for (const relay of relays) {
      if (!relay.socket) {
        relay.backoffMs = 1000
        connect(relay)
      }
    }
  }

  const onOnline = () => wake()
  const onVisible = () => {
    if (document.visibilityState === 'visible') wake()
  }
  window.addEventListener('online', onOnline)
  document.addEventListener('visibilitychange', onVisible)

  relays.forEach(connect)

  async function buildFrame(message: object): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const cipher = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(message))),
    )
    const payload = new Uint8Array(iv.length + cipher.length)
    payload.set(iv, 0)
    payload.set(cipher, iv.length)
    const content = toBase64(payload)
    const created_at = Math.floor(Date.now() / 1000)
    const tags = [['x', topic]]
    const id = await sha256(JSON.stringify([0, pubkey, created_at, kind, tags, content]))
    const sig = await schnorr.signAsync(id, secretKey)
    return JSON.stringify(['EVENT', { id: toHex(id), pubkey, created_at, kind, tags, content, sig: toHex(sig) }])
  }

  return {
    publish(message) {
      if (closed) return
      void buildFrame(message)
        .then((frame) => {
          if (closed) return
          const now = Date.now()
          queue.push({ at: now, frame })
          while (queue.length > 0 && now - queue[0].at > MAX_QUEUE_AGE_MS) queue.shift()
          for (const relay of relays) {
            if (relay.open && relay.socket) {
              try {
                relay.socket.send(frame)
              } catch {
                /* se reintenta con el próximo envío */
              }
            }
          }
        })
        .catch((err) => console.error('[remote-signaling] no se pudo armar el mensaje:', err))
    },
    status: () => lastStatus,
    wake,
    close() {
      if (closed) return
      closed = true
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisible)
      for (const relay of relays) {
        if (relay.retryTimer) clearTimeout(relay.retryTimer)
        relay.retryTimer = null
        const socket = relay.socket
        relay.socket = null
        relay.open = false
        if (socket) {
          try {
            if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(['CLOSE', subId]))
            socket.close()
          } catch {
            /* ya cerrado */
          }
        }
      }
    },
  }
}
