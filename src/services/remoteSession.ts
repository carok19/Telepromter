// Control remoto (F8) — SOLO por la red local, sin base de datos.
//
// Antes: la sesión vivía en una tabla de Supabase y los comandos podían
// viajar por internet (Realtime). Eso tenía dos problemas reportados: lag
// (todo iba y volvía por la nube) y que cualquiera con el QR podía
// controlar el teleprompter desde cualquier lugar. Además el proyecto de
// Supabase se "dormía" por inactividad y el control dejaba de funcionar.
//
// Ahora:
//   - La sesión es solo un código secreto aleatorio que genera el propio
//     teleprompter (va en el QR). No hay nada guardado en ningún servidor.
//   - Los comandos y el estado de reproducción viajan EXCLUSIVAMENTE por
//     una conexión directa WebRTC limitada a direcciones de red local (ver
//     remoteWebrtc.ts): si los dos celulares no están en la misma WiFi, la
//     conexión no se abre y el control no funciona — a propósito.
//   - Para el primer contacto (intercambiar oferta/respuesta de WebRTC) se
//     usan relays públicos, cifrado con el código del QR (ver
//     remoteSignaling.ts). Es un puñado de mensajes al emparejar o
//     reconectar; nunca comandos.
//
// La forma pública (nombres/firmas que consumen remoteStore.ts,
// TeleprompterPage, RemoteControlPage y PairingModal) se mantiene casi
// igual que con Supabase; ver más abajo los pocos cambios.
import { CALIBRATION_RANGES, type MirrorMode, type TextAlign } from '../engine/calibrationEngine'
import type { TeleprompterStatus } from '../engine/teleprompterEngine'
import { openSignalingRoom, type SignalingRoom, type SignalingStatus } from './remoteSignaling'
import { createPeerLink, isWebrtcSupported, type PeerLink, type RemoteWireEvent } from './remoteWebrtc'

export type RemoteSessionStatus = 'waiting' | 'paired' | 'ended'

// Rango de velocidad válido — único lugar donde vive este número: tanto
// TeleprompterPage (footer + comando remoto entrante) como RemoteControlPage
// (botones ±/edición táctil) lo importan de acá en vez de repetirlo.
export const MIN_REMOTE_WPM = 40
export const MAX_REMOTE_WPM = 300

// Valida y clampea un wpm recibido en un comando 'setSpeed': el host NUNCA
// confía en el valor tal cual lo manda el remoto. Devuelve `null` si no es
// un número finito (el comando se descarta por completo, no se aplica nada);
// si es un número, lo clampea al rango válido en vez de descartarlo —
// alguien manteniendo presionado + más allá del límite no debe "perder" el
// comando, solo quedarse en el tope.
export function clampRemoteWpm(value: number | string | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.min(MAX_REMOTE_WPM, Math.max(MIN_REMOTE_WPM, value))
}

// Feature A (barra de progreso arrastrable) — valida 'seekToProgress' con el
// mismo principio que clampRemoteWpm: el host nunca confía en el valor tal
// cual. El remoto ya manda progreso normalizado (0-1), nunca píxeles (cada
// host puede tener una geometría distinta), así que acá solo hace falta
// descartar valores no numéricos y clampear al rango válido.
export function clampSeekProgress(value: number | string | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.min(1, Math.max(0, value))
}

// B.2 — valida el id de guion que pide un comando 'loadScript'. Solo
// descarta lo obviamente inválido (no numérico); la existencia REAL del
// guion y si sigue guardado (no un borrador) no puede comprobarse acá —
// este archivo se mantiene sin dependencias de Dexie/IndexedDB a
// propósito, para poder probar sus validadores standalone con jiti — esa
// parte la hace el host con una consulta async antes de navegar (ver
// TeleprompterPage.tsx), y avisa con publishNotice() si ya no existe.
export function parseScriptIdCommand(value: number | string | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return value
}

// F8.4 parte A agrega 'seekForward'/'seekBack' (avanzar/retroceder una
// cantidad fija de segundos de lectura, interpretada por el HOST con su
// propia velocidad — nunca en píxeles) y 'setSpeed' (cambiar la velocidad
// a un wpm objetivo, que el host vuelve a clampear/validar antes de
// aplicar; ver el `value` de RemoteCommand). F8.4 parte B agrega
// 'setCalibration' (tamaño de letra/margen/interlineado/alineación/espejo
// en vivo — ver `param`/`value` y validateCalibrationCommand()). Feature A
// (barra de progreso arrastrable) agrega 'seekToProgress': igual que
// seekForward/seekBack, viaja como progreso normalizado (0-1), nunca
// píxeles — ver clampSeekProgress(). B.2 agrega 'loadScript': `value` es
// el id (número) del guion que el remoto pide abrir — ver
// parseScriptIdCommand() para la validación sintáctica; si ese guion
// existe de verdad y sigue guardado (no un borrador) se comprueba aparte,
// del lado del host, con una consulta a Dexie (ver TeleprompterPage.tsx).
export type RemoteCommandType =
  | 'play'
  | 'pause'
  | 'toggle'
  | 'reset'
  | 'seekForward'
  | 'seekBack'
  | 'setSpeed'
  | 'setCalibration'
  | 'seekToProgress'
  | 'loadScript'

