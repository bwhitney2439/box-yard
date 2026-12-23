// A panel that opens beside the button that opened it, not over the whole page: the ⋯ menus (MessageMenu) and the
// harness, model and effort picker (RunsPanel). It sits in a portal (a transcript's scroller or a header's overflow
// would clip it), under its button or above it when there's more room there, never wider or taller than the screen.
// A press anywhere else closes it; Escape closes it and focus goes back to the button. No animation.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from "react"
import { createPortal } from "react-dom"
import { cx } from "./ui"
import { focusables } from "./Modal"

/** The gap to the screen's edges, and to its button. */
const EDGE = 8
const GAP = 4

/**
 * Where `panel` goes beside `anchor`: under it, or above it when it doesn't fit under and there's more room above.
 * `left` says where its left edge would be (kept on the screen). `want`: the height it picks a side for, while its
 * content is still shorter (a list that's loading). It follows a resize, a scroll and its own size.
 */
export function useAnchoredPlace(anchor: () => HTMLElement | null, panel: RefObject<HTMLElement | null>, left: (a: DOMRect, el: HTMLElement) => number, want = 0) {
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" })
  const anchorRef = useRef(anchor)
  anchorRef.current = anchor
  const leftRef = useRef(left)
  leftRef.current = left
  const placed = useRef(false)

  const place = useCallback(() => {
    const a = anchorRef.current()
    const el = panel.current
    if (!a || !el || !a.isConnected) return
    // A button that folded away (the row got narrower) leaves it where it was.
    if (placed.current && !(a.checkVisibility?.() ?? true)) return
    placed.current = true
    const t = a.getBoundingClientRect()
    const vw = document.documentElement.clientWidth || window.innerWidth
    const x = Math.round(Math.max(EDGE, Math.min(leftRef.current(t, el), vw - EDGE - el.offsetWidth)))
    const below = window.innerHeight - t.bottom - 12
    const above = t.top - 12
    // Its full height, not what a cap left it: a panel that scrolls still goes where it has the most room.
    const height = Math.max(el.scrollHeight, want)
    const next: CSSProperties = height > below && above > below ? { left: x, bottom: window.innerHeight - t.top + GAP, maxHeight: above } : { left: x, top: t.bottom + GAP, maxHeight: below }
    setStyle((s) => (s.left === next.left && s.top === next.top && s.bottom === next.bottom && s.maxHeight === next.maxHeight ? s : next))
  }, [panel, want])

  useLayoutEffect(() => {
    place()
    window.addEventListener("resize", place)
    window.addEventListener("scroll", place, true)
    // Its content can change size after it opens (a list that loads, "More models").
    const sized = typeof ResizeObserver === "undefined" || !panel.current ? null : new ResizeObserver(place)
    if (sized && panel.current) sized.observe(panel.current)
    return () => {
      window.removeEventListener("resize", place)
      window.removeEventListener("scroll", place, true)
      sized?.disconnect()
    }
  }, [place, panel])

  return { style, place, shown: style.visibility !== "hidden" }
}

/** A press outside `panel` (and outside its button, which toggles it itself) calls `onOutside`. */
export function useOutsidePress(panel: RefObject<HTMLElement | null>, anchor: () => HTMLElement | null, onOutside: () => void) {
  const ref = useRef({ anchor, onOutside })
  ref.current = { anchor, onOutside }
  useEffect(() => {
    const down = (e: Event) => {
      const t = e.target as Node
      if (panel.current?.contains(t) || ref.current.anchor()?.contains(t)) return
      ref.current.onOutside()
    }
    document.addEventListener("pointerdown", down, true)
    return () => document.removeEventListener("pointerdown", down, true)
  }, [panel])
}

/** The ⋯ menus' and the picker's look: a dark card with a shadow, scrolling inside when the screen is short. */
export const POPOVER_CARD = "fixed z-40 max-w-[calc(100vw-1rem)] overscroll-contain rounded-xl border border-zinc-800 bg-zinc-950 shadow-2xl shadow-black/50"

/**
 * A non-modal panel beside `anchor`, for content of its own (a menu of plain rows is MessageMenu). Escape closes it
 * and focuses `returnFocus` (the button, by default), as Tab past either end does. A press elsewhere closes it and
 * leaves the focus where it went. `left` places it (its left edge under the button's by default); `want` is useAnchoredPlace's.
 * `onShown` says it's placed and visible, so the focus can move into it.
 */
export function Popover({
  anchor,
  onClose,
  label,
  children,
  className,
  left = (a) => a.left,
  want,
  returnFocus,
  onShown,
  onKeyDown,
}: {
  anchor: () => HTMLElement | null
  onClose: () => void
  label: string
  children: ReactNode
  className?: string
  left?: (a: DOMRect, el: HTMLElement) => number
  want?: number
  returnFocus?: () => HTMLElement | null
  onShown?: () => void
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void
}) {
  const panel = useRef<HTMLDivElement>(null)
  const { style, place, shown } = useAnchoredPlace(anchor, panel, left, want)
  // Its content decides where it goes (`left` may line a press up over the button): placed again on every render.
  useLayoutEffect(() => place())
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useOutsidePress(panel, anchor, () => closeRef.current())

  const shownRef = useRef(onShown)
  shownRef.current = onShown
  useLayoutEffect(() => {
    if (shown) shownRef.current?.()
  }, [shown])

  return createPortal(
    <div
      ref={panel}
      role="dialog"
      aria-label={label}
      style={style}
      onKeyDown={(e) => {
        onKeyDown?.(e)
        if (e.defaultPrevented) return
        if (e.key === "Tab") {
          // Tab past its last control, or Shift+Tab past its first, leaves it for its button.
          const all = panel.current ? focusables(panel.current) : []
          const edge = e.shiftKey ? all[0] : all.at(-1)
          if (all.length && document.activeElement !== edge) return
        } else if (e.key !== "Escape") return
        e.preventDefault()
        e.stopPropagation()
        onClose()
        ;(returnFocus ?? anchor)()?.focus({ preventScroll: true })
      }}
      // Anything else that moves the focus out of it (a click on another control) closes it.
      onBlur={(e) => {
        const to = e.relatedTarget as Node | null
        if (to && !panel.current?.contains(to) && !anchor()?.contains(to)) closeRef.current()
      }}
      className={cx(POPOVER_CARD, className)}
    >
      {children}
    </div>,
    document.body,
  )
}
