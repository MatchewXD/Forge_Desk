// The Android app (Forge #359): the Capacitor plugins behind native.ts. In Chrome / the Vercel web app
// `isNative()` is false and none of this runs, so the one codebase serves both.
import { Capacitor } from '@capacitor/core'
import { App as CapApp } from '@capacitor/app'
import { LocalNotifications } from '@capacitor/local-notifications'
import { APK_RELEASES_URL, latestApk, notificationId, type ApkUpdate, type GithubRelease, type NativeAlert } from './native.ts'

export const isNative = (): boolean => Capacitor.isNativePlatform()

const CHANNEL = 'review'

/** Ask for the notification permission (Android 13+ shows the system prompt once) and make the channel. */
export async function prepareNotifications(): Promise<boolean> {
  try {
    let p = await LocalNotifications.checkPermissions()
    if (p.display === 'prompt' || p.display === 'prompt-with-rationale') p = await LocalNotifications.requestPermissions()
    await LocalNotifications.createChannel({ id: CHANNEL, name: 'Review and merges', description: 'Ready for review, merge stopped', importance: 4 }).catch(() => undefined)
    return p.display === 'granted'
  } catch {
    return false
  }
}

export async function showAlerts(alerts: readonly NativeAlert[]): Promise<void> {
  if (!alerts.length) return
  await LocalNotifications.schedule({
    notifications: alerts.map((a) => ({
      id: notificationId(a.key),
      title: a.title,
      body: a.body,
      channelId: CHANNEL,
      smallIcon: 'ic_stat_forge',
      extra: { taskUid: a.taskUid }
    }))
  })
}

/**
 * Links and taps that should open an item: a forgedesk:// link (appUrlOpen, also the one that started
 * the app) and a tapped notification. Also Android's back button. Returns a cleanup.
 */
export function listenNative(handlers: { onUrl: (url: string) => void; onTask: (uid: string) => void; onBack: () => void }): () => void {
  const subs = [
    CapApp.addListener('appUrlOpen', (e) => handlers.onUrl(e.url)),
    CapApp.addListener('backButton', () => handlers.onBack()),
    LocalNotifications.addListener('localNotificationActionPerformed', (a) => {
      const uid = (a.notification.extra as { taskUid?: unknown } | undefined)?.taskUid
      if (typeof uid === 'string') handlers.onTask(uid)
    })
  ]
  void CapApp.getLaunchUrl()
    .then((l) => l?.url && handlers.onUrl(l.url))
    .catch(() => undefined)
  return () => subs.forEach((s) => void s.then((h) => h.remove()))
}

/** Back with nothing left to close: to the home screen (the app keeps running, like other apps). */
export const minimizeApp = (): void => void CapApp.minimizeApp().catch(() => undefined)

/** The newest APK on GitHub newer than this build, or null (also when offline). */
export async function checkApkUpdate(current: string, fetcher: typeof fetch = fetch): Promise<ApkUpdate | null> {
  try {
    const res = await fetcher(APK_RELEASES_URL, { headers: { Accept: 'application/vnd.github+json' } })
    if (!res.ok) return null
    return latestApk((await res.json()) as GithubRelease[], current)
  } catch {
    return null
  }
}

/** Open a download link in the phone's browser (leaving the app's WebView, which only shows the app). */
export function openExternal(url: string): void {
  location.href = url
}
