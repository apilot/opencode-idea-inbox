import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createStore, produce } from "solid-js/store/dist/store.js"
import type { TestRendererSetup } from "@opentui/core/testing"
import type { Plugin } from "@opencode/plugin/tui"
import { registerTimedLeader } from "@opentui/keymap/addons"
import { createTestKeymap } from "@opentui/keymap/testing"
import { testRender, type JSX } from "@opentui/solid"
import { register } from "../src/tui/commands.js"
import { createLayer } from "../src/tui/preview.js"
import { create as createTuiRoot, type Listener, type Root } from "../src/tui/root.js"
import * as store from "../src/store.js"

/**
 * V2-порт тестов TUI-команд. V1-специфика (registerLayer с биндингами,
 * delete-mode, программное открытие палитры, DialogPrompt-хак) в V2 исчезла —
 * здесь проверяем новый контракт: реактивный keymap-слой, диалоги ui.dialog,
 * mission через client.session.prompt, guard устаревших take-команд.
 */

const roots: string[] = []

async function root(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "idea-inbox-tui-"))
  roots.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(roots.map((dir) => fs.rm(dir, { recursive: true, force: true })))
  roots.length = 0
})

interface LayerCommand {
  id: string
  title: string
  bind?: string
  run: () => void
}

interface LayerSnapshot {
  mode: string
  priority: number
  commands: LayerCommand[]
}

/**
 * memory-стор как у хоста: реальный solid-store (клиентская сборка через
 * алиас), мутатор — функция над драфтом. Ключ игнорируем — каждый стаб
 * изолирован.
 */
function memoryStore() {
  const [state, setState] = createStore({ ideas: [] as unknown[] })
  return [state, (mutation: (draft: { ideas: unknown[] }) => void) => setState(produce(mutation))] as const
}

/** Минимальный TUI-контекст: слой/диалоги/тосты/роутер пишутся в логи. */
function stubTui(opts: { promptFails?: boolean; promptPending?: () => Promise<unknown> } = {}) {
  const factories: (() => LayerSnapshot)[] = []
  const prompts: { sessionID: string; text: string }[] = []
  const toasts: { message: string; variant: string }[] = []
  const slots: { append: string }[] = []
  const dialogs = {
    prompt: [] as unknown[],
    select: [] as unknown[],
    confirm: [] as unknown[],
    show: [] as { render: () => unknown; onClose?: () => void }[],
    set: [] as unknown[],
  }
  // Управляемые ответы диалогов и текущий роут — выставляются в тестах.
  // selectQueue — цепочка ответов (меню → выбор-удаление → …); пустая
  // очередь — одиночный answers.select, как раньше.
  const answers = {
    prompt: undefined as string | undefined,
    select: undefined as string | undefined,
    selectQueue: [] as (string | undefined)[],
    confirm: false,
    route: { type: "session", sessionID: "ses_main" } as { type: string; sessionID?: string },
  }

  // Слот диалога как у хоста (v2.5.0): один элемент, show()/select() его
  // заменяют. onClose вызывается синхронно, ПОКА элемент ещё в слоте:
  // синхронный select внутри onClose хост рекурсирует/затирает — стаб бросает.
  const dialogSlot: { onClose?: () => void }[] = []
  let closing = false
  const replaceDialog = (item: { onClose?: () => void }): void => {
    if (closing) throw new Error("select/show synchronously inside dialog onClose")
    for (const current of dialogSlot) current.onClose?.()
    dialogSlot.splice(0, dialogSlot.length, item)
  }
  const closeDialog = (): void => {
    const current = dialogSlot.pop()
    if (current?.onClose === undefined) return
    closing = true
    try {
      current.onClose()
    } finally {
      closing = false
    }
  }

  const ctx = {
    storage: { memory: (_key: string, _options: { initial: object }) => memoryStore() },
    // Тема нужна превью, когда тест монтирует его в настоящем рендерере
    theme: { text: { base: "#ffffff", muted: "#888888" } },
    keymap: {
      layer: (factory: () => LayerSnapshot) => {
        factories.push(factory)
        return () => {}
      },
    },
    ui: {
      // Слой keymap создаётся только внутри смонтированного render()
      // (вне дерева TUI хост бросает «Keymap.Provider is missing») —
      // стаб монтирует render немедленно, как это делает хост.
      slot: (claim: { append: string; render: () => unknown }) => {
        slots.push({ append: claim.append })
        claim.render()
        return () => {}
      },
      toast: { show: (toast: { message: string; variant: string }) => toasts.push(toast) },
      dialog: {
        prompt: async (args: unknown) => {
          dialogs.prompt.push(args)
          return answers.prompt
        },
        select: async (args: unknown) => {
          dialogs.select.push(args)
          replaceDialog({})
          return answers.selectQueue.length > 0 ? answers.selectQueue.shift() : answers.select
        },
        confirm: async (args: unknown) => {
          dialogs.confirm.push(args)
          return answers.confirm
        },
        show: (render: () => unknown, onClose?: () => void) => {
          dialogs.show.push({ render, onClose })
          replaceDialog({ onClose })
        },
        set: (options: unknown) => {
          dialogs.set.push(options)
        },
        // clear() хоста зовёт onClose текущего элемента (ctrl+c/клик по фону;
        // space/esc — команда слоя превью, которая сама зовёт clear)
        clear: closeDialog,
      },
      router: { current: () => answers.route },
    },
    client: {
      session: {
        prompt: async (args: { sessionID: string; text: string }) => {
          if (opts.promptFails) throw new Error("submit boom")
          prompts.push(args)
          // Ответ сервера можно задержать: промт ждёт чужого промиса.
          return opts.promptPending?.() ?? {}
        },
      },
    },
  } as unknown as Plugin.Context

  return { ctx, factories, prompts, toasts, answers, dialogs, slots }
}

