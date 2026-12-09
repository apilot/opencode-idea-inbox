import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { CommandDefinition, CommandInvocation } from "@opencode/plugin/promise/command"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import plugin from "../src/server/index.js"
import * as store from "../src/store.js"

const roots: string[] = []

async function root(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "idea-inbox-server-"))
  roots.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(roots.map((dir) => fs.rm(dir, { recursive: true, force: true })))
  roots.length = 0
})

/** Событие шины V2: {type, data}. */
type BusEvent = { type: string; data?: unknown }

/** Опции subscribe, которые плагин передал шине. */
interface SubscribeOptions {
  signal?: AbortSignal
  types?: readonly string[]
}

/**
 * Управляемая шина: push кормит итератор subscribe, close завершает цикл,
 * fail — отказ итератора (обрыв шины).
 * Как настоящий EventDomain: после subscribe с types доставляет только их —
 * событие не из фильтра до цикла плагина не доходит.
 */
function eventBus() {
  const queue: BusEvent[] = []
  const waiters: {
    resolve: (result: IteratorResult<BusEvent>) => void
    reject: (error: unknown) => void
  }[] = []
  const subscriptions: SubscribeOptions[] = []
  let types: readonly string[] | undefined
  return {
    subscriptions,
    push(event: BusEvent): void {
      if (types !== undefined && !types.includes(event.type)) return
      const resolve = waiters.shift()?.resolve
      if (resolve !== undefined) resolve({ value: event, done: false })
      else queue.push(event)
    },
    close(): void {
      while (waiters.length > 0) waiters.shift()!.resolve({ value: undefined, done: true })
    },
    fail(error: unknown): void {
      while (waiters.length > 0) waiters.shift()!.reject(error)
    },
    subscribe(options: SubscribeOptions = {}) {
      subscriptions.push(options)
      types = options.types
      // cleanup() плагина абортит сигнал — шина обязана завершить итерацию,
      // как это делает настоящий EventDomain
      options.signal?.addEventListener("abort", () => this.close(), { once: true })
      return {
        [Symbol.asyncIterator]: () => ({
          next: (): Promise<IteratorResult<BusEvent>> =>
            queue.length > 0
              ? Promise.resolve({ value: queue.shift()!, done: false })
              : new Promise<IteratorResult<BusEvent>>((resolve, reject) => waiters.push({ resolve, reject })),
        }),
      }
    },
  }
}

interface RegistrationSpy {
  disposed: boolean
  dispose: () => Promise<void>
}

/** Прокачка микротасков: pump потребляет события асинхронно. */
const flush = async (ticks = 4): Promise<void> => {
  for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** Фоновая сессия, которую отвечает домен session харнесса. */
const SESSION = "ses_bg"

/** Тулы игнорируют большую часть контекста, но контракт требует его presence (как в tools.test.ts). */
const toolCtx = {
  sessionID: "ses_test" as ToolContext["sessionID"],
  agent: "build" as ToolContext["agent"],
  messageID: "msg_test" as ToolContext["messageID"],
  id: "call_test" as ToolContext["id"],
  signal: new AbortController().signal,
  progress: async () => {},
  tool: { call: () => { throw new Error("tool.call не используется в тестах") } } as unknown as ToolContext["tool"],
} satisfies ToolContext

/**
 * Минимальный V2-Context: transform-моки собирают регистрации, event-шина
 * управляется вручную. Домен session отвечает одной фоновой сессией —
 * реестр фоновых заполняется только через зарегистрированный тул idea_start.
 */
async function harness(directory: string) {
  const tools: Info[] = []
  const commands: CommandDefinition[] = []
  const registrations: RegistrationSpy[] = []
  const bus = eventBus()
  /** Прямые дочерние сессии (субагенты) — ответ session.list по parentID. */
  const children: { id: string; parentID: string }[] = []
  const session = {
    create: async () => ({ id: SESSION }),
    prompt: async () => ({}),
    list: async (input: { parentID?: string }) => ({
      data: children.filter((child) => child.parentID === input.parentID),
    }),
  }

  const registration = (): RegistrationSpy => {
    const spy: RegistrationSpy = { disposed: false, dispose: async () => {} }
    spy.dispose = async () => {
      spy.disposed = true
    }
    registrations.push(spy)
    return spy
  }

  const ctx = {
    location: { directory },
    tool: {
      transform: async (callback: (editor: unknown) => void) => {
        callback({ add: (definition: Info) => tools.push(definition) })
        return registration()
      },
    },
    command: {
      transform: async (callback: (editor: unknown) => void) => {
        callback({ add: (definition: CommandDefinition) => commands.push(definition) })
        return registration()
      },
    },
    event: { subscribe: (options: SubscribeOptions) => bus.subscribe(options) },
    session,
  } as unknown as Plugin.Context

  const cleanup = await plugin.setup(ctx)
  return { tools, commands, registrations, bus, children, session, cleanup: cleanup ?? (() => {}) }
}

type Harness = Awaited<ReturnType<typeof harness>>

const tool = (h: Harness, name: string): Info => {
  const found = h.tools.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`тул ${name} не зарегистрирован`)
  return found
}

