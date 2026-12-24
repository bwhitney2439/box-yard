import { useEffect } from "react"
import { Volume2, VolumeX } from "lucide-react"
import { toggleVoice, unlockVoice, useVoiceSettings, useVoiceStatus, voiceSupported } from "../lib/speech"
import { chordLabel, voiceChord } from "../lib/shortcuts"
import { isMac } from "../lib/useDictation"
import type { MenuItem } from "./MessageActions"

/** Alt+Shift+V (by key position, so it works on any layout and on macOS where Option changes the letter). */
const isVoiceShortcut = (e: KeyboardEvent) => e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && e.code === "KeyV"

/** Phones and tablets say "Tap"; a mouse says "Click". */
const touch = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches

/**
 * Voice on or off as a row of the Coordinator header's ⋯ menu (CoordinatorMenu in ChatPanel.tsx), and its shortcut,
 * which works with the menu closed. The row stops speech and turns voice off, or turns it on (any tap unlocks audio
 * first, so opening ⋯ already did). Null where the browser can't speak. Call it in a component of its own: it
 * subscribes to the voice status, so speaking never re-renders the chat.
 */
export function useVoiceItem(): MenuItem | null {
  const s = useVoiceSettings()
  const status = useVoiceStatus()

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isVoiceShortcut(e) || e.repeat) return
      e.preventDefault()
      toggleVoice()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  if (!voiceSupported()) return null
  const locked = s.enabled && status.locked
  return {
    icon: s.enabled ? VolumeX : Volume2,
    label: locked ? `${touch() ? "Tap" : "Click"} to enable voice` : s.enabled ? (status.speaking ? "Stop speaking and mute" : "Mute voice") : "Turn voice on",
    hint: chordLabel(voiceChord, isMac()),
    run: locked ? () => unlockVoice(true) : toggleVoice,
    testId: "voice-toggle",
  }
}