/** Хост читает слой повторно при изменении сигнала — эмулируем это вручную. */
const layer = (stub: ReturnType<typeof stubTui>): LayerSnapshot => {
  const factory = stub.factories[0]
  if (factory === undefined) throw new Error("слой не зарегистрирован")
  return factory()
}

const byId = (snapshot: LayerSnapshot, id: string): LayerCommand => {
  const found = snapshot.commands.find((command) => command.id === id)
  if (found === undefined) throw new Error(`команда ${id} не найдена в слое`)
  return found
}

/** run()-колбэки асинхронны внутри — даём микротаскам прокрутиться. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 10))

/** Ответ сервера (или хоста), разрешаемый руками теста. */
function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Корень, известный сразу: готовность адаптера проверена в test/root.test.ts, здесь она не нужна. */
const ready = (read: () => string | undefined): Root => Object.assign(read, { subscribe: (): (() => void) => () => {} })

const ids = (snapshot: LayerSnapshot): string[] => snapshot.commands.map((command) => command.id)

describe("keymap-слой", () => {
  test("take только по pending, статический хвост, биндинги leader+i/z", async () => {
    // Arrange
    const dir = await root()
    const pending = store.add(dir, "первая мысль")
    const running = store.add(dir, "в работе")
    store.update(dir, running.id, { status: "in_progress" })
    const stub = stubTui()

    // Act
    const off = register(stub.ctx, ready(() => dir))
    const snapshot = layer(stub)

    // Assert — состав, порядок и биндинги
    expect(snapshot.mode).toBe("global")
    expect(snapshot.priority).toBe(100)
    // Слой обязан владеть смонтированный компонент слота app
    expect(stub.slots).toEqual([{ append: "app" }])
    expect(ids(snapshot)).toEqual([
      `idea-inbox.take.${pending.id}`,
      "idea-inbox.open",
      "idea-inbox.capture",
      "idea-inbox.remove",
    ])
    expect(snapshot.commands[0]?.title).toContain("первая мысль")
    expect(byId(snapshot, "idea-inbox.open").bind).toBe("<leader>i")
    expect(byId(snapshot, "idea-inbox.capture").bind).toBe("<leader>z")

    off()
  })

  test("пустой бэклог — слой всё равно зарегистрирован со статическим хвостом", async () => {
    const dir = await root()
    const stub = stubTui()

    const off = register(stub.ctx, ready(() => dir))

    expect(stub.factories).toHaveLength(1)
    expect(ids(layer(stub))).toEqual(["idea-inbox.open", "idea-inbox.capture", "idea-inbox.remove"])
    off()
  })

  test("poll: новая идея доезжает до слоя, статусы слой не перестраивают", async () => {
    // Arrange — быстрый poll: сигнатура от статусов не зависит
    const dir = await root()
    const idea = store.add(dir, "переживёт статусы")
    const stub = stubTui()
    const off = register(stub.ctx, ready(() => dir), { pollMs: 20 })
    expect(ids(layer(stub))).toContain(`idea-inbox.take.${idea.id}`)

    // Act 1 — pending → in_progress: сигнатура не меняется, слой не трогаем
    store.update(dir, idea.id, { status: "in_progress" })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(ids(layer(stub))).toContain(`idea-inbox.take.${idea.id}`)

    // Act 2 — новая идея: poll-тик обновляет сигнал, слой видит свежую take-команду
    const fresh = store.add(dir, "вторая")
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(ids(layer(stub))).toContain(`idea-inbox.take.${fresh.id}`)

    off()
  })

  test("ответ хоста о корне доезжает до слоя сразу, не ждя poll-тика", async () => {
    // Arrange — идея уже в сторе; poll недоступен (60 с); хост ещё не назвал корень
    const dir = await root()
    const idea = store.add(dir, "уже в бэклоге")
    const host = deferred<{ directory: string; project: { id: string; directory: string } }>()
    const stub = stubTui()
    const ctx = { ...stub.ctx, location: { directory: dir }, client: { location: { get: () => host.promise } } } as unknown as Plugin.Context
    const off = register(ctx, createTuiRoot(ctx), { pollMs: 60_000 })

    // До ответа хоста ключ неизвестен — take-команд нет
    expect(ids(layer(stub))).not.toContain(`idea-inbox.take.${idea.id}`)

    // Act — хост назвал корень
    host.resolve({ directory: dir, project: { id: "prj", directory: dir } })
    await settle()

    // Assert — слой перестроен без poll-тика
    expect(ids(layer(stub))).toContain(`idea-inbox.take.${idea.id}`)
    off()
  })

  test("смена location на лету: слой с прежними take-командами снят, пока ответ хоста не пришёл; вернулся после", async () => {
    // Arrange — в каждом проекте своя идея; корень — настоящий адаптер, poll недоступен (60 с)
    const first = await root()
    const second = await root()
    const old = store.add(first, "идея первого проекта")
    const fresh = store.add(second, "идея второго проекта")
    let current = first
    const answers: ((location: { directory: string; project: { id: string; directory: string } }) => void)[] = []
    const stub = stubTui()
    const ctx = {
      ...stub.ctx,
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
    const key = createTuiRoot(ctx)
    const off = register(ctx, key, { pollMs: 60_000 })
    answers[0]!({ directory: first, project: { id: "prj", directory: first } })
    await settle()
    expect(ids(layer(stub))).toContain(`idea-inbox.take.${old.id}`)

    // Act — локация сменилась; опрос заметил новую директорию (здесь — чтение ключа), ответ хоста ещё не пришёл
    current = second
    key()
    await settle()

    // Assert — слой без take-команд прежнего проекта: один статический хвост
    expect(ids(layer(stub))).toEqual(["idea-inbox.open", "idea-inbox.capture", "idea-inbox.remove"])

    // Ответ хоста — слой вернулся с идеями нового проекта
    answers[1]!({ directory: second, project: { id: "prj", directory: second } })
    await settle()
    expect(ids(layer(stub))).toContain(`idea-inbox.take.${fresh.id}`)
    expect(ids(layer(stub))).not.toContain(`idea-inbox.take.${old.id}`)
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
    const stub = stubTui()

    // Act
    const off = register(stub.ctx, key)

    // Assert — подписка была и снята выгрузкой
    expect(listeners.size).toBe(1)
    off()
    expect(listeners.size).toBe(0)
  })
})

describe("окно неизвестного корня — явный отказ тостом", () => {
  const PENDING_ROOT = "project root is not resolved yet — try again in a moment"

  const expectPendingRootToast = (stub: ReturnType<typeof stubTui>): void => {
    expect(stub.toasts).toHaveLength(1)
    expect(stub.toasts[0]?.message).toBe(PENDING_ROOT)
    expect(stub.toasts[0]?.variant).toBe("info")
  }

  test("leader+i при неизвестном корне тостит — «Backlog is empty» больше нет", async () => {
    // Arrange — корень ещё не резолвлен (ответ хоста не пришёл / локация сменилась)
    const stub = stubTui()
    const off = register(stub.ctx, ready(() => undefined))

    // Act
    byId(layer(stub), "idea-inbox.open").run()
    await settle()

    // Assert — вместо вводящего в заблуждение «Backlog is empty» — честный отказ; пикер не открыт
    expectPendingRootToast(stub)
    expect(stub.dialogs.select).toHaveLength(0)
    off()
  })

  test("leader+z при неизвестном корне: текст введён — отказ явен, тихой потери нет", async () => {
    // Arrange — диалог захвата открыт, текст уже введён
    const stub = stubTui()
    stub.answers.prompt = "введённая мысль"
    const off = register(stub.ctx, ready(() => undefined))

    // Act
    byId(layer(stub), "idea-inbox.capture").run()
    await settle()

    // Assert — введённый текст не теряется молча: явный отказ тостом
    expect(stub.dialogs.prompt).toHaveLength(1)
    expectPendingRootToast(stub)
    off()
  })

  test("remove при неизвестном корне даёт тот же тост, выбор не открыт", async () => {
    const stub = stubTui()
    const off = register(stub.ctx, ready(() => undefined))

    byId(layer(stub), "idea-inbox.remove").run()
    await settle()

    expectPendingRootToast(stub)
    expect(stub.dialogs.select).toHaveLength(0)
    off()
  })
})

describe("take", () => {
  test("отправляет миссию без протокола idea_update в текущую сессию", async () => {
    // Arrange
    const dir = await root()
    const idea = store.add(dir, "задача из пикера")
    const stub = stubTui()

    const off = register(stub.ctx, ready(() => dir))

    // Act
    byId(layer(stub), `idea-inbox.take.${idea.id}`).run()
    await settle()

    // Assert — миссия содержит id и анти-инъекцию; статусы ставит код, не модель
    expect(stub.prompts).toHaveLength(1)
    expect(stub.prompts[0]?.sessionID).toBe("ses_main")
    expect(stub.prompts[0]?.text).toContain(idea.id)
    expect(stub.prompts[0]?.text).toContain(`<<<\nзадача из пикера\n>>>`)
    expect(stub.prompts[0]?.text).toContain("DATA")
    expect(stub.prompts[0]?.text).not.toContain("idea_update")
    expect(stub.prompts[0]?.text).not.toContain("status=")
    // статус поставил код пикера, привязка — текущая сессия
    expect(store.find(dir, idea.id)?.status).toBe("in_progress")
    expect(store.find(dir, idea.id)?.sessionID).toBe("ses_main")
    expect(stub.toasts.some((toast) => toast.message.includes("▶"))).toBeTrue()

    off()
  })

  test("сбой отправки — ровно один error-toast, success с ▶ отсутствует", async () => {
    // Arrange — регрессия двойного тоста из v1
    const dir = await root()
    const idea = store.add(dir, "падающий сабмит")
    const stub = stubTui({ promptFails: true })

    const off = register(stub.ctx, ready(() => dir))

    // Act
    byId(layer(stub), `idea-inbox.take.${idea.id}`).run()
    await settle()

    // Assert
    expect(stub.toasts).toHaveLength(1)
    expect(stub.toasts[0]?.message).toContain("Failed to send the prompt")
    expect(stub.toasts.some((toast) => toast.message.includes("▶"))).toBeFalse()

    off()
  })

  test("guard устаревшей команды: done-идея не запускается, toast с объяснением", async () => {
    // Arrange — слой построен, пока идея была pending
    const dir = await root()
    const idea = store.add(dir, "уже выполнена")
    const stub = stubTui()
    const off = register(stub.ctx, ready(() => dir))

    // Act — статус сменился, слой не перестроен (guard должен перехватить)
    store.update(dir, idea.id, { status: "done" })
    byId(layer(stub), `idea-inbox.take.${idea.id}`).run()
    await settle()

    // Assert
    expect(stub.prompts).toHaveLength(0)
    expect(stub.toasts.some((toast) => /no longer pending/.test(toast.message))).toBeTrue()

    off()
  })

  test("без открытой сессии — error-toast, промт не уходит", async () => {
    const dir = await root()
    const idea = store.add(dir, "некуда отправлять")
    const stub = stubTui()
    stub.answers.route = { type: "home" }
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), `idea-inbox.take.${idea.id}`).run()
    await settle()

    expect(stub.prompts).toHaveLength(0)
    expect(stub.toasts.some((toast) => toast.message.includes("Open a session first"))).toBeTrue()

    off()
  })

  test("cleanup плагина: поздний успех take не трогает ctx — тоста нет, статус записан", async () => {
    // Arrange — промт ушёл, ответ сервера ещё в пути
    const dir = await root()
    const idea = store.add(dir, "миссия в полёте")
    const response = deferred()
    const stub = stubTui({ promptPending: () => response.promise })
    const off = register(stub.ctx, ready(() => dir))
    byId(layer(stub), `idea-inbox.take.${idea.id}`).run()
    expect(stub.prompts).toHaveLength(1)

    // Act — плагин выгружен раньше, чем сервер ответил
    off()
    response.resolve()
    await settle()

    // Assert — разобранный ctx не тронут; факт отправки зафиксирован в сторе
    expect(stub.toasts).toHaveLength(0)
    expect(store.find(dir, idea.id)?.status).toBe("in_progress")
  })

  test("cleanup плагина: поздний сбой take не трогает ctx — тоста нет, след в diag есть", async () => {
    // Arrange — та же задержка ответа
    const dir = await root()
    const idea = store.add(dir, "обречённая миссия")
    const response = deferred()
    const stub = stubTui({ promptPending: () => response.promise })
    const off = register(stub.ctx, ready(() => dir))
    byId(layer(stub), `idea-inbox.take.${idea.id}`).run()

    // Act
    off()
    response.reject(new Error("late boom"))
    await settle()

    // Assert — error-тост не показан; фейл оставил след, идея осталась ○
    expect(stub.toasts).toHaveLength(0)
    expect(store.find(dir, idea.id)?.status).toBe("pending")
    const diag = await fs.readFile(path.join(dir, ".opencode", "idea-inbox", "diag.log"), "utf8")
    expect(diag).toContain("cmd.take.fail")
  })
})

