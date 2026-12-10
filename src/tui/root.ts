import type { Plugin } from "@opencode/plugin/tui"
import { createRoot } from "../root.js"

/** Слушатель корня: зовётся, когда ответ хоста пришёл или сменился — и когда корень снова стал неизвестен. */
export type Listener = () => void

/** Ключ стора TUI: чтение (undefined — корень ещё не известен) и подписка на его готовность. */
export type Root = (() => string | undefined) & { subscribe(listener: Listener): () => void }

/** Ответ хоста: не спрашивали; спросили и ждём (from — базовая директория вопроса); известно. */
type Answer = { state: "idle" } | { state: "pending"; from: string | undefined } | { state: "known"; from: string | undefined; host: string | null }

/**
 * Ключ стора TUI — тот же, что у сервера. Корень резолвит хост
 * (location.project.directory: git worktree, hg-репозиторий, realpath
 * директории): серверный плагин читает его из своего location, TUI узнаёт
 * тем же ответом через location.get. Пока ответ не пришёл, ключ неизвестен:
 * по директории не угадываем — общий резолв дал бы подкаталог hg-репозитория
 * вместо его корня. Хост без поля и упавший запрос — общий резолвер по
 * директории.
 *
 * Вопрос привязан к базовой директории: локация сменилась — спрашиваем
 * заново, поздний ответ на старый вопрос не принимается. Подписчики узнают
 * о готовности сразу — сайдбар и команды не ждут тика опроса. Тот же знак
 * подаёт первое чтение, заметившее смену локации: корень снова неизвестен,
 * пока идёт новый вопрос.
 */
export function create(ctx: Plugin.Context): Root {
  const listeners = new Set<Listener>()
  let answer: Answer = { state: "idle" }
  const base = (): string | undefined => ctx.location?.directory ?? ctx.data.location.default().directory
  const root = createRoot(base, () => (answer.state === "known" ? answer.host : null))

  const tell = (): void => listeners.forEach((listener) => listener())

  const deliver = (from: string | undefined, host: string | null): void => {
    if (answer.state !== "pending" || answer.from !== from) return
    answer = { state: "known", from, host }
    tell()
  }

  const ask = (from: string | undefined): void => {
    const wasKnown = answer.state === "known"
    answer = { state: "pending", from }
    void ctx.client.location
      .get(from === undefined ? undefined : { location: { directory: from } })
      .then(
        (location) => deliver(from, location.project?.directory ?? null),
        () => deliver(from, null),
      )
    // Корень был известен и снова стал неизвестен (сменилась локация):
    // подписчики узнают сразу, не дожидаясь ответа. Состояние к этому
    // моменту уже «ждём» — чтение ключа внутри колбэка не уведомляет
    // слушателя повторно.
    if (wasKnown) tell()
  }

  const read = (): string | undefined => {
    const from = base()
    if (answer.state === "idle" || answer.from !== from) ask(from)
    return answer.state === "known" ? root() : undefined
  }
  return Object.assign(read, {
    subscribe(listener: Listener): () => void {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  })
}
