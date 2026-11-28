// Watch later → YouTube playlist (Forge #328): what the renderer may know. Renderer-safe.

export interface YoutubePlaylistStatus {
  /** A client id / secret is saved */
  configured: boolean
  /** Signed in (a refresh token is stored) */
  connected: boolean
  playlist: { id: string; title: string } | null
}

/** The playlist picked by default after connecting. */
export const DEFAULT_WATCH_LATER_PLAYLIST = 'Up Next'
