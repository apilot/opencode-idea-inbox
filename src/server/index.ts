import { Plugin } from "@opencode/plugin"
import * as store from "../store.js"
import { create as createCommands } from "./commands.js"
import { create } from "./tools.js"

/**
 * Резолвит рабочую директорию для стора — лениво, на каждый вызов.
 *
 * Глобальный сервер-инстанс может активировать плагин до привязки
 * проекта: тогда directory === "/" и mkdir "/.opencode" падает с EACCES.
 * Берём первый валидный путь, fallback — cwd процесса.
 */
function resolve(candidates: (string | undefined)[]): string {
  for (const path of candidates) {
    if (path !== undefined && path !== "" && path !== "/") return path
  }
  return process.cwd()
}

/**
 * Переводит идеи привязанной сессии: succeeded → done, deleted → обратно
 * в pending. Оба события трогают только идеи in_progress — done и
 * documented уже история, удаление сессии их не откатывает.
 */
function settle(worktree: string, sessionID: string, kind: "succeeded" | "deleted"): void {
  const running = store.forSession(worktree, sessionID).filter((idea) => idea.status === "in_progress")
  for (const idea of running) {
    store.update(worktree, idea.id, kind === "succeeded" ? { status: "done" } : { status: "pending", sessionID: null })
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
 * Путь из ctx.location capture'ится, но резолвится лениво (см. resolve):
 * в момент активации он может быть ещё не заполнен.
 */
export default Plugin.define({
  id: "idea-inbox",
  async setup(ctx) {
    const root = () => resolve([ctx.location.directory])

    // Автоматически закрываются только фоновые миссии (idea_start,
    // /ideas start): их сессии живут в этом реестре, в памяти процесса.
    // Интерактивные (пикер, /ideas run) принимаются явно — /ideas done.
    const background = new Set<string>()

    const tools = await ctx.tool.transform((editor) => {
      for (const tool of create(root, ctx, background)) editor.add(tool)
    })

    // Нативные слэш-команды /idea и /ideas — замена v1-markdown из commands/.
    const commands = await ctx.command.transform((editor) => {
      for (const command of createCommands(root, ctx, background)) editor.add(command)
    })

    // Шина событий: succeeded закрывает фоновые миссии, deleted возвращает
    // в очередь идеи in_progress удалённой сессии. AbortSignal из cleanup
    // останавливает цикл.
    const controller = new AbortController()
    const pump = (async () => {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        // Стор может быть временно недоступен (конкурентная запись → BUSY
        // после таймаута): событие не должно ронять цикл — статус доедет
        // следующим событием или явным /ideas done <id>.
        try {
          // opencode 2.5.0 завершает ход событием session.execution.succeeded
          // (session.idle не публикуется). delete() заодно проверяет членство:
          // сессию не из реестра (интерактивную) насос не трогает, а закрытую
          // миссию забывает — дальше эта сессия работает как обычная.
          if (event.type === "session.execution.succeeded") {
            const sessionID = sessionIDOf(event.data)
            if (sessionID !== undefined && background.delete(sessionID)) settle(root(), sessionID, "succeeded")
            continue
          }
          if (event.type === "session.deleted") {
            const deletedID = sessionIDOf(event.data)
            if (deletedID !== undefined) {
              background.delete(deletedID)
              settle(root(), deletedID, "deleted")
            }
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