/** Прямая форма /ideas из сессии sessionID (по умолчанию — интерактивная ses_main). */
const ideas = (h: Harness, args: string, sessionID = "ses_main"): Promise<void> => {
  const found = h.commands.find((candidate) => candidate.name === "ideas")
  if (found === undefined) throw new Error("команда ideas не зарегистрирована")
  return found.execute({
    sessionID: sessionID as CommandInvocation["sessionID"],
    prompt: { text: args },
    delivery: "steer",
  })
}

/** Терминальное событие хода сессии (v2.5.0: session.idle не публикуется). */
const succeeded = async (h: Harness, sessionID = SESSION): Promise<void> => {
  h.bus.push({ type: "session.execution.succeeded", data: { sessionID } })
  await flush()
}

/** Начало хода сессии — для субагента значит «бежит». */
const started = async (h: Harness, sessionID: string): Promise<void> => {
  h.bus.push({ type: "session.execution.started", data: { sessionID } })
  await flush()
}

describe("setup", () => {
  test("registers four tools and two commands, cleanup disposes everything", async () => {
    // Arrange + Act
    const worktree = await root()
    const h = await harness(worktree)

    // Assert — тулы и нативные слэш-команды
    expect(h.tools.map((tool) => tool.name)).toEqual(["idea_add", "idea_list", "idea_update", "idea_start"])
    expect(h.commands.map((command) => command.name)).toEqual(["idea", "ideas"])
    expect(h.registrations.every((registration) => !registration.disposed)).toBeTrue()

    // Cleanup — регистрации освобождены
    h.cleanup()
    await flush()
    expect(h.registrations.every((registration) => registration.disposed)).toBeTrue()
  })

  test("after cleanup events no longer settle statuses", async () => {
    // Arrange — фоновая миссия запущена, плагин выгружен до её завершения
    const worktree = await root()
    const h = await harness(worktree)
    const idea = store.add(worktree, "опоздала на автобус")
    await tool(h, "idea_start").execute({ id: idea.id }, toolCtx)
    h.cleanup()
    await flush()

    // Act — событие пришло после выгрузки плагина
    await succeeded(h)

    // Assert — цикл событий мёртв, статус не тронут
    expect(store.find(worktree, idea.id)?.status).toBe("in_progress")
  })
})