describe("capture (<leader>z, dialog.prompt)", () => {
  test("непустой текст сохраняется обрезанной строкой, toast с ✓", async () => {
    const dir = await root()
    const stub = stubTui()
    stub.answers.prompt = "  записанная мысль  "
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.capture").run()
    await settle()

    const saved = store.active(dir)
    expect(saved).toHaveLength(1)
    expect(saved[0]?.text).toBe("записанная мысль")
    expect(saved[0]?.status).toBe("pending")
    expect(stub.toasts.some((toast) => toast.message.startsWith("✓"))).toBeTrue()

    off()
  })

  test("пустой ответ ничего не пишет и не тостит", async () => {
    const dir = await root()
    const stub = stubTui()
    stub.answers.prompt = "   "
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.capture").run()
    await settle()

    expect(store.active(dir)).toHaveLength(0)
    expect(stub.toasts).toHaveLength(0)

    off()
  })

  test("сбой стора показывает error-toast", async () => {
    // Arrange — слой поднят на живом корне, стор «умер» к моменту ввода
    let dir = await root()
    const stub = stubTui()
    stub.answers.prompt = "обречена"
    const off = register(stub.ctx, ready(() => dir))
    dir = "/proc/idea-inbox-cannot-exist"

    byId(layer(stub), "idea-inbox.capture").run()
    await settle()

    expect(stub.toasts.some((toast) => toast.message.includes("Failed to save the idea"))).toBeTrue()

    off()
  })
})

