import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { createStore, produce } from "solid-js/store/dist/store.js"
import type { Plugin } from "@opencode/plugin/tui"
import { register } from "../src/tui/sidebar.js"
import { create as createTuiRoot, type Listener, type Root } from "../src/tui/root.js"
import * as store from "../src/store.js"

/** Корень, известный сразу: готовность адаптера проверена в test/root.test.ts, здесь она не нужна. */
const ready = (read: () => string | undefined): Root => Object.assign(read, { subscribe: (): (() => void) => () => {} })

/**
 * Живой рендер-тест сайдбара: настоящий @opentui/solid-рендер (testRender),
 * настоящий стор (SQLite в tempdir), настоящий poll-таймер. Проверяем
 * главный контракт пользовательского UX: идея, добавленная БЕЗ перемонти-
 * рования сайдбара (capture-хоткеем, тулом агента из другой сессии),
 * появляется на экране сама — свежим кадром, без переоткрытия сайдбара.
 *
 * Кадры берём captureCharFrame после wall-clock сна: проходы waitForFrame
 * длятся ~1мс каждый, poll-интервал (25мс в тестах) между ними не
 * простреливается — таймер голодает и предикат не дожидается.
 */

const roots: string[] = []
const renders: { dispose: () => void }[] = []
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Кадр после 3+ poll-тиков: состояние долетело до стора, рендер сброшен во flush. */
async function frameOf(tui: { flush: () => Promise<void>; captureCharFrame: () => string }): Promise<string> {
  await sleep(90)
  await tui.flush()
  return tui.captureCharFrame()
}

async function root(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "idea-inbox-sb-"))
  roots.push(dir)
  return dir
}

afterEach(async () => {
  renders.forEach((r) => r.dispose())
  renders.length = 0
  await Promise.all(roots.map((dir) => fs.rm(dir, { recursive: true, force: true })))
  roots.length = 0
})

/**
 * Стаб шины событий хоста (ctx.data): on(type, handler) возвращает отписку,
 * emit доставляет событие живым подписчикам типа — как настоящая шина.
 */
function stubBus() {
  const handlers = new Map<string, Set<(event: unknown) => void>>()
  const unsubscribed: string[] = []
  return {
    on: (type: string, handler: (event: unknown) => void) => {
      handlers.set(type, (handlers.get(type) ?? new Set()).add(handler))
      return () => {
        handlers.get(type)?.delete(handler)
        unsubscribed.push(type)
      }
    },
    emit: (type: string, data: object) => {
      handlers.get(type)?.forEach((handler) => handler({ type, data }))
    },
    types: (): string[] => [...handlers.keys()].sort(),
    unsubscribed,
  }
}

/** Минимальный стаб TUI-контекста: забираем render слота, тема — реальные RGBA. */
function stubTui() {
  const claims: { append: string; render: () => unknown }[] = []
  const bus = stubBus()
  const ctx = {
    ui: {
      slot: (claim: { append: string; render: () => unknown }) => {
        claims.push(claim)
        return () => {}
      },
    },
    // memory-стор как у хоста: стартует с initial плагина, реальный solid-store
    // (клиентская сборка), мутатор — produce-семантика над драфтом
    storage: {
      memory: (_key: string, options: { initial: object }) => {
        const [memoryState, setMemoryState] = createStore(options.initial as { view: unknown })
        return [
          memoryState,
          (mutation: (draft: { view: unknown }) => void) => setMemoryState(produce(mutation)),
        ] as const
      },
    },
    data: { on: bus.on },
    theme: {
      text: {
        base: RGBA.fromHex("#ffffff"),
        muted: RGBA.fromHex("#888888"),
        feedback: {
          info: { base: RGBA.fromHex("#88aaff") },
          success: { base: RGBA.fromHex("#88ff88") },
          error: { base: RGBA.fromHex("#ff8888") },
        },
      },
    },
  } as unknown as Plugin.Context
  return { ctx, claims, bus }
}