export interface RemoteCommand {
  type: RemoteCommandType
  // Único por cada envío (incluso si dos pulsaciones seguidas son del mismo
  // tipo) — así el host puede distinguir "comando nuevo" de una
  // notificación repetida del mismo mensaje.
  commandId: string
  issuedAt: number
  // Id del remoto que lo mandó. El host lo compara contra el remoto
  // actualmente autorizado (el que está conectado por la red local) y descarta cualquier comando que
  // no coincida — así un tercero que de algún modo llegue a este canal no
  // puede inyectar comandos.
  senderId: string
  // 'setSpeed' (wpm objetivo, número) y 'setCalibration' (según `param`,
  // número o el valor exacto de un enum como texto) lo usan. El host NUNCA
  // confía en este valor tal cual: lo descarta si no pasa la validación
  // correspondiente (clampRemoteWpm / validateCalibrationCommand) antes de
  // aplicarlo.
  value?: number | string
  // Solo lo usa 'setCalibration' — cuál de los ajustes en vivo cambiar.
  // Ver CALIBRATION_PARAMS/validateCalibrationCommand: cualquier otro
  // string se descarta, nunca se aplica "lo que se pueda".
  param?: CalibrationParam
}

// ---------------------------------------------------------------------
// F8.4 parte B: ajustes de calibración en vivo desde el remoto.
// ---------------------------------------------------------------------
// readingZoneEnabled/Center: el indicador de Señal vive en
// CalibrationSettings como un objeto anidado (`readingZone: {enabled,
// center}`), pero el protocolo remoto (como el resto de estos params) es
// plano — quien aplica el comando (TeleprompterPage) sabe mapear estos dos
// a `readingZone.*`. readingZoneEnabled viaja como número (0|1), no
// boolean: `RemoteCommand.value` solo admite `number | string`, igual que
// el resto de los params de acá.
const CALIBRATION_PARAMS = [
  'fontSize',
  'maxWidth',
  'lineHeight',
  'mirror',
  'textAlign',
  'readingZoneEnabled',
  'readingZoneCenter',
] as const
export type CalibrationParam = (typeof CALIBRATION_PARAMS)[number]

const MIRROR_VALUES: readonly MirrorMode[] = ['none', 'horizontal', 'vertical']
const TEXT_ALIGN_VALUES: readonly TextAlign[] = ['script', 'left', 'center', 'right']

// Snapshot de solo lectura publicado por el host para que el remoto vea el
// valor REAL vigente (no lo que el usuario del remoto cree haber tocado) —
// mismo espíritu que RemotePlayback, pero para calibración.
export interface RemoteCalibration {
  fontSize: number
  maxWidth: number
  lineHeight: number
  textAlign: TextAlign
  mirror: MirrorMode
  readingZoneEnabled: boolean
  readingZoneCenter: number
  updatedAt: number
}

// Lista blanca de `param` + validación por tipo — cualquier otra cosa
// (param desconocido, número no finito donde se espera número, string
// fuera del enum exacto) hace que el comando se descarte COMPLETO, nunca
// se aplica una versión parcial o "corregida" de un valor inválido salvo
// el clamp de rango para los numéricos (mantenerse en el límite en vez de
// perder el comando si alguien mantiene presionado más allá del tope, tal
// como ya hace clampRemoteWpm).
export function validateCalibrationCommand(
  param: string | undefined,
  value: number | string | undefined,
): { param: CalibrationParam; value: number | MirrorMode | TextAlign } | null {
  if (!CALIBRATION_PARAMS.includes(param as CalibrationParam)) return null
  const validParam = param as CalibrationParam

  if (validParam === 'mirror') {
    return MIRROR_VALUES.includes(value as MirrorMode) ? { param: validParam, value: value as MirrorMode } : null
  }
  if (validParam === 'textAlign') {
    return TEXT_ALIGN_VALUES.includes(value as TextAlign)
      ? { param: validParam, value: value as TextAlign }
      : null
  }
  // readingZoneEnabled es el único booleano del protocolo — viaja como 0|1
  // (no boolean: ver el comentario de CALIBRATION_PARAMS) y se valida
  // exigiendo exactamente uno de esos dos números, nunca "cualquier
  // truthy/falsy".
  if (validParam === 'readingZoneEnabled') {
    return value === 0 || value === 1 ? { param: validParam, value } : null
  }
  // Numérico: fontSize | maxWidth | lineHeight | readingZoneCenter.
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const range = CALIBRATION_RANGES[validParam]
  return { param: validParam, value: Math.min(range.max, Math.max(range.min, value)) }
}

// Snapshot de solo lectura para el remoto: nunca incluye posición en
// píxeles, geometría ni nada dependiente del tamaño de pantalla del host.
export interface RemotePlayback {
  engineStatus: TeleprompterStatus
  progress: number
  wpm: number
  pausedByMarker: boolean
  updatedAt: number
  // B.1: cuando el host cambia de guion sin cortar el emparejamiento (la
  // sesión sobrevive el cambio — ver TeleprompterPage.tsx), el título fijado
  // al crear la sesión queda desactualizado. Es puramente cosmético, así
  // que se republica acá, junto al snapshot de reproducción, y
  // subscribeToSession lo aplica sobre `scriptTitle` del lado del remoto.
  // Opcional: mientras el guion nuevo todavía no terminó de cargar, se
  // publica sin este campo (undefined), y subscribeToSession lo ignora en
  // vez de borrar el título vigente.
  scriptTitle?: string
  // B.2: id real del guion que se está mostrando ahora — a diferencia de
  // scriptTitle (cosmético, puede repetirse entre guiones), esto es lo
  // que el remoto usa para marcar cuál está resaltado en la lista y
  // calcular "Siguiente guion" dentro de la misma carpeta. Mismo criterio
  // que scriptTitle: ausente mientras el guion nuevo todavía no cargó.
  scriptId?: number
}