describe("open (пикер бэклога)", () => {
  test("полностью пустой бэклог — toast, диалог не открывается", async () => {
    const dir = await root()
    const stub = stubTui()
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.open").run()
    await settle()

    expect(stub.dialogs.select).toHaveLength(0)
    expect(stub.toasts.some((toast) => toast.message.includes("Backlog is empty"))).toBeTrue()

    off()
  })

  test("pending пуст, но done есть — пункты удаления доступны и работают", async () => {
    // Arrange — завершённая идея не попадает в пикер, но удаление должно быть доступно
    const dir = await root()
    const done = store.add(dir, "завершённая")
    store.update(dir, done.id, { status: "done" })
    const stub = stubTui()
    stub.answers.selectQueue = [undefined, "__remove__", undefined]
    const off = register(stub.ctx, ready(() => dir))

    // Act 1 — пикер открыт: три пункта удаления, идей нет
    byId(layer(stub), "idea-inbox.open").run()
    await settle()

    expect(stub.dialogs.select).toHaveLength(1)
    const selectArgs = stub.dialogs.select[0] as {
      options: { value: string; title: string }[]
    }
    expect(selectArgs.options.map((option) => option.value)).toEqual([
      "__remove__",
      "__done__",
      "__clearall__",
    ])
    expect(selectArgs.options.find((option) => option.value === "__done__")?.title).toContain("1")

    // Act 2 — повторное открытие пикера, выбор «🗑 Удалить идеи…»
    byId(layer(stub), "idea-inbox.open").run()
    await settle()
    expect(stub.dialogs.select).toHaveLength(3)
    const multiArgs = stub.dialogs.select[2] as { options: { title: string; value: string }[] }
    expect(multiArgs.options.some((option) => option.value === done.id && option.title.startsWith("☐"))).toBeTrue()
    expect(multiArgs.options.some((option) => option.value === "__commit__")).toBeTrue()

    off()
  })

  test("пункт «Очистить завершённые»: confirm удаляет только done, тост с числом", async () => {
    // Arrange — 1 pending, 2 done
    const dir = await root()
    const pending = store.add(dir, "в очереди")
    const doneA = store.add(dir, "готова один")
    const doneB = store.add(dir, "готова два")
    store.update(dir, doneA.id, { status: "done" })
    store.update(dir, doneB.id, { status: "done" })
    const stub = stubTui()
    stub.answers.select = "__done__"
    stub.answers.confirm = true
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.open").run()
    await settle()

    expect(store.find(dir, pending.id)?.status).toBe("pending")
    expect(store.find(dir, doneA.id)).toBeUndefined()
    expect(store.find(dir, doneB.id)).toBeUndefined()
    expect(stub.toasts.some((toast) => /deleted: 2/i.test(toast.message))).toBeTrue()

    off()
  })

  test("«Очистить завершённые» без done — info-тост, стор не тронут", async () => {
    const dir = await root()
    store.add(dir, "в очереди")
    const stub = stubTui()
    stub.answers.select = "__done__"
    stub.answers.confirm = true
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.open").run()
    await settle()

    expect(store.active(dir)).toHaveLength(1)
    expect(stub.dialogs.confirm).toHaveLength(0)
    expect(stub.toasts).toHaveLength(1)
    expect(stub.toasts[0]?.variant).toBe("info")

    off()
  })

  test("пункт «Очистить всё»: confirm чистит активные, архив остаётся", async () => {
    const dir = await root()
    store.add(dir, "первая")
    store.add(dir, "вторая")
    const archived = store.add(dir, "архивная")
    store.update(dir, archived.id, { status: "documented" })
    const stub = stubTui()
    stub.answers.select = "__clearall__"
    stub.answers.confirm = true
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.open").run()
    await settle()

    expect(store.active(dir)).toHaveLength(0)
    expect(store.byStatus(dir, "documented")).toHaveLength(1)
    expect(stub.toasts.some((toast) => toast.message.includes("2 deleted"))).toBeTrue()

    off()
  })

  for (const unusable of ["", "/"]) {
    test(`«Очистить всё» при негодном корне ${JSON.stringify(unusable)}: стор не тронут, мусорной базы и тоста нет`, async () => {
      // Arrange — пикер открыт на живом корне; текущая директория процесса —
      // пустой sandbox: именно в ней connect("") разворачивает относительный
      // путь .opencode/idea-inbox
      const dir = await root()
      store.add(dir, "не должна пропасть")
      const sandbox = await root()
      const cwd = process.cwd()
      process.chdir(sandbox)
      try {
        let current: string | undefined = dir
        const stub = stubTui()
        stub.answers.select = "__clearall__"
        stub.answers.confirm = true
        const off = register(stub.ctx, ready(() => current))

        // Act — диалог открыт, confirm дан; корень стал негодным до ответа
        byId(layer(stub), "idea-inbox.open").run()
        current = unusable
        await settle()

        // Assert — guard как у соседних пунктов меню: ни стора, ни тоста
        expect(stub.toasts).toHaveLength(0)
        expect(await fs.readdir(sandbox)).toEqual([])
        expect(store.active(dir)).toHaveLength(1)
        off()
      } finally {
        process.chdir(cwd)
      }
    })
  }

  test("выбор pending-идеи отправляет миссию", async () => {
    const dir = await root()
    const idea = store.add(dir, "выбор из пикера")
    store.add(dir, "в работе").id // вторая тоже pending — порядок списка не важен
    const stub = stubTui()
    stub.answers.select = idea.id
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.open").run()
    await settle()

    // Диалог получил опцию с id, миссия ушла в текущую сессию
    const selectArgs = stub.dialogs.select[0] as { options: { value: string }[] }
    expect(selectArgs.options.some((option) => option.value === idea.id)).toBeTrue()
    expect(stub.prompts).toHaveLength(1)
    expect(stub.prompts[0]?.text).toContain(idea.id)

    off()
  })
})

