// Store (Zustand) del control remoto (F8). Capa delgada que delega toda la
// lógica real en remoteSession.ts (conexión directa por la red local, sin
// base de datos) y no guarda estado propio más allá de lo que necesitan
// las páginas para encontrarse entre sí.
import { create } from 'zustand'
import type { MirrorMode, TextAlign } from '../engine/calibrationEngine'
import {
  announceHostPresence,
  createSession as createSessionRemote,
  endSession as endSessionRemote,
  getRemoteClientId,
  isRemoteControlSupported,
  joinSessionAsRemote,
  publishCalibration as publishCalibrationRemote,
  publishNotice as publishNoticeRemote,
  publishPlayback as publishPlaybackRemote,
  publishScriptList as publishScriptListRemote,
  resumeHostSession as resumeHostSessionRemote,
  sendCalibrationCommand as sendCalibrationCommandRemote,
  sendCommand as sendCommandRemote,
  subscribeToSession,
  type CalibrationParam,
  type JoinSessionResult,
  type RemoteCalibration,
  type RemoteCommandType,
  type RemotePlayback,
  type RemoteScriptList,
  type RemoteSession,
  type ResumeHostSessionResult,
} from '../services/remoteSession'

interface RemoteState {
  // false si el navegador no soporta WebRTC/cripto (o la app no se abrió
  // por https): el botón de control remoto se muestra deshabilitado.
  configured: boolean
  // No hay autenticación: solo asegura que exista un id local de cliente.
  ensureAuth: () => Promise<string | null>
  createSession: (scriptTitle: string) => Promise<{ sessionId: string | null; error: string | null }>
  endSession: (sessionId: string) => Promise<void>
  // B.4: retoma la sesión de host guardada en localStorage (si hay alguna)
  // sin crear una nueva — ver resumeHostSession en remoteSession.ts.
  resumeHostSession: () => Promise<ResumeHostSessionResult>
  // B.4: asegura que la conexión de host siga viva al remontar
  // TeleprompterPage — ver announceHostPresence en remoteSession.ts.
  announceHostSession: (sessionId: string) => void
  subscribeSession: (sessionId: string, callback: (session: RemoteSession | null) => void) => () => void
  joinSession: (sessionId: string) => Promise<JoinSessionResult>
  sendCommand: (sessionId: string, type: RemoteCommandType, value?: number) => Promise<void>
  publishPlayback: (sessionId: string, playback: RemotePlayback) => Promise<void>
  // F8.4 parte B: comando de calibración en vivo (lleva `param`) y la
  // publicación del snapshot real que hace el host tras aplicarlo.
  sendCalibrationCommand: (
    sessionId: string,
    param: CalibrationParam,
    value: number | MirrorMode | TextAlign,
  ) => Promise<void>
  publishCalibration: (sessionId: string, calibration: RemoteCalibration) => Promise<void>
  // B.3: lista de guiones agrupada por carpeta, y B.2: aviso puntual.
  publishScriptList: (sessionId: string, list: RemoteScriptList) => Promise<void>
  publishNotice: (sessionId: string, message: string) => Promise<void>
  // F8.6 (PWA): true mientras ESTE dispositivo tiene una sesión de control
  // remoto activa — como host o como remoto. usePwaUpdate.ts lo lee para
  // no recargar la app en medio de un emparejamiento.
  activeSessionId: string | null
  activeSessionConnected: boolean
  setActiveSession: (sessionId: string | null, connected: boolean) => void

  // B.1: id de la sesión que este dispositivo tiene como HOST ahora mismo.
  // Vive en el store (no en TeleprompterPage) para sobrevivir el
  // desmontaje/remontaje de esa página al cambiar de guion. Quién la cierra
  // de verdad: ver RootShell.tsx.
  hostSessionId: string | null
  setHostSessionId: (sessionId: string | null) => void
}

export const useRemoteStore = create<RemoteState>((set) => ({
  configured: isRemoteControlSupported(),
  activeSessionId: null,
  activeSessionConnected: false,
  setActiveSession: (sessionId, connected) => set({ activeSessionId: sessionId, activeSessionConnected: connected }),

  hostSessionId: null,
  setHostSessionId: (sessionId) => set({ hostSessionId: sessionId }),

  ensureAuth: async () => getRemoteClientId(),

  createSession: (scriptTitle) => createSessionRemote(scriptTitle),

  endSession: (sessionId) => endSessionRemote(sessionId),

  resumeHostSession: () => resumeHostSessionRemote(),

  announceHostSession: (sessionId) => announceHostPresence(sessionId),

  subscribeSession: (sessionId, callback) => subscribeToSession(sessionId, callback),

  joinSession: (sessionId) => joinSessionAsRemote(sessionId),

  sendCommand: (sessionId, type, value) => sendCommandRemote(sessionId, type, value),

  publishPlayback: (sessionId, playback) => publishPlaybackRemote(sessionId, playback),

  sendCalibrationCommand: (sessionId, param, value) => sendCalibrationCommandRemote(sessionId, param, value),

  publishCalibration: (sessionId, calibration) => publishCalibrationRemote(sessionId, calibration),

  publishScriptList: (sessionId, list) => publishScriptListRemote(sessionId, list),

  publishNotice: (sessionId, message) => publishNoticeRemote(sessionId, message),
}))
