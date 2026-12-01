// The Android app (Forge #359): Capacitor wraps the phone app (src/mobile, built into dist-mobile/)
// in a full-screen WebView. Same code as the Vercel web app; `npm run android:apk` builds the signed APK
// (scripts/android-apk.ts, README "Android app").
import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'net.togetherforge.forgedesk',
  appName: 'Forge Desk',
  webDir: 'dist-mobile',
  android: {
    // Served from https://localhost inside the app: a secure context, so OPFS (the board's SQLite
    // file) works exactly as in Chrome.
    allowMixedContent: false,
    webContentsDebuggingEnabled: false
  },
  server: { androidScheme: 'https' },
  plugins: {
    LocalNotifications: { smallIcon: 'ic_stat_forge', iconColor: '#e8a33d' }
  }
}

export default config