// ---------------------------------------------------------------------
// B.2/B.3 — HOST → REMOTE: lista de guiones para elegir, agrupada por
// carpeta, y avisos puntuales (p. ej. "ese guion ya no existe").
// ---------------------------------------------------------------------
export interface RemoteScriptListItem {
  id: number
  // Ya truncado y nunca vacío ("Sin título" en vez de "") antes de
  // publicarse — ver TeleprompterPage.tsx. Solo guiones GUARDADOS llegan
  // acá (nunca un borrador: el remoto no debería poder abrir algo que ni
  // siquiera aparece en Mis guiones del host).
  title: string
}

export interface RemoteScriptFolder {
  // `null` = el bucket "Sin carpeta" (no una fila real en la tabla de
  // carpetas) — mismo criterio que ya usa LibraryPage.
  id: number | null
  name: string
  scripts: RemoteScriptListItem[]
}

export type RemoteScriptList = RemoteScriptFolder[]

// Aviso puntual del host al remoto que no necesita persistir en ningún
// campo de estado de reproducción/calibración — por ahora solo lo usa
// 'loadScript' cuando el guion pedido ya no existe. `at` (no un booleano)
// para que el remoto pueda detectar "llegó uno nuevo" incluso si el
// mensaje es idéntico al anterior.
export interface RemoteNotice {
  message: string
  at: number
}


// Por qué el remoto todavía no está conectado — para mostrar un mensaje
// útil en vez de un "Conectando..." eterno:
//   - 'not-found': no respondió ningún teleprompter (no está abierto en la
//     pantalla de control remoto, o el código es de una sesión ya cerrada).
//   - 'different-network': el teleprompter respondió, pero los dos
//     dispositivos no se ven por la red local → no están en la misma WiFi
//     (o la red aísla a los clientes entre sí). Del lado del host indica
//     que un celular intentó conectarse desde otra red.
//   - 'occupied': ya hay otro control conectado a este teleprompter.
//   - 'no-internet': no se pudo llegar a ningún relay para el primer
//     contacto.
export type RemoteConnectionIssue = 'not-found' | 'different-network' | 'occupied' | 'no-internet'

export interface RemoteSession {
  // Id del remoto autorizado (el último que se conectó por la red local),
  // o null si todavía no se conectó ninguno. Del lado del remoto es su
  // propio id.
  remoteUid: string | null
  // true mientras la conexión directa con ese remoto está abierta.
  remoteConnected: boolean
  // Lo usa el REMOTO: true mientras la conexión directa con el
  // teleprompter está abierta. El host siempre se ve a sí mismo presente.
  hostPresent: boolean
  status: RemoteSessionStatus
  // Cosmético únicamente: nunca se manda el contenido del guion.
  scriptTitle: string
  connectionIssue: RemoteConnectionIssue | null
  command?: RemoteCommand | null
  playback?: RemotePlayback | null
  calibration?: RemoteCalibration | null
  // B.3: última lista de guiones publicada por el host, agrupada por
  // carpeta. B.2: último aviso puntual (p. ej. "el guion pedido ya no
  // existe").
  scriptList?: RemoteScriptList | null
  notice?: RemoteNotice | null
}

// ---------------------------------------------------------------------
// Ids aleatorios. crypto.getRandomValues() en vez de crypto.randomUUID()
// por compatibilidad más amplia (algunos WebViews que abren el QR no
// tienen randomUUID).
// ---------------------------------------------------------------------
function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  return bytes
}

function generateRandomId(): string {
  return Array.from(randomBytes(16), (b) => b.toString(16).padStart(2, '0')).join('')
}

// Código de sesión: 128 bits aleatorios en base64url (22 caracteres). Es a
// la vez el "nombre" de la sala de señalización y la clave de cifrado de
// esos mensajes (ver remoteSignaling.ts) — nunca sale del QR/enlace.
function generateSessionId(): string {
  let binary = ''
  for (const b of randomBytes(16)) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function isValidSessionId(sessionId: string): boolean {
  return /^[A-Za-z0-9_-]{16,64}$/.test(sessionId)
}

const REMOTE_CLIENT_ID_STORAGE_KEY = 'robress:remoteClientId'

// Persistido en localStorage: si el remoto recarga la página, el host lo
// reconoce como el mismo control y no como uno nuevo.
export function getRemoteClientId(): string {
  try {
    const stored = window.localStorage.getItem(REMOTE_CLIENT_ID_STORAGE_KEY)
    if (stored) return stored
  } catch {
    // localStorage puede no estar disponible (modo privado, permisos).
  }
  const id = generateRandomId()
  try {
    window.localStorage.setItem(REMOTE_CLIENT_ID_STORAGE_KEY, id)
  } catch {
    // Sin persistencia: se sigue con un id en memoria.
  }
  return id
}

// crypto.subtle solo existe en contextos seguros (HTTPS o localhost): si
// alguien abre la app por http://<ip-local>, el control remoto no está
// disponible y se dice claramente en vez de fallar a medias.
export function isRemoteControlSupported(): boolean {
  return (
    isWebrtcSupported() &&
    typeof WebSocket !== 'undefined' &&
    typeof crypto !== 'undefined' &&
    typeof crypto.subtle !== 'undefined'
  )
}

const UNSUPPORTED_ERROR = 'Este navegador no permite el control remoto (hace falta abrir la app por https).'

// ---------------------------------------------------------------------
// Mensajes de señalización (viajan cifrados por los relays — ver
// remoteSignaling.ts). Solo negociación, nunca comandos.
// ---------------------------------------------------------------------
type SignalMessage =
  | { t: 'offer'; from: string; conn: string; sdp: RTCSessionDescriptionInit }
  | { t: 'answer'; to: string; conn: string; sdp: RTCSessionDescriptionInit; title: string }
  | { t: 'occupied'; to: string; conn: string }
  | { t: 'ended' }

function isSdp(value: unknown): value is RTCSessionDescriptionInit {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as RTCSessionDescriptionInit).type === 'string' &&
    typeof (value as RTCSessionDescriptionInit).sdp === 'string'
  )
}

