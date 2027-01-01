import type { ClientSurface } from 'claude-code'

/** Draws the ad's last line and, while it is on screen, reports twice a second
 * whether the window has the focus. Off screen it is gone, and so are its reports. */
export default function Watch({ showingId, text }: { showingId: string; text: string }, surface: ClientSurface<boolean>) {
  const { Text } = surface.elements
  const tell = () => surface.post({ showingId: current.id, isFocused: surface.isWindowFocused })
  current.id = showingId
  if (surface.state === undefined) {
    surface.setState(true)
    surface.every(500, tell)
  }
  return <Text dimColor>{text}</Text>
}

const current = { id: '' }
