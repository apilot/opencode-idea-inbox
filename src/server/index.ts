import { Plugin } from "@opencode/plugin"
import { createRoot } from "../root.js"
import * as store from "../store.js"
import { create as createCommands } from "./commands.js"
import { create } from "./tools.js"

/**
 * Типы событий, которые обрабатывает цикл насоса. Подписка — только на них:
 * без фильтра хост доставляет плагину всю шину (message.part.updated и т.п.),
 * которую цикл всё равно отбрасывает. Сторож-тест сверяет список с ветками
 * цикла в этом файле.
 */
export const EVENT_TYPES = [
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.execution.failed",
  "session.deleted",
] as const

/**
 * Переводит идеи привязанной сессии: done — миссия выполнена, pending —
 * финал без результата (сессия прервана, упала или удалена), привязка
 * снимается. Трогает только идеи in_progress — done и documented уже
 * история.
 */
function settle(worktree: string, sessionID: string, target: "done" | "pending"): void {
  const running = store.forSession(worktree, sessionID).filter((idea) => idea.status === "in_progress")
  for (const idea of running) {
    store.update(worktree, idea.id, target === "done" ? { status: target } : { status: target, sessionID: null })
  }
}

/**
 * Достаёт sessionID из data события V2. Форма не гарантирована рантаймом:
 * session.execution.succeeded несёт {sessionID}, у session.deleted поле
 * может лежать в info.id (как в V1) — поддерживаем оба варианта.
 */
function sessionIDOf(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined
  const record = data as Record<string, unknown>
  if (typeof record.sessionID === "string") return record.sessionID
  const info = record.info
  if (typeof info === "object" && info !== null) {
    const id = (info as Record<string, unknown>).id
    if (typeof id === "string") return id
  }
  return undefined
}

/**
 * Серверная часть idea-inbox (V2): тулы для агента + автоматические
 * переходы статусов по событиям шины. UI и запуск сессий — в TUI-части.
 *
 * Путь из ctx.location capture'ится, но резолвится лениво (общий с TUI
 * резолвер src/root.ts): в момент активации он может быть ещё не заполнен.
 */
export default Plugin.define({
  id: "idea-inbox",
  async setup(ctx) {
    const root = createRoot(() => ctx.location.directory)

    // Автоматически закрываются только фоновые миссии (idea_start,
    // /ideas start): их сессии живут в этом реестре, в памяти процесса.
    // Интерактивные (пикер, /ideas run) принимаются явно — /ideas done.
    const background = new Set<string>()

    const tools = await ctx.tool.transform((editor) => {
      for (const tool of create(root, ctx, background)) editor.add(tool)
    })

    // Нативные слэш-команды /idea и /ideas — замена markdown-команд из v1.
    const commands = await ctx.command.transform((editor) => {
      for (const command of createCommands(root, ctx, background)) editor.add(command)
    })

    // Шина событий: succeeded закрывает фоновые миссии; interrupted, failed
    // и deleted возвращают идеи in_progress в очередь. AbortSignal из
    // cleanup останавливает цикл.
    const controller = new AbortController()
    const pump = (async () => {
      for await (const event of ctx.event.subscribe({ types: [...EVENT_TYPES], signal: controller.signal })) {
        // Стор может быть временно недоступен (конкурентная запись → BUSY
        // после таймаута): событие не должно ронять цикл — статус доедет
        // следующим событием или явным /ideas done <id>.
        try {
          const sessionID = sessionIDOf(event.data)
          if (sessionID === undefined) continue
          // opencode 2.5.0 завершает ход событием session.execution.succeeded
          // (session.idle не публикуется). delete() заодно проверяет членство:
          // сессию не из реестра (интерактивную) насос не трогает, а закрытую
          // миссию забывает — дальше эта сессия работает как обычная.
          if (event.type === "session.execution.succeeded") {
            if (background.delete(sessionID)) settle(root(), sessionID, "done")
          } else if (event.type === "session.execution.interrupted" || event.type === "session.execution.failed") {
            // Ход миссии оборвался без результата: идея назад в pending тем же
            // путём, что при удалении сессии. Интерактивные не трогаем —
            // прерывание там рядовое, приёмка остаётся явной (/ideas done).
            if (background.delete(sessionID)) settle(root(), sessionID, "pending")
          } else if (event.type === "session.deleted") {
            // Сессии больше нет: идеи in_progress возвращаем в очередь независимо
            // от того, была ли она миссией.
            background.delete(sessionID)
            settle(root(), sessionID, "pending")
          }
        } catch {
          // транзиентная ошибка стора — молча пропускаем
        }
      }
    })()
    // Обрыв шины не должен ронять хост; причина видна в логах сервера.
    void pump.catch(() => {})

    return () => {
      controller.abort()
      void tools.dispose()
      void commands.dispose()
    }
  },
})