describe("подписка на шину", () => {
  test("фильтр types — ровно те типы событий, которые обрабатывает цикл (K8)", async () => {
    // Arrange — типы берутся из исходника цикла, а не из константы плагина:
    // новая ветка `event.type === "…"` без записи в фильтр роняет сторож.
    // Пробелы вокруг === не значимы: форматтер не должен ронять сторож.
    const worktree = await root()
    const source = await fs.readFile(new URL("../src/server/index.ts", import.meta.url), "utf8")
    const handled = [...source.matchAll(/event\.type\s*===\s*"([a-z.]+)"/g)].map((match) => match[1]!)

    // Act
    const h = await harness(worktree)

    // Assert — без фильтра хост доставил бы плагину все события шины
    const types = h.bus.subscriptions[0]?.types
    expect(types).toBeDefined()
    expect([...types!].sort()).toEqual([...new Set(handled)].sort())
  })
})

/** diag.log плагина — единственный лог плагина: <worktree>/.opencode/idea-inbox/diag.log. */
const diagLog = async (worktree: string): Promise<string> =>
  fs.readFile(path.join(worktree, ".opencode", "idea-inbox", "diag.log"), "utf8")

describe("обрыв цикла событий", () => {
  test("отказ шины оставляет след в diag.log плагина", async () => {
    // Arrange
    const worktree = await root()
    const h = await harness(worktree)

    // Act — итератор подписки отказал: автомат закрытия миссий мёртв
    h.bus.fail(new Error("шина событий отказала"))
    await flush()

    // Assert — причина доступна в логе плагина, а не пропадает
    const diag = await diagLog(worktree)
    expect(diag).toContain("srv.error")
    expect(diag).toContain("шина событий отказала")
  })

  test("выгрузка плагина — штатная остановка, без записи об обрыве", async () => {
    // Arrange
    const worktree = await root()
    const h = await harness(worktree)

    // Act
    h.cleanup()
    await flush()

    // Assert
    expect(await diagLog(worktree).catch(() => "")).not.toContain("srv.error")
  })
})

