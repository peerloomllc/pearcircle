import { routeForSystemLink } from '../src/shell/systemLink'

// expo-router calls this for every link the system opens the app with. A warm
// link returns null so the router stays put (see src/shell/systemLink.js).
export function redirectSystemPath ({ path, initial }: { path: string, initial: boolean }) {
  return routeForSystemLink(path, initial)
}
