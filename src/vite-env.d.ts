/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/react" />

// Variable de entorno opcional del control remoto: reemplaza la lista de
// relays de señalización por defecto (ver src/services/remoteSignaling.ts).
// Lista separada por comas de URLs wss://. Sin definirla, el control remoto
// funciona igual con los relays que trae el código.
interface ImportMetaEnv {
  readonly VITE_REMOTE_SIGNALING_RELAYS?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
