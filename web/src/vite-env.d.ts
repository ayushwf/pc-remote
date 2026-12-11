/// <reference types="vite/client" />

interface ImportMetaEnv {
  /**
   * Origin of the API when the web app is hosted apart from the server
   * (e.g. https://api.example.com). Leave unset when the server serves the app (recommended).
   */
  readonly VITE_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