describe("сайдбар: живой рендер бэклога", () => {
  test("свежая идея появляется в кадре после poll-тиков, без перемонтирования", async () => {
    // Arrange — стор с одной идеей, сайдбар смонтирован
    const dir = await root()
    store.add(dir, "уже в бэклоге")
    const { ctx, claims } = stubTui()
    const off = register(ctx, ready(() => dir), { pollMs: 25 })
    const tui = await testRender(() => claims[0]!.render() as never)
    renders.push({ dispose: () => tui.renderer.destroy() })

    const before = await frameOf(tui)
    expect(before).toContain("уже в бэклоге")

    // Act — добавляем свежую идею мимо UI (как capture-хоткей или тул агента)
    store.add(dir, "свежая мысль")
    const after = await frameOf(tui)

    // Assert — тот же смонтированный сайдбар показывает обе строки и счётчик 2
    expect(after).toContain("уже в бэклоге")
    expect(after).toContain("свежая мысль")
    expect(after).toMatch(/Idea Inbox \(2\)/)
    off()
  })

  test("удаление идеи исчезает из кадра само", async () => {
    // Arrange
    const dir = await root()
    const idea = store.add(dir, "временная мысль")
    const { ctx, claims } = stubTui()
    const off = register(ctx, ready(() => dir), { pollMs: 25 })
    const tui = await testRender(() => claims[0]!.render() as never)
    renders.push({ dispose: () => tui.renderer.destroy() })

    const before = await frameOf(tui)
    expect(before).toContain("временная мысль")

    // Act — удаляем мимо UI (команда remove из другой сессии)
    store.remove(dir, idea.id)
    const after = await frameOf(tui)

    // Assert — строка ушла, счётчик обнулился, пусто-подсказка вернулась
    expect(after).not.toContain("временная мысль")
    expect(after).toMatch(/Idea Inbox \(0\)/)
    expect(after).toContain("empty")
    off()
  })

  test("счётчик Idea Inbox (n) растёт без переоткрытия", async () => {
    // Arrange — пустой бэклог
    const dir = await root()
    const { ctx, claims } = stubTui()
    const off = register(ctx, ready(() => dir), { pollMs: 25 })
    const tui = await testRender(() => claims[0]!.render() as never)
    renders.push({ dispose: () => tui.renderer.destroy() })

    const empty = await frameOf(tui)
    expect(empty).toMatch(/Idea Inbox \(0\)/)

    // Act — две идеи подряд
    store.add(dir, "первая после пустого")
    const one = await frameOf(tui)
    expect(one).toMatch(/Idea Inbox \(1\)/)
    store.add(dir, "вторая после пустого")
    const two = await frameOf(tui)

    // Assert
    expect(two).toMatch(/Idea Inbox \(2\)/)
    expect(two).toContain("первая после пустого")
    expect(two).toContain("вторая после пустого")
    off()
  })

  test("первый кадр показывает бэклог сразу, не ждя poll-тика", async () => {
    // Arrange — идеи уже в сторе ДО монтирования; poll недоступен (60 с).
    // frameOf здесь не годится: его сон 90мс даёт первому тику успеть и
    // маскирует отсутствие мгновенного refresh при регистрации.
    const dir = await root()
    store.add(dir, "уже в бэклоге")
    const { ctx, claims } = stubTui()
    const off = register(ctx, ready(() => dir), { pollMs: 60_000 })
    const tui = await testRender(() => claims[0]!.render() as never)
    renders.push({ dispose: () => tui.renderer.destroy() })

    // Act — кадр сразу после монтирования, без wall-clock сна
    await tui.flush()
    const first = tui.captureCharFrame()

    // Assert — успеть мог только refresh при регистрации
    expect(first).toContain("уже в бэклоге")
    expect(first).toMatch(/Idea Inbox \(1\)/)
    expect(first).not.toContain("empty")
    off()
  })
})