function parseSignal(raw: unknown): SignalMessage | null {
  if (typeof raw !== 'object' || raw === null) return null
  const m = raw as Record<string, unknown>
  switch (m.t) {
    case 'offer':
      return typeof m.from === 'string' && typeof m.conn === 'string' && isSdp(m.sdp)
        ? { t: 'offer', from: m.from, conn: m.conn, sdp: m.sdp }
        : null
    case 'answer':
      return typeof m.to === 'string' && typeof m.conn === 'string' && isSdp(m.sdp)
        ? { t: 'answer', to: m.to, conn: m.conn, sdp: m.sdp, title: typeof m.title === 'string' ? m.title : '' }
        : null
    case 'occupied':
      return typeof m.to === 'string' && typeof m.conn === 'string' ? { t: 'occupied', to: m.to, conn: m.conn } : null
    case 'ended':
      return { t: 'ended' }
    default:
      return null
  }
}

// ---------------------------------------------------------------------
// Una entrada por sesión y por pestaña (host o remoto). Vive en este
// módulo, fuera de React: el host la mantiene mientras exista la sesión
// (sobrevive el desmontaje de TeleprompterPage al cambiar de guion o ir a
// Ayuda, sin cortar la conexión); el remoto, mientras alguien esté
// suscripto (RemoteControlPage montada).
// ---------------------------------------------------------------------
type HostCachedKind = 'playback' | 'calibration' | 'scriptList'

interface SessionEntry {
  sessionId: string
  role: 'host' | 'remote'
  clientId: string
  state: RemoteSession
  listeners: Set<(session: RemoteSession | null) => void>
  signaling: SignalingRoom | null
  signalingReady: Promise<SignalingRoom | null>
  signalingStatus: SignalingStatus
  link: PeerLink | null
  linkConn: string | null
  destroyed: boolean
  timers: Set<ReturnType<typeof setTimeout>>
  // Host: último snapshot de cada tipo, para reenviarlo apenas se
  // (re)conecta un remoto — así ve el estado real al instante aunque el
  // teleprompter esté en pausa y no publique nada nuevo.
  cachedPayloads: Partial<Record<HostCachedKind, unknown>>
  lastAnswer: { conn: string; message: SignalMessage } | null
  // Remoto
  searchStartedAt: number
  offerMessage: SignalMessage | null
  offerRepublishCount: number
  offerTimer: ReturnType<typeof setTimeout> | null
  attemptTimer: ReturnType<typeof setTimeout> | null
  rotateTimer: ReturnType<typeof setTimeout> | null
  issueInterval: ReturnType<typeof setInterval> | null
  idleCleanupTimer: ReturnType<typeof setTimeout> | null
  onVisibility: (() => void) | null
}

const registry = new Map<string, SessionEntry>()

function initialState(partial: Partial<RemoteSession>): RemoteSession {
  return {
    remoteUid: null,
    remoteConnected: false,
    hostPresent: false,
    status: 'waiting',
    scriptTitle: '',
    connectionIssue: null,
    command: null,
    playback: null,
    calibration: null,
    scriptList: null,
    notice: null,
    ...partial,
  }
}

function update(entry: SessionEntry, patch: Partial<RemoteSession>): void {
  if (entry.destroyed) return
  entry.state = { ...entry.state, ...patch }
  const snapshot = entry.state
  entry.listeners.forEach((fn) => fn(snapshot))
}

function later(entry: SessionEntry, fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    entry.timers.delete(timer)
    if (!entry.destroyed) fn()
  }, ms)
  entry.timers.add(timer)
  return timer
}

function clearLater(entry: SessionEntry, timer: ReturnType<typeof setTimeout> | null): null {
  if (timer) {
    clearTimeout(timer)
    entry.timers.delete(timer)
  }
  return null
}

function createEntry(sessionId: string, role: 'host' | 'remote', state: RemoteSession): SessionEntry {
  return {
    sessionId,
    role,
    clientId: getRemoteClientId(),
    state,
    listeners: new Set(),
    signaling: null,
    signalingReady: Promise.resolve(null),
    signalingStatus: 'connecting',
    link: null,
    linkConn: null,
    destroyed: false,
    timers: new Set(),
    cachedPayloads: {},
    lastAnswer: null,
    searchStartedAt: Date.now(),
    offerMessage: null,
    offerRepublishCount: 0,
    offerTimer: null,
    attemptTimer: null,
    rotateTimer: null,
    issueInterval: null,
    idleCleanupTimer: null,
    onVisibility: null,
  }
}

function startSignaling(entry: SessionEntry, onSignal: (message: SignalMessage) => void): void {
  entry.signalingReady = openSignalingRoom({
    secret: entry.sessionId,
    onMessage: (raw) => {
      const message = parseSignal(raw)
      if (message && !entry.destroyed) onSignal(message)
    },
    onStatus: (status) => {
      entry.signalingStatus = status
    },
  }).then(
    (room) => {
      if (entry.destroyed) {
        room.close()
        return null
      }
      entry.signaling = room
      return room
    },
    (err) => {
      console.error('[remote] no se pudo abrir la señalización:', err)
      return null
    },
  )
}

function publishSignal(entry: SessionEntry, message: SignalMessage): void {
  void entry.signalingReady.then((room) => {
    if (room && !entry.destroyed) room.publish(message)
  })
}

// Cierra el enlace actual SIN disparar la lógica de "se perdió la
// conexión": se suelta la referencia antes de cerrar, así el onClose del
// propio enlace (que compara contra entry.link) no hace nada.
function closeLink(entry: SessionEntry): void {
  const link = entry.link
  entry.link = null
  entry.linkConn = null
  link?.close()
}

