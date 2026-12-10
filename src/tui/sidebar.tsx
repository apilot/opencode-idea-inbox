/** @jsxImportSource @opentui/solid */
import type { JSX } from "@opentui/solid"
import type { RGBA } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import * as store from "../store.js"
import { glyph, trim, type Idea, type IdeaStatus } from "../types.js"
import { BUILD, create as createDiag } from "../diag.js"
import type { Root } from "./root.js"

const LIMIT = 36
const POLL_MS = 2000
/** Строки-состояния кадра под заголовком; непустой список — без строки. */
const WAITING = "waiting for the project root…"
const UNAVAILABLE = "list unavailable — retrying"
const EMPTY = "empty — leader+z to capture an idea"
/** Состояние кадра: ключ стора ещё не известен; чтение упало; список прочитан (возможно, пустой). */
type View = { state: "waiting" } | { state: "failed" } | { state: "loaded"; ideas: Idea[] }
/** События выполнения сессии: старт миссии и три её исхода — успех, прерывание, ошибка. */
const EXECUTION_EVENTS = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.execution.failed",
] as const

function color(status: IdeaStatus, theme: Plugin.Context["theme"]): RGBA {
  switch (status) {
    case "pending":
      return theme.text.muted
    case "in_progress":
      return theme.text.feedback.info.base
    case "done":
      return theme.text.feedback.success.base
    case "documented":
      return theme.text.muted
  }
}

/**
 * Сайдбар: живой список активных идей в слоте sidebar.content.
 * SQLite в WAL-режиме читается напрямую; обновление — события выполнения
 * сессии (старт и исходы миссии) + короткий poll-страховка (ловит записи
 * агента из любой сессии).
 *
 * Реактивное состояние — ctx.storage.memory (стор хоста): чтения внутри
 * JSX-функций трекаются эффектами того же экземпляра solid, что и рендер.
 * Кадр различает состояния: корень неизвестен (хост ещё не ответил или
 * локация сменилась — тогда кадр возвращается в ожидание), сбой чтения базы
 * («list unavailable» — сбой не маскируется под пусто), пусто, список.
 * opts.pollMs переопределяется в тестах.
 */
export function register(ctx: Plugin.Context, root: Root, opts: { pollMs?: number } = {}): () => void {
  const diag = createDiag(root)
  diag.log("sb.register", { build: BUILD })
  const [state, setState] = ctx.storage.memory("idea-inbox.sidebar", { initial: { view: { state: "waiting" } as View } })
  const view = (): View => state.view
  /** Прочитанный список; до прочтения и после сбоя — пуст (кадр поясняет состояние строкой). */
  const ideas = (): Idea[] => {
    const current = view()
    return current.state === "loaded" ? current.ideas : []
  }

  // Диагностика живости: счётчик успешных чтений (раз в 30 — строка в лог)
  // и дешёвый снапшот id:status — post-mortem видно, что сайдбар реально
  // читает БД и реагирует на переходы статусов.
  let refreshes = 0
  let lastSnapshot = ""

  const refresh = () => {
    const worktree = root()
    if (worktree === undefined || worktree === "" || worktree === "/") {
      // Корень ещё не назван или локация сменилась: кадр не показывает
      // прежний список — ожидание. Уже в ожидании — кадр не трогаем.
      if (view().state !== "waiting") {
        // Сброс кадра — событие диагностике: diag пишет его по последнему
        // известному корню, когда root() уже undefined.
        diag.log("sb.reset", {})
        setState((draft) => {
          draft.view = { state: "waiting" }
        })
      }
      return
    }
    try {
      const next = store.active(worktree)
      refreshes++
      const snapshot = next.map((idea) => `${idea.id}:${idea.status}`).join(",")
      if (snapshot !== lastSnapshot) {
        lastSnapshot = snapshot
        diag.log("sb.change", { snapshot })
      }
      if (refreshes % 30 === 0) diag.log("sb.alive", { count: next.length })
      setState((draft) => {
        draft.view = { state: "loaded", ideas: next }
      })
    } catch (error) {
      diag.log("sb.error", { message: String(error) })
      setState((draft) => {
        draft.view = { state: "failed" }
      })
    }
  }

  // События выполнения меняют статус идеи фоновой миссии (серверная часть):
  // успешный ход без бегущих субагентов → done; прерывание (кроме причины
  // superseded — ход заменён новым, работа продолжается) или сбой → назад в
  // pending; сессия удалена → pending. pending → in_progress ставит отправка
  // миссии. Сайдбар перерисовывается в момент перехода.
  // session.idle не годится: на opencode 2.5.0 он объявлен в типах, но его
  // никто не публикует. Poll остаётся страховкой: ловит записи агента из любой
  // сессии (тулы idea_*). opts.pollMs переопределяется в тестах.
  // Первый кадр — сразу: без этого сайдбар рисует «empty» до первого тика.
  refresh()
  const timer = setInterval(refresh, opts.pollMs ?? POLL_MS)
  const offs = EXECUTION_EVENTS.map((type) => ctx.data.on(type, refresh))
  // Корень стал известен (хост ответил), сменился или снова стал неизвестен
  // (сменилась локация) — кадр обновляется сразу, не дожидаясь тика опроса.
  const offRoot = root.subscribe(refresh)

  const unregister = ctx.ui.slot({
    append: "sidebar.content",
    render: (): JSX.Element => {
      const theme = ctx.theme

      // Реактивность: хост вызывает render() один раз при монтировании
      // слота, поэтому ВСЕ живые чтения ideas() — внутри функций-детей.
      // Рендерер @opentui/solid оборачивает accessor-детей в
      // createRenderEffect (Solid-семантика insert) — при изменении
      // сигнала пересобираются только живые узлы. Срез по LIMIT: гигантский
      // бэклог не должен рендерить сотни строк каждые 2 секунды — хвост
      // показываем счётчиком.
      return (
        <box>
          <text fg={theme.text.base}>{() => `Idea Inbox (${ideas().length})`}</text>
          {() => view().state === "waiting" && <text fg={theme.text.muted}>{WAITING}</text>}
          {() => view().state === "failed" && <text fg={theme.text.feedback.error.base}>{UNAVAILABLE}</text>}
          {() => view().state === "loaded" && ideas().length === 0 && <text fg={theme.text.muted}>{EMPTY}</text>}
          {() =>
            ideas()
              .slice(0, LIMIT)
              .map((idea) => (
                <text fg={color(idea.status, theme)} truncate>
                  {`${glyph(idea.status)} ${trim(idea.text, LIMIT)}`}
                </text>
              ))
          }
          {() => ideas().length > LIMIT && (
            <text fg={theme.text.muted}>{`…and ${ideas().length - LIMIT} more`}</text>
          )}
        </box>
      )
    },
  })

  return () => {
    diag.log("sb.unregister", {})
    offRoot()
    offs.forEach((off) => off())
    clearInterval(timer)
    try {
      unregister()
    } catch {
      // регистр уже disposing
    }
  }
}