describe("session.execution.succeeded", () => {
  test("закрывает in_progress идеи фоновой миссии (idea_start)", async () => {
    // Arrange
    const worktree = await root()
    const h = await harness(worktree)
    const idea = store.add(worktree, "фоновая задача")
    await tool(h, "idea_start").execute({ id: idea.id }, toolCtx)

    // Act
    await succeeded(h)

    // Assert
    expect(store.find(worktree, idea.id)?.status).toBe("done")
    expect(store.find(worktree, idea.id)?.sessionID).toBe(SESSION)
  })

  test("/ideas start — та же фоновая миссия: закрывается", async () => {
    // Arrange
    const worktree = await root()
    const h = await harness(worktree)
    const idea = store.add(worktree, "фоновая задача из команды")
    await ideas(h, `start ${idea.id}`, SESSION)

    // Act
    await succeeded(h)

    // Assert
    expect(store.find(worktree, idea.id)?.status).toBe("done")
  })

  test("интерактивную сессию пикера не закрывает — приёмка явная (/ideas done)", async () => {
    // Arrange — пикер ставит in_progress и привязывает сессию напрямую в стор
    const worktree = await root()
    const h = await harness(worktree)
    const idea = store.add(worktree, "задача из пикера")
    store.update(worktree, idea.id, { status: "in_progress", sessionID: "ses_main" })

    // Act — ход модели в интерактивной сессии завершён
    await succeeded(h, "ses_main")

    // Assert — остаётся ◐ до явного /ideas done <id>
    expect(store.find(worktree, idea.id)?.status).toBe("in_progress")
  })

  test("/ideas run не регистрирует текущую сессию как фоновую", async () => {
    // Arrange
    const worktree = await root()
    const h = await harness(worktree)
    const idea = store.add(worktree, "задача в текущем окне")
    await ideas(h, `run ${idea.id}`)

    // Act
    await succeeded(h, "ses_main")

    // Assert
    expect(store.find(worktree, idea.id)?.status).toBe("in_progress")
  })

  test("ignores ideas of other sessions and non-running statuses", async () => {
    // Arrange — реестровая сессия ses_bg; чужая сессия и pending-идея закрываться не должны
    const worktree = await root()
    const h = await harness(worktree)
    const idea = store.add(worktree, "миссия реестровой сессии")
    await tool(h, "idea_start").execute({ id: idea.id }, toolCtx)
    const foreign = store.add(worktree, "чужая сессия")
    store.update(worktree, foreign.id, { status: "in_progress", sessionID: "ses_other" })
    const pending = store.add(worktree, "ещё не запущена")
    store.update(worktree, pending.id, { status: "pending", sessionID: SESSION })

    // Act
    await succeeded(h)

    // Assert
    expect(store.find(worktree, idea.id)?.status).toBe("done")
    expect(store.find(worktree, foreign.id)?.status).toBe("in_progress")
    expect(store.find(worktree, pending.id)?.status).toBe("pending")
  })

  test("закрыв сессию, насос забывает её: повторный succeeded ничего не закрывает", async () => {
    // Arrange — миссия закрыта, а в ту же сессию позже взяли идею уже интерактивно
    const worktree = await root()
    const h = await harness(worktree)
    const mission = store.add(worktree, "первая миссия")
    await tool(h, "idea_start").execute({ id: mission.id }, toolCtx)
    await succeeded(h)
    expect(store.find(worktree, mission.id)?.status).toBe("done")
    const later = store.add(worktree, "взята в той же сессии вручную")
    store.update(worktree, later.id, { status: "in_progress", sessionID: SESSION })

    // Act
    await succeeded(h)

    // Assert — сессия больше не фоновая миссия
    expect(store.find(worktree, later.id)?.status).toBe("in_progress")
  })

  describe("субагенты миссии (K10)", () => {
    test("не закрывает миссию, пока у её сессии бегут дочерние сессии", async () => {
      // Arrange — ход миссии окончен, но субагент ещё работает
      const worktree = await root()
      const h = await harness(worktree)
      const idea = store.add(worktree, "миссия с субагентами")
      await tool(h, "idea_start").execute({ id: idea.id }, toolCtx)
      h.children.push({ id: "ses_child", parentID: SESSION })
      await started(h, "ses_child")

      // Act — промежуточный succeeded: отчёт субагента ещё разбудит сессию
      await succeeded(h)

      // Assert — идея и реестр на месте
      expect(store.find(worktree, idea.id)?.status).toBe("in_progress")

      // Финальный succeeded, когда субагенты закончились
      await succeeded(h, "ses_child")
      await succeeded(h)
      expect(store.find(worktree, idea.id)?.status).toBe("done")
    })

    test("закончившиеся дочерние сессии миссию не удерживают", async () => {
      // Arrange — субагент отчитался до конца хода миссии
      const worktree = await root()
      const h = await harness(worktree)
      const idea = store.add(worktree, "субагенты уже отчитались")
      await tool(h, "idea_start").execute({ id: idea.id }, toolCtx)
      h.children.push({ id: "ses_child", parentID: SESSION })
      await started(h, "ses_child")
      await succeeded(h, "ses_child")

      // Act
      await succeeded(h)

      // Assert
      expect(store.find(worktree, idea.id)?.status).toBe("done")
    })

    test("упавшие или прерванные дочерние сессии миссию не удерживают", async () => {
      // Arrange
      const worktree = await root()
      const h = await harness(worktree)
      const idea = store.add(worktree, "субагент упал")
      await tool(h, "idea_start").execute({ id: idea.id }, toolCtx)
      h.children.push(
        { id: "ses_failed", parentID: SESSION },
        { id: "ses_interrupted", parentID: SESSION },
      )
      await started(h, "ses_failed")
      await started(h, "ses_interrupted")
      h.bus.push({ type: "session.execution.failed", data: { sessionID: "ses_failed", error: { type: "unknown", message: "boom" } } })
      h.bus.push({ type: "session.execution.interrupted", data: { sessionID: "ses_interrupted", reason: "user" } })
      await flush()

      // Act
      await succeeded(h)

      // Assert
      expect(store.find(worktree, idea.id)?.status).toBe("done")
    })

    test("бегущие сессии чужих родителей миссию не удерживают", async () => {
      // Arrange — бегущий субагент принадлежит другой сессии
      const worktree = await root()
      const h = await harness(worktree)
      const idea = store.add(worktree, "миссия без субагентов")
      await tool(h, "idea_start").execute({ id: idea.id }, toolCtx)
      await started(h, "ses_foreign_child")

      // Act
      await succeeded(h)

      // Assert
      expect(store.find(worktree, idea.id)?.status).toBe("done")
    })

    test("ошибка запроса дочерних сессий не закрывает миссию раньше времени", async () => {
      // Arrange — хост не ответил на session.list
      const worktree = await root()
      const h = await harness(worktree)
      const idea = store.add(worktree, "хост недоступен")
      await tool(h, "idea_start").execute({ id: idea.id }, toolCtx)
      h.session.list = async () => {
        throw new Error("ipc down")
      }

      // Act
      await succeeded(h)

      // Assert — не знаю, закончилась ли миссия — не закрываю
      expect(store.find(worktree, idea.id)?.status).toBe("in_progress")
    })
  })
})

