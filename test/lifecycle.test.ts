import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { CommandDefinition, CommandInvocation } from "@opencode/plugin/promise/command"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import { create as createCommands } from "../src/server/commands.js"
import plugin from "../src/server/index.js"
import { create } from "../src/server/tools.js"
import * as store from "../src/store.js"

/** V2 create() возвращает массив — доступ к тулу по имени. */
const tool = (tools: Info[], name: string): Info => {
  const found = tools.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`тул ${name} не зарегистрирован`)
  return found
}

const command = (commands: CommandDefinition[], name: string): CommandDefinition => {
  const found = commands.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`команда ${name} не зарегистрирована`)
  return found
}

const roots: string[] = []

async function root(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "idea-inbox-lifecycle-"))
  roots.push(dir)
  return dir
}

afterEach(async () => {
  setSystemTime() // снять мок времени
  await Promise.all(roots.map((dir) => fs.rm(dir, { recursive: true, force: true })))
  roots.length = 0
})

/** Тулы игнорируют большую часть контекста, но контракт требует его presence (как в tools.test.ts). */
const toolCtx = {
  sessionID: "ses_test" as ToolContext["sessionID"],
  agent: "build" as ToolContext["agent"],
  messageID: "msg_test" as ToolContext["messageID"],
  id: "call_test" as ToolContext["id"],
  signal: new AbortController().signal,
  progress: async () => {},
  // 2.4.3+: context.tool.call — вызов других тулов; в тестах не используется
  tool: { call: () => { throw new Error("tool.call не используется в тестах") } } as unknown as ToolContext["tool"],
} satisfies ToolContext

type ServerContext = Parameters<typeof create>[1]

/** Контекст-заглушка: create/prompt сессий фиксируются, но не влияют на стор. */
function fakeSession(): ServerContext {
  return {
    session: {
      create: async () => ({ id: "ses_unused" }),
      prompt: async () => ({}),
    },
  } as unknown as ServerContext
}

/** Прямая форма /ideas — по умолчанию в сессии ses_test, как и тулы. */
const ideas = (commands: CommandDefinition[], args: string, sessionID = "ses_test"): Promise<void> =>
  command(commands, "ideas").execute({
    sessionID: sessionID as CommandInvocation["sessionID"],
    prompt: { text: args },
    delivery: "steer",
  })

/** Событие шины V2: {type, data}. */
type BusEvent = { type: string; data?: unknown }

/**
 * Ручная шина: push() кормит насос событий плагина (server/index.ts),
 * сам объект — async-итерируемый, как настоящий EventDomain.
 */
function eventBus() {
  const queue: BusEvent[] = []
  const waiters: (() => void)[] = []
  return {
    push(event: BusEvent): void {
      queue.push(event)
      waiters.shift()?.()
    },
    [Symbol.asyncIterator]() {
      return {
        next: async (): Promise<IteratorResult<BusEvent>> => {
          while (queue.length === 0) await new Promise<void>((resolve) => waiters.push(resolve))
          return { value: queue.shift()!, done: false }
        },
      }
    },
  }
}

/** Прокачка микротасков: насос плагина читает шину асинхронно. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * Плагин целиком (server/index.ts) над ручной шиной — возвращает его команды.
 * Регистрации тулов здесь не нужны: переходы по session.* делает насос событий.
 */
async function setup(directory: string, bus: AsyncIterable<BusEvent>): Promise<CommandDefinition[]> {
  const commands: CommandDefinition[] = []
  const registration = { dispose: async () => {} }
  const ctx = {
    location: { directory },
    tool: { transform: async () => registration },
    command: {
      transform: async (callback: (editor: unknown) => void) => {
        callback({ add: (definition: CommandDefinition) => commands.push(definition) })
        return registration
      },
    },
    event: { subscribe: () => bus },
    session: fakeSession().session,
  } as unknown as Plugin.Context
  await plugin.setup(ctx)
  return commands
}

