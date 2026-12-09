/** @jsxImportSource @opentui/solid */
import type { Plugin } from "@opencode/plugin/tui"
import type { ScrollBoxRenderable } from "@opentui/core"
import { type JSX, useTerminalDimensions } from "@opentui/solid"
import type { Idea } from "../types.js"

/**
 * Превью идеи по Space в пикерах idea-inbox (commands.tsx).
 *
 * Логика — в чистых фабриках (header, viewportHeight, scrollCommands,
 * createLayer, backToPicker), компонент Preview тонкий. Диалог у хоста один
 * на всё: превью заменяет пикер, а назад в пикер возвращает только
 * собственное закрытие превью — space/esc.
 */

/** Типы command/layer SDK наружу не экспортирует — выводим из ctx.keymap.layer. */
type KeymapLayer = ReturnType<Parameters<Plugin.Context["keymap"]["layer"]>[0]>
type KeymapCommand = NonNullable<KeymapLayer["commands"]>[number]

/** Слой превью: mode задан явно — без него слой молчит в открытом диалоге. */
interface PreviewLayer {
  readonly mode: "modal"
  readonly commands: readonly KeymapCommand[]
}

/** Один шаг скролла: клавиша и вызов на scrollbox. */
interface ScrollStep {
  readonly id: string
  readonly bind: string
  readonly title: string
  readonly move: (box: ScrollBoxRenderable) => void
}

const HINT = "space/esc — back · ↑/↓ · pgup/pgdn · home/end · wheel"

const SCROLL_STEPS: readonly ScrollStep[] = [
  { id: "idea-inbox.preview.up", bind: "up", title: "Scroll up", move: (box) => box.scrollBy(-1) },
  { id: "idea-inbox.preview.down", bind: "down", title: "Scroll down", move: (box) => box.scrollBy(1) },
  {
    id: "idea-inbox.preview.page-up",
    bind: "pageup",
    title: "Scroll page up",
    move: (box) => box.scrollBy(-1, "viewport"),
  },
  {
    id: "idea-inbox.preview.page-down",
    bind: "pagedown",
    title: "Scroll page down",
    move: (box) => box.scrollBy(1, "viewport"),
  },
  { id: "idea-inbox.preview.home", bind: "home", title: "Scroll to start", move: (box) => box.scrollTo(0) },
  { id: "idea-inbox.preview.end", bind: "end", title: "Scroll to end", move: (box) => box.scrollTo(Infinity) },
]

/** Шапка превью: id и статус идеи. */
export const header = (idea: Idea): string => `${idea.id} — ${idea.status}`

/**
 * Высота области текста: терминал минус 8 строк на рамку диалога, шапку и
 * подсказку; минимум три — превью читается и на крошечном терминале.
 */
export const viewportHeight = (terminalHeight: number): number => Math.max(terminalHeight - 8, 3)

/**
 * Команды скролла превью. Scrollbox приходит аксессором: команды живут в
 * keymap-слое, а ref заполняется только при монтировании — до этого шаги
 * молча пропускаются.
 */
export const scrollCommands = (scroll: () => ScrollBoxRenderable | undefined): KeymapCommand[] =>
  SCROLL_STEPS.map((step) => ({
    id: step.id,
    title: step.title,
    bind: step.bind,
    run: () => {
      const box = scroll()
      if (box !== undefined) step.move(box)
    },
  }))

/**
 * Слой превью — modal: без mode слой молчит в диалоге (режим диалога — modal).
 * escape и space — назад в пикер (через переданный close), остальные команды —
 * скролл. Закрытие хостом (клик по фону, ctrl+c) идёт мимо слоя.
 */
export const createLayer = (opts: {
  readonly scroll: () => ScrollBoxRenderable | undefined
  readonly close: () => void
}): PreviewLayer => {
  const back = { title: "Back to the picker", run: opts.close }
  return {
    mode: "modal",
    commands: [
      { ...back, id: "idea-inbox.preview.escape", bind: "escape" },
      { ...back, id: "idea-inbox.preview.back", bind: "<space>" },
      ...scrollCommands(opts.scroll),
    ],
  }
}

/**
 * Назад в пикер: закрыть диалог сразу, а пикер переоткрыть микротаском —
 * хост при clear ещё разбирает слот диалога, синхронный select он затирает.
 */
export const backToPicker =
  (clear: () => void, reopen: () => void): (() => void) =>
  () => {
    clear()
    queueMicrotask(reopen)
  }

/**
 * Окно превью: шапка, полный текст идеи в scrollbox (перенос по словам —
 * режим текста по умолчанию, колесо — нативно) и одна строка-подсказка.
 */
export function Preview(props: {
  readonly ctx: Plugin.Context
  readonly idea: Idea
  readonly reopen: () => void
}): JSX.Element {
  // Scrollbox приходит в команды слоя лениво: ref заполняется при монтировании.
  let scroll: ScrollBoxRenderable | undefined
  const attach = (node: ScrollBoxRenderable): void => {
    scroll = node
  }
  // Слой создаётся в теле компонента и с mode modal — иначе в открытом
  // диалоге он молчит. Хост снимет слой вместе с компонентом при закрытии.
  const layer = createLayer({
    scroll: () => scroll,
    // Обёртка вместо передачи метода: clear зовётся на объекте диалога.
    close: backToPicker(() => props.ctx.ui.dialog.clear(), props.reopen),
  })
  props.ctx.keymap.layer(() => layer)
  // Высота — числом: превью короткоживущее, достаточно размера на момент открытия.
  const size = useTerminalDimensions()
  return (
    <box flexDirection="column" paddingLeft={3} paddingRight={3}>
      <text fg={props.ctx.theme.text.muted}>{header(props.idea)}</text>
      <scrollbox ref={attach} height={viewportHeight(size().height)}>
        <text selectable={false} fg={props.ctx.theme.text.base}>
          {props.idea.text}
        </text>
      </scrollbox>
      <text fg={props.ctx.theme.text.muted}>{HINT}</text>
    </box>
  )
}