describe("session.execution.interrupted / failed", () => {
  /** Прерванный или упавший ход сессии миссии (payload по schema события). */
  const stopped = async (
    h: Harness,
    type: "session.execution.interrupted" | "session.execution.failed",
    sessionID = SESSION,
  ): Promise<void> => {
    const data =
      type === "session.execution.failed"
        ? { sessionID, error: { type: "unknown", message: "boom" } }
        : { sessionID, reason: "user" }
    h.bus.push({ type, data })
    await flush()
  }

  test.each(["session.execution.interrupted", "session.execution.failed"] as const)(
    "%s: идеи фоновой миссии назад в pending тем же путём, что session.deleted",
    async (type) => {
      // Arrange
      const worktree = await root()
      const h = await harness(worktree)
      const idea = store.add(worktree, "миссия со сбоем")
      await tool(h, "idea_start").execute({ id: idea.id }, toolCtx)

      // Act — ход не доехал до конца
      await stopped(h, type)

      // Assert — как при удалении сессии: идея в очереди, привязка снята
      const stored = store.find(worktree, idea.id)
      expect(stored?.status).toBe("pending")
      expect(stored?.sessionID).toBeNull()
    },
  )

  test("interrupted с причиной superseded: ход заменён новым — идея остаётся in_progress, поздний succeeded закрывает", async () => {
    // Arrange
    const worktree = await root()
    const h = await harness(worktree)
    const idea = store.add(worktree, "ход миссии заменили новым")
    await tool(h, "idea_start").execute({ id: idea.id }, toolCtx)

    // Act — старый ход вытеснен, работа миссии продолжается
    h.bus.push({ type: "session.execution.interrupted", data: { sessionID: SESSION, reason: "superseded" } })
    await flush()

    // Assert — не исход миссии: идея и реестр на месте
    expect(store.find(worktree, idea.id)?.status).toBe("in_progress")

    // Новый ход дошёл до конца
    await succeeded(h)
    expect(store.find(worktree, idea.id)?.status).toBe("done")
  })

  test.each(["session.execution.interrupted", "session.execution.failed"] as const)(
    "%s: сессия миссии забывается — поздний succeeded возвращённую идею не закрывает",
    async (type) => {
      // Arrange
      const worktree = await root()
      const h = await harness(worktree)
      const idea = store.add(worktree, "миссия со сбоем")
      await tool(h, "idea_start").execute({ id: idea.id }, toolCtx)
      await stopped(h, type)

      // Act — сессия после сбоя дошла до конца уже без миссии
      await succeeded(h)

      // Assert
      expect(store.find(worktree, idea.id)?.status).toBe("pending")
    },
  )

  test.each(["session.execution.interrupted", "session.execution.failed"] as const)(
    "%s: интерактивную сессию не трогает",
    async (type) => {
      // Arrange — идею взяли вручную; прерывание интерактивной сессии — обычное действие
      const worktree = await root()
      const h = await harness(worktree)
      const idea = store.add(worktree, "взята вручную")
      store.update(worktree, idea.id, { status: "in_progress", sessionID: "ses_main" })

      // Act
      await stopped(h, type, "ses_main")

      // Assert — приёмка остаётся явной (/ideas done)
      expect(store.find(worktree, idea.id)?.status).toBe("in_progress")
    },
  )
})