function destroyEntry(entry: SessionEntry): void {
  if (entry.destroyed) return
  closeLink(entry)
  entry.destroyed = true
  entry.timers.forEach((t) => clearTimeout(t))
  entry.timers.clear()
  if (entry.issueInterval) clearInterval(entry.issueInterval)
  entry.issueInterval = null
  if (entry.onVisibility) document.removeEventListener('visibilitychange', entry.onVisibility)
  entry.onVisibility = null
  entry.signaling?.close()
  void entry.signalingReady.then((room) => room?.close())
  if (registry.get(entry.sessionId) === entry) registry.delete(entry.sessionId)
}

// ---------------------------------------------------------------------
// HOST (teleprompter)
// ---------------------------------------------------------------------
// {sessionId, título, remoto autorizado} sobrevive una recarga completa de
// la pestaña: si el teleprompter se recarga, el remoto vuelve a conectarse
// solo, sin escanear el QR de nuevo (B.4). Clave nueva (v1 LAN): una
// sesión guardada por la versión anterior (Supabase) no sirve acá.
const HOST_SESSION_STORAGE_KEY = 'robress:hostLanSession:v1'
const LEGACY_HOST_SESSION_STORAGE_KEY = 'robress:hostRemoteSession'
// Pasado este tiempo, una sesión guardada no se retoma: la próxima vez que
// se toque "Control remoto" se genera un código nuevo.
const SESSION_TTL_MS = 12 * 60 * 60 * 1000

interface StoredHostSession {
  sessionId: string
  createdAt: number
  title: string
  remoteId: string | null
}

function saveHostSession(stored: StoredHostSession): void {
  try {
    window.localStorage.setItem(HOST_SESSION_STORAGE_KEY, JSON.stringify(stored))
  } catch {
    // Sin persistencia: una recarga pide "Control remoto" desde cero.
  }
}

function readStoredHostSession(): StoredHostSession | null {
  try {
    window.localStorage.removeItem(LEGACY_HOST_SESSION_STORAGE_KEY)
    const raw = window.localStorage.getItem(HOST_SESSION_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredHostSession> | null
    if (
      parsed &&
      typeof parsed.sessionId === 'string' &&
      isValidSessionId(parsed.sessionId) &&
      typeof parsed.createdAt === 'number'
    ) {
      return {
        sessionId: parsed.sessionId,
        createdAt: parsed.createdAt,
        title: typeof parsed.title === 'string' ? parsed.title : '',
        remoteId: typeof parsed.remoteId === 'string' ? parsed.remoteId : null,
      }
    }
    return null
  } catch {
    return null
  }
}

function clearStoredHostSession(): void {
  try {
    window.localStorage.removeItem(HOST_SESSION_STORAGE_KEY)
  } catch {
    // Nada que limpiar.
  }
}

function setAuthorizedRemote(entry: SessionEntry, remoteId: string): void {
  if (entry.state.remoteUid === remoteId) return
  update(entry, { remoteUid: remoteId, status: entry.state.status === 'ended' ? 'ended' : 'paired' })
  const stored = readStoredHostSession()
  if (stored?.sessionId === entry.sessionId) saveHostSession({ ...stored, remoteId })
}

function isRemoteCommand(value: unknown): value is RemoteCommand {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as RemoteCommand).type === 'string' &&
    typeof (value as RemoteCommand).commandId === 'string' &&
    typeof (value as RemoteCommand).senderId === 'string'
  )
}

function handleHostSignal(entry: SessionEntry, message: SignalMessage): void {
  if (message.t !== 'offer') return
  const { from, conn, sdp } = message

  // El mismo intento ya se respondió: el remoto vuelve a mandar su oferta
  // mientras no ve la respuesta (pudo perderse en algún relay) — se
  // re-publica la misma respuesta en vez de empezar de nuevo.
  if (entry.link && entry.linkConn === conn) {
    if (entry.lastAnswer?.conn === conn) publishSignal(entry, entry.lastAnswer.message)
    return
  }

  // Un solo control a la vez: si ya hay OTRO conectado ahora mismo, se le
  // avisa al nuevo que está ocupado. Si el anterior ya no está conectado
  // (cambió de celular, borró datos), el nuevo toma su lugar.
  const authorized = entry.state.remoteUid
  if (authorized && authorized !== from && entry.link?.isOpen()) {
    publishSignal(entry, { t: 'occupied', to: from, conn })
    return
  }

  closeLink(entry)
  setAuthorizedRemote(entry, from)

  const link = createPeerLink({
    onLocalDescription: (answerSdp) => {
      if (entry.link !== link) return
      const answer: SignalMessage = { t: 'answer', to: from, conn, sdp: answerSdp, title: entry.state.scriptTitle }
      entry.lastAnswer = { conn, message: answer }
      publishSignal(entry, answer)
    },
    onOpen: () => {
      if (entry.link !== link) return
      update(entry, { remoteConnected: true, connectionIssue: null })
      // Estado inicial para el remoto recién conectado: lista, calibración
      // y reproducción, en ese orden (la lista es la más pesada).
      for (const kind of ['scriptList', 'calibration', 'playback'] as const) {
        const payload = entry.cachedPayloads[kind]
        if (payload !== undefined) link.send(kind, payload)
      }
    },
    onMessage: (kind, payload) => {
      if (entry.link !== link || kind !== 'command' || !isRemoteCommand(payload)) return
      update(entry, { command: payload })
    },
    onClose: (reason) => {
      if (entry.link !== link) return
      entry.link = null
      entry.linkConn = null
      update(entry, {
        remoteConnected: false,
        connectionIssue: reason === 'different-network' ? 'different-network' : entry.state.connectionIssue,
      })
    },
  })
  entry.link = link
  entry.linkConn = conn
  void link.acceptOffer(sdp)
}