describe("жизненный цикл идеи: тулы агента + прямые команды /ideas", () => {
  test("add → run → done остаются активными, documented уходит в архив, updatedAt растёт", async () => {
    // Arrange — фиксированное время: тулы и команды не принимают now, детерминизм через setSystemTime
    const worktree = await root()
    const background = new Set<string>()
    const ctx = fakeSession()
    const tools = create(() => worktree, ctx, background)
    const commands = createCommands(() => worktree, ctx, background)
    setSystemTime(new Date("2026-09-13T10:00:00.000Z"))

    // Act 1 — идея добавлена и видна в списке
    await tool(tools, "idea_add").execute({ text: "дожить до архива" }, toolCtx)
    const id = store.active(worktree)[0]?.id ?? ""
    const stamps: (string | undefined)[] = [store.find(worktree, id)?.updatedAt]

    // Assert 1 — pending, глиф ○ в статусной колонке
    expect(store.find(worktree, id)?.status).toBe("pending")
    const listPending = await tool(tools, "idea_list").execute({}, toolCtx)
    expect(String(listPending.content)).toContain(id)
    expect(String(listPending.content)).toContain("○ pending")

    // Act 2 — в работу: статус ставит код команды, не модель
    setSystemTime(new Date("2026-09-13T10:01:00.000Z"))
    await ideas(commands, `run ${id}`)
    stamps.push(store.find(worktree, id)?.updatedAt)

    // Assert 2 — статус в сторе, ◐ в таблице
    expect(store.find(worktree, id)?.status).toBe("in_progress")
    const listRunning = String((await tool(tools, "idea_list").execute({}, toolCtx)).content)
    expect(listRunning).toContain(id)
    expect(listRunning).toContain("◐ in_progress")

    // Act 3 — выполнена: явная приёмка пользователем
    setSystemTime(new Date("2026-09-13T10:02:00.000Z"))
    await ideas(commands, `done ${id}`)
    stamps.push(store.find(worktree, id)?.updatedAt)

    // Assert 3 — ● и всё ещё в активном списке
    expect(store.find(worktree, id)?.status).toBe("done")
    const listDone = String((await tool(tools, "idea_list").execute({}, toolCtx)).content)
    expect(listDone).toContain(id)
    expect(listDone).toContain("● done")

    // Act 4 — документирована
    setSystemTime(new Date("2026-09-13T10:03:00.000Z"))
    await ideas(commands, `documented ${id}`)
    stamps.push(store.find(worktree, id)?.updatedAt)

    // Assert 4 — из дефолтного списка скрыта («Бэклог пуст»), в архиве по фильтру,
    // store.active её больше не возвращает
    const archive = String((await tool(tools, "idea_list").execute({ status: "documented" }, toolCtx)).content)
    expect(archive).toContain(id)
    expect(archive).toContain("✓ documented")
    expect(String((await tool(tools, "idea_list").execute({}, toolCtx)).content)).toContain("Бэклог пуст")
    expect(store.active(worktree)).toHaveLength(0)
    expect(store.byStatus(worktree, "documented").map((idea) => idea.id)).toEqual([id])

    // Assert — updatedAt монотонно растёт по всем переходам (ISO-строки сортируются как время)
    expect([...stamps].sort()).toEqual(stamps)
    expect(new Set(stamps).size).toBe(stamps.length)
    expect(stamps[0]).toBe("2026-09-13T10:00:00.000Z")
    expect(stamps.at(-1)).toBe("2026-09-13T10:03:00.000Z")
    expect(store.find(worktree, id)?.createdAt).toBe("2026-09-13T10:00:00.000Z")
  })
})

describe("удаление сессии", () => {
  test("в pending возвращаются только in_progress идеи сессии; done и documented не трогаются", async () => {
    // Arrange — три идеи одной сессии: одна в работе, две закрыты явными командами
    const worktree = await root()
    const bus = eventBus()
    const definitions = await setup(worktree, bus)
    const running = store.add(worktree, "сессию удалили во время работы")
    const finished = store.add(worktree, "успела стать done")
    const archived = store.add(worktree, "успела уйти в архив")
    for (const { id } of [running, finished, archived]) await ideas(definitions, `run ${id}`, "ses_gone")
    await ideas(definitions, `done ${finished.id}`, "ses_gone")
    await ideas(definitions, `documented ${archived.id}`, "ses_gone")
    // чужая идея в работе — в другой сессии
    const foreign = store.add(worktree, "чужая сессия")
    store.update(worktree, foreign.id, { status: "in_progress", sessionID: "ses_other" })

    // Act
    bus.push({ type: "session.deleted", data: { sessionID: "ses_gone" } })
    await flush()

    // Assert — вернулась единственная взятая в работу; закрытые и чужие не тронуты
    const after = (id: string) => store.find(worktree, id)
    expect(after(running.id)?.status).toBe("pending")
    expect(after(running.id)?.sessionID).toBeNull()
    expect(after(finished.id)?.status).toBe("done")
    expect(after(finished.id)?.sessionID).toBe("ses_gone")
    expect(after(archived.id)?.status).toBe("documented")
    expect(after(foreign.id)?.status).toBe("in_progress")
    expect(store.byStatus(worktree, "pending").map((idea) => idea.id)).toEqual([running.id])
  })
})