describe("сайдбар: состояния кадра", () => {
  /** Директория с нечитаемым стором: файл БД — не SQLite, чтение падает. */
  async function broken(): Promise<string> {
    const dir = await root()
    await fs.mkdir(path.join(dir, ".opencode", "idea-inbox"), { recursive: true })
    await fs.writeFile(path.join(dir, ".opencode", "idea-inbox", "ideas.db"), "not a sqlite file")
    return dir
  }

  test("ошибка чтения базы — кадр показывает «list unavailable», а не «empty»", async () => {
    // Arrange — poll недоступен (60 с): кадр даёт только refresh при регистрации
    const dir = await broken()
    const { ctx, claims } = stubTui()
    const off = register(ctx, ready(() => dir), { pollMs: 60_000 })
    const tui = await testRender(() => claims[0]!.render() as never)
    renders.push({ dispose: () => tui.renderer.destroy() })

    // Act
    await tui.flush()
    const frame = tui.captureCharFrame()

    // Assert — сбой виден пользователю, а не только в diag.log
    expect(frame).toContain("list unavailable")
    expect(frame).not.toContain("empty")
    expect(frame).toMatch(/Idea Inbox \(0\)/)
    off()
  })

  test("после ошибки чтение восстанавливается: список возвращается в кадр", async () => {
    // Arrange — сайдбар читает здоровый стор
    const dir = await root()
    store.add(dir, "уже в бэклоге")
    const dead = await broken()
    let current = dir
    const { ctx, claims } = stubTui()
    const off = register(ctx, ready(() => current), { pollMs: 25 })
    const tui = await testRender(() => claims[0]!.render() as never)
    renders.push({ dispose: () => tui.renderer.destroy() })
    expect(await frameOf(tui)).toContain("уже в бэклоге")

    // Act 1 — корень указал на нечитаемый стор: сбой виден, устаревший список не выдаёт себя за текущий
    current = dead
    const failed = await frameOf(tui)
    expect(failed).toContain("list unavailable")
    expect(failed).not.toContain("уже в бэклоге")

    // Act 2 — стор снова читается
    current = dir
    const healed = await frameOf(tui)

    // Assert
    expect(healed).toContain("уже в бэклоге")
    expect(healed).not.toContain("list unavailable")
    off()
  })

  test("ключ стора ещё не готов — кадр не выдаёт себя ни за пустой, ни за сбой", async () => {
    // Arrange — хост ещё не назвал корень (готовность — см. «сайдбар: готовность корня»); poll недоступен
    const { ctx, claims } = stubTui()
    const off = register(ctx, ready(() => undefined), { pollMs: 60_000 })
    const tui = await testRender(() => claims[0]!.render() as never)
    renders.push({ dispose: () => tui.renderer.destroy() })

    // Act
    await tui.flush()
    const frame = tui.captureCharFrame()

    // Assert — ожидание, а не «пусто» и не «недоступен»
    expect(frame).toContain("waiting for the project root")
    expect(frame).not.toContain("empty")
    expect(frame).not.toContain("list unavailable")
    off()
  })
})

describe("сайдбар: обновление по событиям выполнения сессии", () => {
  /** Четыре события, на которые подписан сайдбар; данные — как у хоста. */
  const EXECUTION_EVENTS = [
    { type: "session.execution.started", data: { sessionID: "ses_mission" } },
    { type: "session.execution.succeeded", data: { sessionID: "ses_mission" } },
    { type: "session.execution.interrupted", data: { sessionID: "ses_mission", reason: "user" } },
    {
      type: "session.execution.failed",
      data: { sessionID: "ses_mission", error: { type: "provider.error", message: "boom" } },
    },
  ]
  const expectedTypes = EXECUTION_EVENTS.map((event) => event.type).sort()

  /** Сайдбар смонтирован, poll недоступен (60 с): кадр меняет только событие. */
  async function mount(dir: string) {
    const { ctx, claims, bus } = stubTui()
    const off = register(ctx, ready(() => dir), { pollMs: 60_000 })
    const tui = await testRender(() => claims[0]!.render() as never)
    renders.push({ dispose: () => tui.renderer.destroy() })
    const frame = async (): Promise<string> => {
      await tui.flush()
      return tui.captureCharFrame()
    }
    return { bus, off, frame }
  }

  test("подписан ровно на четыре session.execution.* — мёртвый session.idle не слушается", async () => {
    const dir = await root()
    const { bus, off } = await mount(dir)

    expect(bus.types()).toEqual(expectedTypes)
    off()
  })

  for (const { type, data } of EXECUTION_EVENTS) {
    test(`${type}: свежая запись видна сразу, не ждя poll`, async () => {
      const dir = await root()
      const { bus, off, frame } = await mount(dir)

      // Запись пришла мимо UI — без события кадр её не знает
      store.add(dir, "запись до события")
      expect(await frame()).not.toContain("запись до события")

      // Act
      bus.emit(type, data)

      // Assert
      expect(await frame()).toContain("запись до события")
      off()
    })
  }

  test("dispose снимает все подписки: события больше не обновляют кадр", async () => {
    const dir = await root()
    store.add(dir, "первая идея")
    const { bus, off, frame } = await mount(dir)

    bus.emit("session.execution.started", { sessionID: "ses_mission" })
    expect(await frame()).toMatch(/Idea Inbox \(1\)/)

    // Act — dispose, затем новая запись и все четыре события
    off()
    store.add(dir, "вторая идея")
    EXECUTION_EVENTS.forEach(({ type, data }) => bus.emit(type, data))
    const after = await frame()

    // Assert — кадр не изменился, каждая отписка вызвана ровно один раз
    expect(after).toMatch(/Idea Inbox \(1\)/)
    expect(after).not.toContain("вторая идея")
    expect([...bus.unsubscribed].sort()).toEqual(expectedTypes)
  })
})

