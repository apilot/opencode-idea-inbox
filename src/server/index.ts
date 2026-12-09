import { Plugin } from "@opencode/plugin"
import { createRoot } from "../root.js"
import * as store from "../store.js"
import { create as createDiag } from "../tui/diag.js"
import { create as createCommands } from "./commands.js"
import { create as createTools } from "./tools.js"

/** Часть события шины, которой пользуется цикл: тип и payload. */
interface BusEvent {
  type: string
  data?: unknown
}

/**
 * Типы событий, которые обрабатывает цикл насоса. Подписка — только на них:
 * без фильтра хост доставляет плагину всю шину (message.part.updated и т.п.),
 * которую цикл всё равно отбрасывает. Сторож-тест сверяет список с ветками
 * цикла в этом файле.
 */
export const EVENT_TYPES = [
  "session.execution.started",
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

/** Строковое поле payload события, если оно есть и это строка (форма не гарантирована рантаймом). */
function stringField(data: unknown, field: string): string | undefined {
  const value = typeof data === "object" && data !== null ? (data as Record<string, unknown>)[field] : undefined
  return typeof value === "string" ? value : undefined
}

/**
 * Достаёт sessionID из data события V2. Форма не гарантирована рантаймом:
 * session.execution.succeeded несёт {sessionID}, у session.deleted поле
 * может лежать в info.id (как в V1) — поддерживаем оба варианта.
 */
function sessionIDOf(data: unknown): string | undefined {
  const direct = stringField(data, "sessionID")
  if (direct !== undefined) return direct
  const info = typeof data === "object" && data !== null ? (data as Record<string, unknown>).info : undefined
  return stringField(info, "id")
}

/**
 * Бегут ли у сессии прямые дочерние сессии (субагенты). opencode 2.5.0
 * публикует session.execution.succeeded по концу каждого хода сессии, даже
 * когда её субагенты ещё работают: их отчёт потом будит сессию, и у неё
 * будет ещё один ход. Бегущие дочерние и значат «миссия ещё идёт».
 *
 * Бегущую сессию видно только по шине: started пришёл, терминального
 * события ещё не было (ready-состояния чужих сессий в SDK плагина нет).
 */
async function hasRunningChildren(ctx: Plugin.Context, running: Running, sessionID: string): Promise<boolean> {
  const children = await ctx.session.list({ parentID: sessionID })
  return children.data.some((child) => running.has(child.id))
}

/** Состояние цикла: где стор, реестр фоновых миссий и бегущие сессии. */
interface Pump {
  root: () => string
  ctx: Plugin.Context
  background: Set<string>
  running: Running
}

type Running = Set<string>

/**
 * succeeded закрывает фоновую миссию — если у её сессии не бегут субагенты:
 * тогда не закрываем и сессию из реестра не выбрасываем, финальный succeeded
 * после их отчёта закроет.
 */
async function succeedMission(sessionID: string, pump: Pump): Promise<void> {
  if (!pump.background.has(sessionID)) return
  if (await hasRunningChildren(pump.ctx, pump.running, sessionID)) return
  pump.background.delete(sessionID)
  settle(pump.root(), sessionID, "done")
}

/**
 * Одно событие шины → финал сессий (см. EVENT_TYPES). Автоматически
 * закрываются только фоновые миссии (idea_start, /ideas start): их сессии
 * живут в реестре background. Интерактивные (пикер, /ideas run)
 * принимаются явно — /ideas done.
 */
async function settleMission(event: BusEvent, pump: Pump): Promise<void> {
  const sessionID = sessionIDOf(event.data)
  if (sessionID === undefined) return
  const { background, running } = pump
  if (event.type === "session.execution.started") {
    running.add(sessionID)
    return
  }
  if (event.type === "session.deleted") {
    // Сессии больше нет: идеи in_progress возвращаем в очередь независимо
    // от того, была ли она миссией.
    running.delete(sessionID)
    background.delete(sessionID)
    settle(pump.root(), sessionID, "pending")
    return
  }
  if (event.type === "session.execution.succeeded") {
    running.delete(sessionID)
    await succeedMission(sessionID, pump)
  } else if (event.type === "session.execution.interrupted" || event.type === "session.execution.failed") {
    // interrupted с причиной superseded — не исход миссии: ход в той же
    // сессии заменён новым и работа продолжается. Идея, реестр и бегущая
    // сессия остаются как были — итог придёт с концом нового хода.
    if (event.type === "session.execution.interrupted" && stringField(event.data, "reason") === "superseded") return
    running.delete(sessionID)
    // Ход миссии оборвался без результата — идея назад в pending тем же
    // путём, что при удалении сессии. Интерактивные не трогаем: прерывание
    // там рядовое, приёмка остаётся явной (/ideas done).
    if (background.delete(sessionID)) settle(pump.root(), sessionID, "pending")
  }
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
    // Корень checkout'а хост резолвил сам (location.project.directory — git
    // worktree, hg-репозиторий, realpath): git не зовём. Хосту без поля —
    // общий с TUI резолвер по директории.
    const root = createRoot(() => ctx.location.directory, () => ctx.location.project?.directory ?? null)
    const diag = createDiag(root)
    const background = new Set<string>()

    const tools = await ctx.tool.transform((editor) => {
      for (const tool of createTools(root, ctx, background)) editor.add(tool)
    })

    // Нативные слэш-команды /idea и /ideas — замена markdown-команд из v1.
    const commands = await ctx.command.transform((editor) => {
      for (const command of createCommands(root, ctx, background)) editor.add(command)
    })

    // Шина событий: started/терминальные события хода отмечают бегущие
    // сессии; succeeded закрывает фоновые миссии; interrupted, failed и
    // deleted возвращают идеи in_progress в очередь. AbortSignal из cleanup
    // останавливает цикл.
    const controller = new AbortController()
    const pump: Pump = { root, ctx, background, running: new Set<string>() }
    const loop = (async () => {
      for await (const event of ctx.event.subscribe({ types: [...EVENT_TYPES], signal: controller.signal })) {
        // Стор может быть временно недоступен (конкурентная запись → BUSY
        // после таймаута), хост — не ответить на запрос дочерних сессий:
        // событие не должно ронять цикл — статус доедет следующим событием
        // или явным /ideas done <id>.
        try {
          await settleMission(event, pump)
        } catch {
          // транзиентная ошибка — молча пропускаем
        }
      }
    })()
    // Обрыв шины не должен ронять хост, но и не проходит бесследно: без
    // записи цикл умирал молча, а идеи зависали in_progress до перезагрузки
    // плагина. След причины — в diag.log рядом со стором (тот же файл, что
    // ведёт TUI-часть); своих «логов сервера» у плагина нет.
    void loop.catch((error: unknown) => {
      diag.log("srv.error", { message: String(error) })
    })

    return () => {
      controller.abort()
      void tools.dispose()
      void commands.dispose()
    }
  },
})