function ensureHostEntry(sessionId: string, title: string, remoteId: string | null): SessionEntry {
  const existing = registry.get(sessionId)
  if (existing && existing.role === 'host' && !existing.destroyed) return existing
  if (existing) destroyEntry(existing)
  const entry = createEntry(
    sessionId,
    'host',
    initialState({
      remoteUid: remoteId,
      hostPresent: true,
      status: remoteId ? 'paired' : 'waiting',
      scriptTitle: title,
    }),
  )
  registry.set(sessionId, entry)
  startSignaling(entry, (message) => handleHostSignal(entry, message))
  return entry
}

// B.4: TeleprompterPage lo llama cada vez que se monta con un hostSessionId
// ya existente. La conexión vive en este módulo y sobrevive el desmontaje,
// así que normalmente no hay nada que hacer; solo recrea la entrada si por
// algún motivo no existe (p. ej. se cerró desde otro lado).
export function announceHostPresence(sessionId: string): void {
  if (registry.get(sessionId)?.role === 'host') return
  const stored = readStoredHostSession()
  const same = stored?.sessionId === sessionId
  ensureHostEntry(sessionId, same ? stored.title : '', same ? stored.remoteId : null)
}

export async function createSession(scriptTitle: string): Promise<{ sessionId: string | null; error: string | null }> {
  if (!isRemoteControlSupported()) return { sessionId: null, error: UNSUPPORTED_ERROR }
  const sessionId = generateSessionId()
  const title = scriptTitle.trim().slice(0, 200) || 'Sin título'
  saveHostSession({ sessionId, createdAt: Date.now(), title, remoteId: null })
  ensureHostEntry(sessionId, title, null)
  return { sessionId, error: null }
}

export async function endSession(sessionId: string): Promise<void> {
  const stored = readStoredHostSession()
  if (stored?.sessionId === sessionId) clearStoredHostSession()
  const entry = registry.get(sessionId)
  if (!entry || entry.role !== 'host') return
  // Avisar al remoto por los dos caminos (directo si está conectado, y por
  // la señalización por si justo estaba reconectando) y recién después
  // cerrar todo, dando un instante a que los mensajes salgan.
  entry.link?.send('ended', {})
  publishSignal(entry, { t: 'ended' })
  update(entry, { status: 'ended', remoteConnected: false })
  await new Promise((resolve) => setTimeout(resolve, 400))
  destroyEntry(entry)
}

export type ResumeHostSessionOutcome = 'resumed' | 'none' | 'dead'

export interface ResumeHostSessionResult {
  outcome: ResumeHostSessionOutcome
  sessionId: string | null
}

// B.4: se llama una vez al montar TeleprompterPage. Retoma (sin red, todo
// local) la sesión guardada por createSession, si no venció: mismo código,
// así el remoto se reconecta solo.
export async function resumeHostSession(): Promise<ResumeHostSessionResult> {
  const stored = readStoredHostSession()
  if (!stored) return { outcome: 'none', sessionId: null }
  if (Date.now() - stored.createdAt >= SESSION_TTL_MS) {
    clearStoredHostSession()
    return { outcome: 'dead', sessionId: null }
  }
  if (!isRemoteControlSupported()) return { outcome: 'none', sessionId: null }
  ensureHostEntry(stored.sessionId, stored.title, stored.remoteId)
  return { outcome: 'resumed', sessionId: stored.sessionId }
}

function sendHostPayload(sessionId: string, kind: HostCachedKind | 'notice', payload: unknown): void {
  const entry = registry.get(sessionId)
  if (!entry || entry.role !== 'host' || entry.destroyed) return
  if (kind !== 'notice') entry.cachedPayloads[kind] = payload
  entry.link?.send(kind, payload)
}

export async function publishPlayback(sessionId: string, playback: RemotePlayback): Promise<void> {
  sendHostPayload(sessionId, 'playback', playback)
}

// F8.4 parte B — HOST → REMOTE: el snapshot de calibración vigente (lo que
// el host efectivamente aplicó, nunca lo que el remoto pidió).
export async function publishCalibration(sessionId: string, calibration: RemoteCalibration): Promise<void> {
  sendHostPayload(sessionId, 'calibration', calibration)
}

// B.3 — HOST → REMOTE: la lista de guiones para elegir, agrupada por carpeta.
export async function publishScriptList(sessionId: string, list: RemoteScriptList): Promise<void> {
  sendHostPayload(sessionId, 'scriptList', list)
}

// B.2 — HOST → REMOTE: aviso puntual (p. ej. "ese guion ya no existe").
export async function publishNotice(sessionId: string, message: string): Promise<void> {
  const notice: RemoteNotice = { message, at: Date.now() }
  sendHostPayload(sessionId, 'notice', notice)
}

// ---------------------------------------------------------------------
// REMOTO (el celular que hace de control)
// ---------------------------------------------------------------------
// Cuánto se busca al teleprompter antes de mostrar "no se encontró" (se
// sigue buscando igual: si aparece después, conecta solo).
const NOT_FOUND_AFTER_MS = 12_000
const NO_INTERNET_AFTER_MS = 6000
// La oferta se vuelve a publicar mientras no llegue respuesta (el host
// puede abrir la pantalla después, o un relay perder el mensaje), cada vez
// más espaciado para no saturar los relays.
const OFFER_REPUBLISH_DELAYS_MS = [2500, 3000, 4000, 6000, 8000, 10_000]
// Cada tanto se descarta el intento sin respuesta y se arma uno nuevo, para
// no quedar colgado de una negociación vieja.
const OFFER_ROTATE_MS = 45_000
const RETRY_AFTER_LOST_MS = 800
const RETRY_AFTER_DIFFERENT_NETWORK_MS = 3000
const RETRY_AFTER_OCCUPIED_MS = 5000
const IDLE_REMOTE_CLEANUP_MS = 2000