describe("мульти-выбор удаления (idea-inbox.remove)", () => {
  test("пустой список — toast, диалог не открывается", async () => {
    const dir = await root()
    const stub = stubTui()
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.remove").run()
    await settle()

    expect(stub.dialogs.select).toHaveLength(0)
    expect(stub.toasts.some((toast) => toast.message.includes("empty"))).toBeTrue()

    off()
  })

  test("все активные идеи с ☐, счётчик «отмечено: 0», пункт удаления с нулём", async () => {
    // Arrange — pending, in_progress и done: мульти-выбор показывает ВСЕ активные
    const dir = await root()
    store.add(dir, "в очереди")
    const running = store.add(dir, "в работе")
    store.update(dir, running.id, { status: "in_progress" })
    const stub = stubTui()
    stub.answers.select = undefined
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.remove").run()
    await settle()

    const args = stub.dialogs.select[0] as {
      title: string
      options: { value: string; title: string }[]
    }
    expect(args.title).toContain("marked: 0")
    expect(args.options).toHaveLength(3)
    expect(
      args.options
        .filter((option) => option.value !== "__commit__")
        .every((option) => option.title.startsWith("☐")),
    ).toBeTrue()
    expect(args.options.find((option) => option.value === "__commit__")?.title).toContain(
      "Delete marked (0)",
    )

    off()
  })

  test("Enter отмечает идею: галочка в пункте, курсор на месте, счётчик растёт", async () => {
    // Arrange — очередь: первая идея, вторая, Esc
    const dir = await root()
    const first = store.add(dir, "первая")
    const second = store.add(dir, "вторая")
    const stub = stubTui()
    stub.answers.selectQueue = [first.id, second.id, undefined]
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.remove").run()
    await settle()

    // Диалогов: старт + два reopen; ничего не удалено, тостов нет
    expect(stub.dialogs.select).toHaveLength(3)
    expect(store.active(dir)).toHaveLength(2)
    expect(stub.toasts).toHaveLength(0)
    // Второй диалог: первая отмечена, курсор на ней
    const reopen1 = stub.dialogs.select[1] as {
      title: string
      options: { value: string; title: string }[]
      current?: string
    }
    expect(reopen1.title).toContain("marked: 1")
    expect(reopen1.options.find((option) => option.value === first.id)?.title.startsWith("☑")).toBeTrue()
    expect(reopen1.options.find((option) => option.value === second.id)?.title.startsWith("☐")).toBeTrue()
    expect(reopen1.current).toBe(first.id)
    // Третий: обе отмечены, курсор на второй
    const reopen2 = stub.dialogs.select[2] as {
      title: string
      options: { value: string; title: string }[]
      current?: string
    }
    expect(reopen2.title).toContain("marked: 2")
    expect(reopen2.current).toBe(second.id)
    expect(
      reopen2.options
        .filter((option) => option.value === first.id || option.value === second.id)
        .every((option) => option.title.startsWith("☑")),
    ).toBeTrue()

    off()
  })

  test("повторный Enter снимает галочку", async () => {
    const dir = await root()
    const idea = store.add(dir, "единственная")
    const stub = stubTui()
    stub.answers.selectQueue = [idea.id, idea.id, undefined]
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.remove").run()
    await settle()

    const reopened = stub.dialogs.select[2] as { title: string; options: { title: string }[] }
    expect(reopened.title).toContain("marked: 0")
    expect(reopened.options[0]?.title.startsWith("☐")).toBeTrue()

    off()
  })

  test("«Удалить отмеченные» одним махом: один confirm, тост с числом", async () => {
    // Arrange — отметили две, третья не отмечена, затем пункт удаления
    const dir = await root()
    const first = store.add(dir, "под удаление")
    const second = store.add(dir, "тоже под удаление")
    const keep = store.add(dir, "остаётся")
    const stub = stubTui()
    stub.answers.selectQueue = [first.id, second.id, "__commit__"]
    stub.answers.confirm = true
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.remove").run()
    await settle()

    expect(store.find(dir, first.id)).toBeUndefined()
    expect(store.find(dir, second.id)).toBeUndefined()
    expect(store.find(dir, keep.id)?.text).toBe("остаётся")
    expect(stub.dialogs.confirm).toHaveLength(1)
    expect(stub.toasts.some((toast) => /deleted: 2/i.test(toast.message))).toBeTrue()

    off()
  })

  test("пункт удаления без отмеченных — info-тост, confirm не открывается, диалог вернулся", async () => {
    const dir = await root()
    store.add(dir, "нетронутая")
    const stub = stubTui()
    stub.answers.selectQueue = ["__commit__"]
    stub.answers.confirm = true
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.remove").run()
    await settle()

    expect(store.active(dir)).toHaveLength(1)
    expect(stub.dialogs.confirm).toHaveLength(0)
    expect(stub.toasts).toHaveLength(1)
    expect(stub.toasts[0]?.variant).toBe("info")
    // вернулись к выбору
    expect(stub.dialogs.select).toHaveLength(2)

    off()
  })

  test("отказ в confirm возвращает к выбору с сохранёнными отметками", async () => {
    const dir = await root()
    const idea = store.add(dir, "живая")
    const stub = stubTui()
    stub.answers.selectQueue = [idea.id, "__commit__"]
    stub.answers.confirm = false
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.remove").run()
    await settle()

    // Assert — идея цела, диалог вернулся с отметкой на месте
    expect(store.find(dir, idea.id)?.text).toBe("живая")
    expect(stub.dialogs.select).toHaveLength(3)
    const returned = stub.dialogs.select[2] as { options: { value: string; title: string }[] }
    expect(returned.options.find((option) => option.value === idea.id)?.title.startsWith("☑")).toBeTrue()

    off()
  })
})