describe("сайдбар: готовность корня", () => {
  test("бэклог появляется в кадре, как только хост назвал корень, — не ждя poll-тика", async () => {
    // Arrange — идея уже в сторе; poll недоступен (60 с); хост ещё не ответил.
    // Настоящий адаптер корня: синхронный root маскировал бы дефект (см. test/root.test.ts).
    const dir = await root()
    store.add(dir, "уже в бэклоге")
    let answer!: (location: { directory: string; project: { id: string; directory: string } }) => void
    const host = {
      location: { directory: dir },
      client: {
        location: {
          get: () => new Promise<{ directory: string; project: { id: string; directory: string } }>((resolve) => void (answer = resolve)),
        },
      },
    }
    const { ctx, claims } = stubTui()
    const full = { ...ctx, ...host } as unknown as Plugin.Context
    const off = register(full, createTuiRoot(full), { pollMs: 60_000 })
    const tui = await testRender(() => claims[0]!.render() as never)
    renders.push({ dispose: () => tui.renderer.destroy() })

    // До ответа хоста ключ неизвестен — идеи в кадре нет
    await tui.flush()
    expect(tui.captureCharFrame()).not.toContain("уже в бэклоге")

    // Act — хост назвал корень
    answer({ directory: dir, project: { id: "prj", directory: dir } })
    await sleep(10)
    await tui.flush()

    // Assert — кадр обновился без poll-тика
    const frame = tui.captureCharFrame()
    expect(frame).toContain("уже в бэклоге")
    expect(frame).toMatch(/Idea Inbox \(1\)/)
    off()
  })

  test("смена location на лету: кадр сразу уходит в ожидание и не показывает прежний список; новый — после ответа хоста", async () => {
    // Arrange — в каждом проекте своя идея; хост отвечает на каждый вопрос отдельным промисом
    const first = await root()
    const second = await root()
    store.add(first, "идея первого проекта")
    store.add(second, "идея второго проекта")
    let current = first
    const answers: ((location: { directory: string; project: { id: string; directory: string } }) => void)[] = []
    const { ctx, claims, bus } = stubTui()
    const full = {
      ...ctx,
      get location() {
        return { directory: current }
      },
      client: {
        location: {
          get: () =>
            new Promise<{ directory: string; project: { id: string; directory: string } }>((resolve) => void answers.push(resolve)),
        },
      },
    } as unknown as Plugin.Context
    const off = register(full, createTuiRoot(full), { pollMs: 60_000 })
    const tui = await testRender(() => claims[0]!.render() as never)
    renders.push({ dispose: () => tui.renderer.destroy() })
    answers[0]!({ directory: first, project: { id: "prj", directory: first } })
    await sleep(10)
    await tui.flush()
    expect(tui.captureCharFrame()).toContain("идея первого проекта")

    // Act — локация сменилась; опрос (здесь — событие шины) заметил новую директорию, ответ хоста ещё не пришёл
    current = second
    bus.emit("session.execution.started", { sessionID: "ses_mission" })
    await tui.flush()

    // Assert — кадр в ожидании: прежний список не выдаёт себя за текущий
    const waiting = tui.captureCharFrame()
    expect(waiting).toContain("waiting for the project root")
    expect(waiting).not.toContain("идея первого проекта")
    expect(waiting).toMatch(/Idea Inbox \(0\)/)

    // Ответ хоста — кадр показывает список нового проекта
    answers[1]!({ directory: second, project: { id: "prj", directory: second } })
    await sleep(10)
    await tui.flush()
    const frame = tui.captureCharFrame()
    expect(frame).toContain("идея второго проекта")
    expect(frame).not.toContain("waiting for the project root")
    off()
  })

  test("dispose снимает подписку на корень", async () => {
    // Arrange — корень, который считает подписчиков
    const dir = await root()
    const listeners = new Set<Listener>()
    const key = Object.assign(() => dir, {
      subscribe: (listener: Listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }) satisfies Root
    const { ctx } = stubTui()

    // Act
    const off = register(ctx, key)

    // Assert — подписка была и снята выгрузкой
    expect(listeners.size).toBe(1)
    off()
    expect(listeners.size).toBe(0)
  })
})