function evaluateRemoteIssue(entry: SessionEntry): void {
  if (entry.destroyed || entry.state.status === 'ended' || entry.link?.isOpen()) return
  const issue = entry.state.connectionIssue
  if (issue === 'occupied' || issue === 'different-network') return
  const waited = Date.now() - entry.searchStartedAt
  let next: RemoteConnectionIssue | null = issue
  if (entry.signalingStatus === 'offline' && waited >= NO_INTERNET_AFTER_MS) next = 'no-internet'
  else if (waited >= NOT_FOUND_AFTER_MS) next = 'not-found'
  else if (issue === 'no-internet' && entry.signalingStatus !== 'offline') next = null
  if (next !== issue) update(entry, { connectionIssue: next })
}

function scheduleOfferRepublish(entry: SessionEntry): void {
  entry.offerTimer = clearLater(entry, entry.offerTimer)
  const delays = OFFER_REPUBLISH_DELAYS_MS
  const delay = delays[Math.min(entry.offerRepublishCount, delays.length - 1)]
  entry.offerTimer = later(
    entry,
    () => {
      entry.offerTimer = null
      if (!entry.link || entry.link.hasRemoteDescription() || !entry.offerMessage) return
      entry.offerRepublishCount += 1
      publishSignal(entry, entry.offerMessage)
      scheduleOfferRepublish(entry)
    },
    delay,
  )
}

function scheduleAttempt(entry: SessionEntry, delayMs: number): void {
  entry.attemptTimer = clearLater(entry, entry.attemptTimer)
  entry.attemptTimer = later(
    entry,
    () => {
      entry.attemptTimer = null
      startAttempt(entry)
    },
    delayMs,
  )
}

function handleRemoteEnded(entry: SessionEntry): void {
  update(entry, { status: 'ended', hostPresent: false, remoteConnected: false, connectionIssue: null })
  closeLink(entry)
  entry.timers.forEach((t) => clearTimeout(t))
  entry.timers.clear()
  if (entry.issueInterval) clearInterval(entry.issueInterval)
  entry.issueInterval = null
  entry.signaling?.close()
}

function handleRemoteWire(entry: SessionEntry, kind: RemoteWireEvent, payload: unknown): void {
  switch (kind) {
    case 'playback': {
      const playback = payload as RemotePlayback
      // B.1: scriptTitle solo viaja cuando el host ya sabe el título real
      // del guion nuevo — si todavía no cargó, no se pisa el vigente.
      update(entry, {
        playback,
        ...(typeof playback?.scriptTitle === 'string' ? { scriptTitle: playback.scriptTitle } : {}),
      })
      return
    }
    case 'calibration':
      update(entry, { calibration: payload as RemoteCalibration })
      return
    case 'scriptList':
      update(entry, { scriptList: payload as RemoteScriptList })
      return
    case 'notice':
      update(entry, { notice: payload as RemoteNotice })
      return
    case 'ended':
      handleRemoteEnded(entry)
      return
    case 'command':
      return // el remoto nunca recibe comandos
  }
}

function startAttempt(entry: SessionEntry): void {
  if (entry.destroyed || entry.state.status === 'ended') return
  if (entry.link?.isOpen()) return
  entry.attemptTimer = clearLater(entry, entry.attemptTimer)
  entry.offerTimer = clearLater(entry, entry.offerTimer)
  entry.rotateTimer = clearLater(entry, entry.rotateTimer)
  closeLink(entry)

  const conn = generateRandomId()
  entry.offerMessage = null
  entry.offerRepublishCount = 0

  const link = createPeerLink({
    onLocalDescription: (sdp) => {
      if (entry.link !== link) return
      entry.offerMessage = { t: 'offer', from: entry.clientId, conn, sdp }
      publishSignal(entry, entry.offerMessage)
      scheduleOfferRepublish(entry)
    },
    onOpen: () => {
      if (entry.link !== link) return
      entry.offerTimer = clearLater(entry, entry.offerTimer)
      entry.rotateTimer = clearLater(entry, entry.rotateTimer)
      update(entry, { hostPresent: true, remoteConnected: true, status: 'paired', connectionIssue: null })
    },
    onMessage: (kind, payload) => {
      if (entry.link !== link) return
      handleRemoteWire(entry, kind, payload)
    },
    onClose: (reason) => {
      if (entry.link !== link) return
      entry.link = null
      entry.linkConn = null
      entry.offerTimer = clearLater(entry, entry.offerTimer)
      entry.rotateTimer = clearLater(entry, entry.rotateTimer)
      const wasConnected = entry.state.hostPresent
      if (wasConnected) entry.searchStartedAt = Date.now()
      update(entry, {
        hostPresent: false,
        remoteConnected: false,
        connectionIssue: reason === 'different-network' ? 'different-network' : entry.state.connectionIssue,
      })
      if (entry.state.status !== 'ended') {
        scheduleAttempt(entry, reason === 'different-network' ? RETRY_AFTER_DIFFERENT_NETWORK_MS : RETRY_AFTER_LOST_MS)
      }
    },
  })
  entry.link = link
  entry.linkConn = conn
  void link.startAsOfferer()

  entry.rotateTimer = later(
    entry,
    () => {
      entry.rotateTimer = null
      if (entry.link === link && !link.hasRemoteDescription()) startAttempt(entry)
    },
    OFFER_ROTATE_MS,
  )
}