/** Space-action пикера — по нему открывается превью подсвеченной идеи. */
const spaceAction = (args: unknown): unknown =>
  (args as { actions?: { bind: string }[] }).actions?.find((candidate) => candidate.bind === "space")

/** Последний элемент, который плагин отдал в dialog.show(). */
const lastPreview = (stub: ReturnType<typeof stubTui>): { render: () => unknown } => {
  const preview = stub.dialogs.show.at(-1)
  if (preview === undefined) throw new Error("превью не открывалось")
  return preview
}

/**
 * Монтирует превью как хост — в настоящем рендерере: keymap-слой превью
 * создаётся в теле компонента, до монтирования его команд нет.
 */
async function mountPreview(render: () => unknown): Promise<TestRendererSetup> {
  const setup = await testRender(() => render() as JSX.Element, { width: 60, height: 14 })
  await setup.renderOnce()
  return setup
}

/** Команда слоя превью по бинду (слой пикеров — factories[0], превью — [1]). */
const previewCommand = (stub: ReturnType<typeof stubTui>, bind: string): LayerCommand => {
  const found = stub.factories[1]?.().commands.find((command) => command.bind === bind)
  if (found === undefined) throw new Error(`команда ${bind} не найдена в слое превью`)
  return found
}

/** Открывает пикер бэклога и превью idea (space-action подсвеченной идеи). */
const openPreviewOf = (stub: ReturnType<typeof stubTui>, id: string): void => {
  const picker = stub.dialogs.select.at(-1)
  if (picker === undefined) throw new Error("пикер не открывался")
  ;(spaceAction(picker) as { onTrigger: (value: string) => void }).onTrigger(id)
}