describe("session.deleted", () => {
  test("returns in_progress ideas of the session to pending and clears binding", async () => {
    // Arrange
    const worktree = await root()
    const h = await harness(worktree)
    const idea = store.add(worktree, "сессию удалили")
    store.update(worktree, idea.id, { status: "in_progress", sessionID: "ses_gone" })

    // Act
    h.bus.push({ type: "session.deleted", data: { sessionID: "ses_gone" } })
    await flush()

    // Assert
    const stored = store.find(worktree, idea.id)
    expect(stored?.status).toBe("pending")
    expect(stored?.sessionID).toBeNull()
  })

  test("legacy info.id form is supported too", async () => {
    // Arrange — sessionIDOf поддерживает v1-форму data.info.id
    const worktree = await root()
    const h = await harness(worktree)
    const idea = store.add(worktree, "легаси-событие")
    store.update(worktree, idea.id, { status: "in_progress", sessionID: "ses_legacy" })

    // Act
    h.bus.push({ type: "session.deleted", data: { info: { id: "ses_legacy" } } })
    await flush()

    // Assert
    expect(store.find(worktree, idea.id)?.status).toBe("pending")
    expect(store.find(worktree, idea.id)?.sessionID).toBeNull()
  })

  test("session without ideas is a no-op", async () => {
    const worktree = await root()
    const h = await harness(worktree)
    const idea = store.add(worktree, "не привязана")

    h.bus.push({ type: "session.deleted", data: { sessionID: "ses_empty" } })
    await flush()

    expect(store.find(worktree, idea.id)?.status).toBe("pending")
  })

  test("удаляет фоновую сессию из реестра: поздний succeeded не закрывает возвращённую идею", async () => {
    // Arrange — фоновую сессию удалили, идея вернулась в pending
    const worktree = await root()
    const h = await harness(worktree)
    const idea = store.add(worktree, "сессию миссии удалили")
    await tool(h, "idea_start").execute({ id: idea.id }, toolCtx)
    h.bus.push({ type: "session.deleted", data: { sessionID: SESSION } })
    await flush()
    expect(store.find(worktree, idea.id)?.status).toBe("pending")

    // Act
    await succeeded(h)

    // Assert — сессии больше нет в реестре, идеи она не закрывает
    expect(store.find(worktree, idea.id)?.status).toBe("pending")
  })

  test("malformed event without sessionID does not kill the pump (H3)", async () => {
    // Arrange
    const worktree = await root()
    const h = await harness(worktree)
    const idea = store.add(worktree, "целость")
    await tool(h, "idea_start").execute({ id: idea.id }, toolCtx)

    // Act — data без sessionID и info не должен ронять цикл
    h.bus.push({ type: "session.deleted", data: {} })
    await flush()
    h.bus.push({ type: "session.execution.succeeded", data: {} })
    await flush()
    h.bus.push({ type: "session.deleted", data: undefined })
    await flush()

    // Assert — pump жив: следующее валидное событие отрабатывает
    await succeeded(h)
    expect(store.find(worktree, idea.id)?.status).toBe("done")
  })

  test("store failure inside settle does not kill the pump (H2)", async () => {
    // корень, в котором стор не может создать каталог
    const h = await harness("/proc/idea-inbox-cannot-exist")

    // Act — оба события проглатываются, цикл не падает
    h.bus.push({ type: "session.execution.succeeded", data: { sessionID: "ses_any" } })
    await flush()
    h.bus.push({ type: "session.deleted", data: { sessionID: "ses_any" } })
    await flush()

    h.cleanup()
  })
})