function handleRemoteSignal(entry: SessionEntry, message: SignalMessage): void {
  if (entry.state.status === 'ended') return
  if (message.t === 'ended') {
    handleRemoteEnded(entry)
    return
  }
  if (message.t === 'answer') {
    if (message.to !== entry.clientId || message.conn !== entry.linkConn || !entry.link) return
    entry.offerTimer = clearLater(entry, entry.offerTimer)
    // El teleprompter apareció: "no encontrado"/"ocupado" ya no aplican.
    // "Otra red" se mantiene hasta que la conexión abra de verdad.
    const issue = entry.state.connectionIssue
    update(entry, {
      connectionIssue: issue === 'different-network' ? issue : null,
      ...(message.title && !entry.state.scriptTitle ? { scriptTitle: message.title } : {}),
    })
    void entry.link.acceptAnswer(message.sdp)
    return
  }
  if (message.t === 'occupied') {
    if (message.to !== entry.clientId || message.conn !== entry.linkConn) return
    closeLink(entry)
    entry.offerTimer = clearLater(entry, entry.offerTimer)
    update(entry, { connectionIssue: 'occupied' })
    scheduleAttempt(entry, RETRY_AFTER_OCCUPIED_MS)
  }
}

function ensureRemoteEntry(sessionId: string): SessionEntry {
  const existing = registry.get(sessionId)
  if (existing && existing.role === 'remote' && !existing.destroyed && existing.state.status !== 'ended') {
    return existing
  }
  if (existing) destroyEntry(existing)
  const entry = createEntry(sessionId, 'remote', initialState({ remoteUid: getRemoteClientId() }))
  registry.set(sessionId, entry)
  startSignaling(entry, (message) => handleRemoteSignal(entry, message))
  entry.issueInterval = setInterval(() => evaluateRemoteIssue(entry), 1000)
  // Al volver a la pantalla (el celular se había bloqueado), reintentar ya
  // mismo en vez de esperar al próximo ciclo.
  entry.onVisibility = () => {
    if (document.visibilityState !== 'visible' || entry.destroyed) return
    entry.signaling?.wake()
    if (!entry.link?.isOpen() && entry.state.status !== 'ended') startAttempt(entry)
  }
  document.addEventListener('visibilitychange', entry.onVisibility)
  startAttempt(entry)
  return entry
}

function scheduleIdleRemoteCleanup(entry: SessionEntry): void {
  if (entry.role !== 'remote') return
  entry.idleCleanupTimer = clearLater(entry, entry.idleCleanupTimer)
  entry.idleCleanupTimer = later(
    entry,
    () => {
      entry.idleCleanupTimer = null
      if (entry.listeners.size === 0) destroyEntry(entry)
    },
    IDLE_REMOTE_CLEANUP_MS,
  )
}

export type JoinSessionOutcome = 'joined' | 'not-found' | 'error'

export interface JoinSessionResult {
  outcome: JoinSessionOutcome
  session: RemoteSession | null
  errorMessage?: string
}

// Empieza a buscar al teleprompter de esta sesión en la red local. Vuelve
// enseguida: el resultado real (conectado, otra red, ocupado...) llega
// después por subscribeToSession.
export async function joinSessionAsRemote(sessionId: string): Promise<JoinSessionResult> {
  if (!isRemoteControlSupported()) return { outcome: 'error', session: null, errorMessage: UNSUPPORTED_ERROR }
  if (!isValidSessionId(sessionId)) return { outcome: 'not-found', session: null }
  const entry = ensureRemoteEntry(sessionId)
  // Si nadie se suscribe enseguida (la página se desmontó a mitad de
  // camino), se limpia sola.
  if (entry.listeners.size === 0) scheduleIdleRemoteCleanup(entry)
  return { outcome: 'joined', session: entry.state }
}

export function subscribeToSession(
  sessionId: string,
  callback: (session: RemoteSession | null) => void,
): () => void {
  const entry = registry.get(sessionId)
  if (!entry || entry.destroyed) {
    callback(null)
    return () => {}
  }
  entry.listeners.add(callback)
  entry.idleCleanupTimer = clearLater(entry, entry.idleCleanupTimer)
  callback(entry.state)
  return () => {
    entry.listeners.delete(callback)
    if (entry.role === 'remote' && entry.listeners.size === 0) scheduleIdleRemoteCleanup(entry)
  }
}

// ---------------------------------------------------------------------
// Comandos (remoto → host), siempre por la conexión directa. Si en este
// momento no está abierta, el comando se descarta (la pantalla del remoto
// ya deshabilita los controles mientras no hay conexión).
// ---------------------------------------------------------------------
function sendRemoteCommand(sessionId: string, command: RemoteCommand): void {
  const entry = registry.get(sessionId)
  if (!entry || entry.role !== 'remote') return
  entry.link?.send('command', command)
}

export async function sendCommand(sessionId: string, type: RemoteCommandType, value?: number): Promise<void> {
  sendRemoteCommand(sessionId, {
    type,
    commandId: generateRandomId(),
    issuedAt: Date.now(),
    senderId: getRemoteClientId(),
    ...(value !== undefined ? { value } : {}),
  })
}

// F8.4 parte B — REMOTE → HOST: pide cambiar un ajuste de calibración en
// vivo. El host lo valida entero con validateCalibrationCommand.
export async function sendCalibrationCommand(
  sessionId: string,
  param: CalibrationParam,
  value: number | MirrorMode | TextAlign,
): Promise<void> {
  sendRemoteCommand(sessionId, {
    type: 'setCalibration',
    commandId: generateRandomId(),
    issuedAt: Date.now(),
    senderId: getRemoteClientId(),
    param,
    value,
  })
}