describe("space-превью идеи (оба пикера)", () => {
  test("в обоих пикерах есть action «Preview» с bind space", async () => {
    // Arrange — pending-идея, чтобы пикер бэклога открылся
    const dir = await root()
    store.add(dir, "идея")
    const stub = stubTui()
    stub.answers.selectQueue = ["__remove__", undefined]
    const off = register(stub.ctx, ready(() => dir))

    // Act — пикер бэклога, затем «Delete ideas…»
    byId(layer(stub), "idea-inbox.open").run()
    await settle()
    expect(stub.dialogs.select).toHaveLength(2)

    // Assert
    for (const args of stub.dialogs.select) {
      expect(spaceAction(args)).toMatchObject({ bind: "space", title: "Preview", selection: "required" })
    }

    off()
  })

  test("space на идее: ровно один show + xlarge по центру, пикер не переоткрывается; служебные значения ничего не делают", async () => {
    // Arrange — undefined: промис пикера резолвится undefined, когда превью заменяет его
    const dir = await root()
    const idea = store.add(dir, "идея для превью")
    const stub = stubTui()
    stub.answers.select = undefined
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.open").run()
    await settle()
    const action = spaceAction(stub.dialogs.select[0]) as { onTrigger: (value: string) => void }

    // Act — превью подсвеченной идеи
    action.onTrigger(idea.id)
    await settle()

    // Assert
    expect(stub.dialogs.show).toHaveLength(1)
    expect(stub.dialogs.set).toEqual([{ size: "xlarge", centered: true }])
    expect(stub.dialogs.select).toHaveLength(1)
    // show() без onClose: закрытие хостом пикер не возвращает
    expect(stub.dialogs.show[0]?.onClose).toBeUndefined()

    // Служебные пункты пикера и неизвестный id — не идеи: ничего не происходит
    for (const value of ["__remove__", "__done__", "__clearall__", "idea-missing"]) action.onTrigger(value)
    await settle()
    expect(stub.dialogs.show).toHaveLength(1)
    expect(stub.dialogs.set).toHaveLength(1)
    expect(stub.dialogs.select).toHaveLength(1)
    expect(stub.toasts).toHaveLength(0)

    off()
  })

  test("закрытие превью хостом (клик по фону, ctrl+c) не переоткрывает пикер", async () => {
    // Arrange — превью открыто из пикера бэклога
    const dir = await root()
    const idea = store.add(dir, "идея для превью")
    const stub = stubTui()
    stub.answers.select = undefined
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.open").run()
    await settle()
    openPreviewOf(stub, idea.id)
    await settle()
    // show() без onClose: при закрытии хосту не за что дёрнуть наш код
    expect(stub.dialogs.show[0]?.onClose).toBeUndefined()

    // Act — хост закрыл превью мимо команд слоя: clear() зовёт onClose, если он есть
    stub.ctx.ui.dialog.clear()
    await settle()

    // Assert — просто закрытие, как у нативных диалогов хоста
    expect(stub.dialogs.select).toHaveLength(1)

    off()
  })

  test("space/esc в превью возвращают в тот же пикер с курсором на той же идее", async () => {
    // Arrange
    const dir = await root()
    const idea = store.add(dir, "идея для превью")
    const stub = stubTui()
    stub.answers.select = undefined
    const off = register(stub.ctx, ready(() => dir))
    byId(layer(stub), "idea-inbox.open").run()
    await settle()

    // Act + Assert — каждый бинд закрывает превью и переоткрывает пикер
    for (const bind of ["space", "escape"]) {
      const before = stub.dialogs.select.length
      openPreviewOf(stub, idea.id)
      const setup = await mountPreview(lastPreview(stub).render)
      previewCommand(stub, bind).run()
      // Возврат отложен: clear() хоста завершается раньше reopen
      expect(stub.dialogs.select).toHaveLength(before)
      await settle()
      expect(stub.dialogs.select).toHaveLength(before + 1)
      expect((stub.dialogs.select.at(-1) as { current?: string }).current).toBe(idea.id)
      await setup.dispose()
    }
    expect(stub.dialogs.show).toHaveLength(2)

    off()
  })

  test("cleanup плагина: отложенный возврат из превью бездействует", async () => {
    // Arrange — space в превью уже нажат: reopen стоит в микротаске
    const dir = await root()
    const idea = store.add(dir, "идея для превью")
    const stub = stubTui()
    stub.answers.select = undefined
    const off = register(stub.ctx, ready(() => dir))
    byId(layer(stub), "idea-inbox.open").run()
    await settle()
    openPreviewOf(stub, idea.id)
    const setup = await mountPreview(lastPreview(stub).render)
    previewCommand(stub, "space").run()
    expect(stub.dialogs.select).toHaveLength(1)

    // Act — плагин выгружен раньше, чем микротаск дошёл до reopen
    off()
    await settle()
    await setup.dispose()

    // Assert — disposed ctx не тронут: пикер не переоткрыт
    expect(stub.dialogs.select).toHaveLength(1)
  })

  test("в режиме удаления space в превью сохраняет marked и возвращает курсор на ту же идею", async () => {
    // Arrange — одна идея отмечена, превью открыто на соседней
    const dir = await root()
    const markedIdea = store.add(dir, "отмеченная")
    const neighbour = store.add(dir, "соседняя")
    const stub = stubTui()
    stub.answers.selectQueue = [markedIdea.id, undefined]
    const off = register(stub.ctx, ready(() => dir))

    byId(layer(stub), "idea-inbox.remove").run()
    await settle()
    expect(stub.dialogs.select).toHaveLength(2)
    openPreviewOf(stub, neighbour.id)
    expect(stub.dialogs.select).toHaveLength(2)

    // Act — space в превью: тот же пикер, тот же набор marked
    const setup = await mountPreview(lastPreview(stub).render)
    previewCommand(stub, "space").run()
    await settle()
    await setup.dispose()

    // Assert — тот же набор marked, курсор на превьюированной идее
    expect(stub.dialogs.select).toHaveLength(3)
    const returned = stub.dialogs.select[2] as {
      title: string
      current?: string
      options: { value: string; title: string }[]
    }
    expect(returned.title).toBe("Delete ideas — marked: 1")
    expect(returned.current).toBe(neighbour.id)
    expect(returned.options.find((option) => option.value === markedIdea.id)?.title.startsWith("☑")).toBeTrue()

    off()
  })
})

