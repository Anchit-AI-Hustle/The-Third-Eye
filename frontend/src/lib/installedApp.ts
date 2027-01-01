// True when running as an installed app (native iOS/Android app or any
// standalone PWA). Used for app-shell behavior such as hiding the "Get the
// app" nudge and skipping the marketing landing page.
export function inInstalledApp(): boolean {
  if ((window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.()) return true;
  return (navigator as { standalone?: boolean }).standalone === true || window.matchMedia?.("(display-mode: standalone)").matches === true;
}

// True only when Google sign-in cannot finish inside this window and must hand
// off to the system browser in a new tab:
// - Native Capacitor WebViews (iOS/Android), where Google rejects OAuth inside
//   embedded web views.
// - iOS/iPadOS Safari home-screen PWAs (`navigator.standalone === true`), which
//   isolate their cookies from Safari where Google sign-in finishes.
//
// Desktop PWAs (Chrome/Edge/macOS Safari) and Android Chrome PWAs also match
// `(display-mode: standalone)`, but they do not set `navigator.standalone` and
// complete Google sign-in directly in the same window via POST /api/auth/signin/google.
export function needsExternalSignIn(): boolean {
  if ((window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.()) return true;
  return (navigator as { standalone?: boolean }).standalone === true;
}