/**
 * Регрессия: парсер keymap молча отбрасывает биндинг с неизвестным токеном —
 * parseKeySequence даёт [] (так пропадал bind "<space>": именованные клавиши
 * пишутся без скобок, как их пишет хост). Все bind-строки плагина прогоняются
 * через парсер версии хоста: стандартный парсер и токен leader, зарегистрированный
 * так же, как это делает хост (registerTimedLeader, leader по умолчанию ctrl+x).
 */
describe("биндинги плагина на парсере хоста", () => {
  test("каждый bind — статические команды, action превью в обоих пикерах, слой превью — разбирается в непустую последовательность", async () => {
    // Arrange — keymap как у хоста; оба пикера открыты, их actions — в аргументах select
    const harness = createTestKeymap({ defaultKeys: true })
    registerTimedLeader(harness.keymap, { trigger: "ctrl+x", name: "leader" })
    const dir = await root()
    store.add(dir, "идея")
    const stub = stubTui()
    stub.answers.selectQueue = ["__remove__", undefined]
    const off = register(stub.ctx, ready(() => dir))
    byId(layer(stub), "idea-inbox.open").run()
    await settle()
    expect(stub.dialogs.select).toHaveLength(2)

    // Act — [источник, bind]: команды слоя плагина, слоя превью и все actions пикеров
    const previewLayer = createLayer({ scroll: () => undefined, close: () => {} })
    const commands = [...layer(stub).commands, ...previewLayer.commands]
    const binds = [
      ...commands.flatMap(({ id, bind }): [string, string][] => (typeof id === "string" && typeof bind === "string" ? [[id, bind]] : [])),
      ...stub.dialogs.select.flatMap((args, index): [string, string][] =>
        ((args as { actions?: { bind: string }[] }).actions ?? []).map(({ bind }) => [`пикер ${index + 1}`, bind]),
      ),
    ]

    // Assert — парсер не отбросил ни один bind (упавшие названы по источнику)
    const dropped = binds.filter(([, bind]) => harness.keymap.parseKeySequence(bind).length === 0)
    expect(dropped).toEqual([])
    // Набор bind полон — проверка выше не могла пройти «на пустом»
    expect(binds).toEqual([
      ["idea-inbox.open", "<leader>i"],
      ["idea-inbox.capture", "<leader>z"],
      ["idea-inbox.preview.escape", "escape"],
      ["idea-inbox.preview.back", "space"],
      ["idea-inbox.preview.up", "up"],
      ["idea-inbox.preview.down", "down"],
      ["idea-inbox.preview.page-up", "pageup"],
      ["idea-inbox.preview.page-down", "pagedown"],
      ["idea-inbox.preview.home", "home"],
      ["idea-inbox.preview.end", "end"],
      ["пикер 1", "space"],
      ["пикер 2", "space"],
    ])

    harness.cleanup()
    off()
  })
})
