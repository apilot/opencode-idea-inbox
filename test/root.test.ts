import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { execSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import { createRoot } from "../src/root.js"
import plugin from "../src/server/index.js"
import * as store from "../src/store.js"
import { create as createTuiRoot } from "../src/tui/root.js"

const dirs: string[] = []

async function tmpDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })))
  dirs.length = 0
})

/** Ответ git на «где корень репозитория» — эталон ключа стора внутри репозитория. */
const gitToplevel = (directory: string): string =>
  execSync("git rev-parse --show-toplevel", { cwd: directory, encoding: "utf8" }).trim()

/** Тулы игнорируют большую часть контекста, но контракт требует его presence. */
const toolCtx = {
  sessionID: "ses_test" as ToolContext["sessionID"],
  agent: "build" as ToolContext["agent"],
  messageID: "msg_test" as ToolContext["messageID"],
  id: "call_test" as ToolContext["id"],
  signal: new AbortController().signal,
  progress: async () => {},
  tool: { call: () => { throw new Error("tool.call не используется в тестах") } } as unknown as ToolContext["tool"],
} satisfies ToolContext

/** Серверная часть плагина, активированная над директорией проекта; возвращает её тулы.
 *  project — корень, который хост резолвил сам (location.project.directory); без него — хост старее. */
async function serverTools(directory: string, project?: string): Promise<Info[]> {
  const tools: Info[] = []
  const registration = { dispose: async () => {} }
  const ctx = {
    location: { directory, project: project === undefined ? undefined : { id: "prj", directory: project, canonical: project } },
    tool: {
      transform: async (callback: (editor: unknown) => void) => {
        callback({ add: (definition: Info) => tools.push(definition) })
        return registration
      },
    },
    command: { transform: async () => registration },
    // Шина без событий: насос ждёт первого события вечно — активных хэндлов нет.
    event: {
      subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<never>>(() => {}) }) }),
    },
  } as unknown as Parameters<typeof plugin.setup>[0]
  await plugin.setup(ctx)
  return tools
}

/** Сервер сохраняет идею от имени агента, работающего в директории. */
async function serverAdd(directory: string, text: string, project?: string): Promise<void> {
  const add = (await serverTools(directory, project)).find((candidate) => candidate.name === "idea_add")
  if (add === undefined) throw new Error("тул idea_add не зарегистрирован")
  await add.execute({ text }, toolCtx)
}

/** Прокачка микротасков: ответ location.get приходит асинхронно. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** Ответ location.get, разрешаемый руками теста: resolve — хост назвал корень, reject — запрос упал. */
interface HostRequest {
  /** Базовая директория, к которой привязан вопрос. */
  asked: string | undefined
  resolve: (location: { directory: string; project?: { id: string; directory: string } }) => void
  reject: (error: unknown) => void
}

/**
 * Стаб хоста под TUI-адаптером: базовая директория — ctx.location (тест
 * меняет её на лету через move), каждый location.get — управляемый промис;
 * после fail запрос бросает синхронно.
 */
function stubHost(directory: string) {
  let current = directory
  let failure: Error | undefined
  const requests: HostRequest[] = []
  const ctx = {
    get location() {
      return { directory: current }
    },
    client: {
      location: {
        get: (input?: { location?: { directory?: string } }) => {
          if (failure !== undefined) throw failure
          return new Promise((resolve, reject) => {
            requests.push({ asked: input?.location?.directory, resolve, reject })
          })
        },
      },
    },
  } as unknown as Parameters<typeof createTuiRoot>[0]
  return {
    ctx,
    requests,
    move: (directory: string): void => void (current = directory),
    /** Хост сломался: каждый дальнейший location.get бросает синхронно с error. */
    fail: (error: Error): void => void (failure = error),
  }
}

/** Что TUI узнаёт о корне от хоста: project — названный хостом корень; pending — ответ ещё не пришёл; failed — запрос упал. */
interface Host {
  project?: string
  pending?: boolean
  failed?: boolean
}

/** Ключ стора TUI над директорией проекта — тот же root, что получают пикер и сайдбар. */
const tuiKey = async (directory: string, host: Host = {}): Promise<string | undefined> => {
  const stub = stubHost(directory)
  const key = createTuiRoot(stub.ctx)
  key()
  const request = stub.requests[0]!
  if (host.failed) request.reject(new Error("host is down"))
  else if (!host.pending) {
    request.resolve({ directory, project: host.project === undefined ? undefined : { id: "prj", directory: host.project } })
  }
  await settle()
  return key()
}

const texts = (key: string): string[] => store.active(key).map((idea) => idea.text)

/** Ключ, который TUI обязана назвать (в отличие от случая «ответ хоста ещё не пришёл»). */
function known(key: string | undefined): string {
  if (key === undefined) throw new Error("TUI не резолвила корень")
  return key
}

describe("store root: server and TUI", () => {
  test("in a git repo the server and the TUI give a subdirectory one store key", async () => {
    // Arrange
    const repo = await tmpDir("idea-inbox-root-repo-")
    execSync("git init -q", { cwd: repo })
    const sub = path.join(repo, "packages", "app")
    await fs.mkdir(sub, { recursive: true })

    // Act — агент работает в подкаталоге
    await serverAdd(sub, "идея из подкаталога")

    // Assert — пикер и сайдбар читают тот же стор; в подкаталоге ничего не создано
    const key = known(await tuiKey(sub))
    expect(key).toBe(gitToplevel(sub))
    expect(texts(key)).toEqual(["идея из подкаталога"])
    await expect(fs.access(path.join(sub, ".opencode"))).rejects.toThrow()
  })

  test("outside git the directory itself is the store key on both sides", async () => {
    // Arrange
    const dir = await tmpDir("idea-inbox-root-plain-")

    // Act
    await serverAdd(dir, "идея вне git")

    // Assert
    const key = known(await tuiKey(dir))
    expect(key).toBe(dir)
    expect(texts(key)).toEqual(["идея вне git"])
  })
})

describe("store root: корень, резолвленный хостом (location.project.directory)", () => {
  test("the server takes the host's root as is and does not call git", async () => {
    // Arrange — хост назвал корнем другую директорию: git ответил бы иначе
    const repo = await tmpDir("idea-inbox-root-host-")
    execSync("git init -q", { cwd: repo })
    const declared = await tmpDir("idea-inbox-root-declared-")
    const git = spyOn(childProcess, "execSync")

    // Контроль шпиона: резолвер без хоста как раз зовёт git
    createRoot(() => repo)()
    expect(git).toHaveBeenCalledTimes(1)
    git.mockClear()

    // Act
    await serverAdd(repo, "идея по корню хоста", declared)

    // Assert
    expect(git).not.toHaveBeenCalled()
    expect(texts(declared)).toEqual(["идея по корню хоста"])
  })

  test("a subdirectory of an hg repository: the server and the TUI give one store key", async () => {
    // Arrange — общий резолвер здесь разошёлся бы: подкаталог не git, и TUI получила бы подкаталог
    const hgRoot = await tmpDir("idea-inbox-root-hg-")
    await fs.mkdir(path.join(hgRoot, ".hg"))
    const sub = path.join(hgRoot, "pkg")
    await fs.mkdir(sub)
    await serverAdd(sub, "идея из подкаталога hg", hgRoot)

    // Act
    const key = await tuiKey(sub, { project: hgRoot })

    // Assert
    expect(createRoot(() => sub)()).toBe(sub)
    expect(key).toBe(hgRoot)
    expect(texts(hgRoot)).toEqual(["идея из подкаталога hg"])
  })

  test("until the host answers the TUI key is unknown — it does not guess from the directory", async () => {
    const dir = await tmpDir("idea-inbox-root-pending-")

    // Act
    const key = await tuiKey(dir, { pending: true })

    // Assert
    expect(key).toBeUndefined()
  })

  test("the TUI asks the host about its own base directory", async () => {
    const dir = await tmpDir("idea-inbox-root-bound-")
    const stub = stubHost(dir)
    const key = createTuiRoot(stub.ctx)

    // Act
    key()

    // Assert — вопрос привязан к базовой директории, а не к локации по умолчанию хоста
    expect(stub.requests.map((request) => request.asked)).toEqual([dir])
  })

  test("a changed location is asked again: the key waits for the new answer, the old one is ignored", async () => {
    // Arrange — вопрос о первой локации висит без ответа
    const first = await tmpDir("idea-inbox-root-move-a-")
    const second = await tmpDir("idea-inbox-root-move-b-")
    const stub = stubHost(first)
    const key = createTuiRoot(stub.ctx)
    key()

    // Act — локация сменилась до ответа
    stub.move(second)

    // Assert — новый вопрос о новой директории; ключ неизвестен, пока нет ответа
    expect(key()).toBeUndefined()
    expect(stub.requests.map((request) => request.asked)).toEqual([first, second])

    // Поздний ответ на первый вопрос не принимается
    stub.requests[0]!.resolve({ directory: first, project: { id: "prj", directory: "/declared/first" } })
    await settle()
    expect(key()).toBeUndefined()

    // Ответ на актуальный вопрос — принят
    stub.requests[1]!.resolve({ directory: second, project: { id: "prj", directory: "/declared/second" } })
    await settle()
    expect(key()).toBe("/declared/second")
  })

  test("a failed question leaves the TUI on the shared resolver", async () => {
    // Arrange
    const repo = await tmpDir("idea-inbox-root-failed-")
    execSync("git init -q", { cwd: repo })

    // Act
    const key = await tuiKey(repo, { failed: true })

    // Assert
    expect(key).toBe(gitToplevel(repo))
  })

  test("listeners are told when the answer lands, when it changes and when the key becomes unknown — and never after unsubscribe", async () => {
    // Arrange
    const first = await tmpDir("idea-inbox-root-listen-a-")
    const second = await tmpDir("idea-inbox-root-listen-b-")
    const stub = stubHost(first)
    const key = createTuiRoot(stub.ctx)
    key()
    let told = 0
    const off = key.subscribe(() => {
      told++
    })

    // Act 1 — ответ хоста пришёл
    expect(told).toBe(0)
    stub.requests[0]!.resolve({ directory: first, project: { id: "prj", directory: "/declared/first" } })
    await settle()

    // Assert — одно уведомление; чтение без нового ответа не уведомляет
    expect(told).toBe(1)
    key()
    expect(told).toBe(1)

    // Act 2 — локация сменилась: ключ сразу неизвестен, чтение сообщает об этом слушателям (микротаском); ответ — ещё одно уведомление
    stub.move(second)
    expect(key()).toBeUndefined()
    await settle()
    expect(told).toBe(2)
    stub.requests[1]!.resolve({ directory: second, project: { id: "prj", directory: "/declared/second" } })
    await settle()
    expect(told).toBe(3)

    // Act 3 — отписка: смена локации и новые ответы больше не доходят
    off()
    stub.move(first)
    key()
    stub.requests[2]!.resolve({ directory: first, project: { id: "prj", directory: "/declared/first" } })
    await settle()

    // Assert
    expect(told).toBe(3)
  })

  test("a changed location tells the listeners the key is unknown again — once, from the read that noticed it", async () => {
    // Arrange — первый корень известен, слушатель подписан
    const first = await tmpDir("idea-inbox-root-unknown-a-")
    const second = await tmpDir("idea-inbox-root-unknown-b-")
    const stub = stubHost(first)
    const key = createTuiRoot(stub.ctx)
    key()
    stub.requests[0]!.resolve({ directory: first, project: { id: "prj", directory: "/declared/first" } })
    await settle()
    let told = 0
    key.subscribe(() => {
      told++
    })
    expect(key()).toBe("/declared/first")

    // Act — локация сменилась; первое чтение это заметило
    stub.move(second)
    const afterMove = key()

    // Assert — ключ неизвестен сразу; слушатель узнал от этого чтения — микротаском, до ответа хоста
    expect(afterMove).toBeUndefined()
    await settle()
    expect(told).toBe(1)

    // Повторные чтения, пока ответ не пришёл, не уведомляют
    expect(key()).toBeUndefined()
    await settle()
    expect(told).toBe(1)
  })

  test("the listener whose read notices the location change is not re-entered: every listener is told once, after that frame", async () => {
    // Arrange — слушатели как в проде: tick команд и refresh сайдбара сами читают ключ в колбэке
    const first = await tmpDir("idea-inbox-root-reenter-a-")
    const second = await tmpDir("idea-inbox-root-reenter-b-")
    const stub = stubHost(first)
    const key = createTuiRoot(stub.ctx)
    key()
    stub.requests[0]!.resolve({ directory: first, project: { id: "prj", directory: "/declared/first" } })
    await settle()
    const calls = { tick: 0, refresh: 0 }
    let depth = 0
    let deepest = 0
    const listener =
      (name: keyof typeof calls): (() => void) =>
      () => {
        calls[name]++
        depth++
        deepest = Math.max(deepest, depth)
        key()
        depth--
      }
    const tick = listener("tick")
    key.subscribe(tick)
    key.subscribe(listener("refresh"))

    // Act — тик таймера: подписчик сам читает ключ, и его чтение замечает смену локации
    stub.move(second)
    tick()

    // Assert — читатель не перезашёл в себя: глубина входа 1
    expect(deepest).toBe(1)

    // Уведомление пришло после кадра читателя: каждый слушатель — ровно один раз
    // (tick — свой кадр с тика таймера плюс одно уведомление); чтения из колбэков никого не уведомляют повторно
    await settle()
    expect(calls).toEqual({ tick: 2, refresh: 1 })
    expect(deepest).toBe(1)
  })

  test("a notification deferred by the read that noticed the change reaches no one after unsubscribe", async () => {
    // Arrange — первый корень известен, слушатель подписан
    const first = await tmpDir("idea-inbox-root-off-a-")
    const second = await tmpDir("idea-inbox-root-off-b-")
    const stub = stubHost(first)
    const key = createTuiRoot(stub.ctx)
    key()
    stub.requests[0]!.resolve({ directory: first, project: { id: "prj", directory: "/declared/first" } })
    await settle()
    let told = 0
    const off = key.subscribe(() => {
      told++
    })

    // Act — чтение заметило смену локации (уведомление отложено), и слушатель отписался до него
    stub.move(second)
    key()
    off()
    await settle()

    // Assert — dispose снимает подписку и для отложенного уведомления
    expect(told).toBe(0)
  })

  test("a host request that throws synchronously does not swallow the sign that the key is unknown", async () => {
    // Arrange — первый корень известен, слушатель подписан
    const first = await tmpDir("idea-inbox-root-throw-a-")
    const second = await tmpDir("idea-inbox-root-throw-b-")
    const stub = stubHost(first)
    const key = createTuiRoot(stub.ctx)
    key()
    stub.requests[0]!.resolve({ directory: first, project: { id: "prj", directory: "/declared/first" } })
    await settle()
    let told = 0
    key.subscribe(() => {
      told++
    })

    // Act — локация сменилась, запрос хосту упал синхронно (бросок уходит вызывающему)
    stub.fail(new Error("location.get is broken"))
    stub.move(second)
    expect(() => key()).toThrow("location.get is broken")

    // Assert — знак «корень неизвестен» не съеден броском: слушатель узнал сразу
    await settle()
    expect(told).toBe(1)
    // вопрос снят — sync-throw идёт путём reject: fallback на общий резолв
    // отработал, ключ — резолв самой директории (second — не репозиторий)
    expect(key()).toBe(second)
  })

  test("a host request that throws synchronously still falls back to the shared resolver — the question does not stay pending", async () => {
    // Arrange — первый корень известен
    const first = await tmpDir("idea-inbox-root-throwfb-a-")
    const second = await tmpDir("idea-inbox-root-throwfb-b-")
    const stub = stubHost(first)
    const key = createTuiRoot(stub.ctx)
    key()
    stub.requests[0]!.resolve({ directory: first, project: { id: "prj", directory: "/declared/first" } })
    await settle()

    // Act — локация сменилась, запрос хосту упал синхронно (бросок уходит вызывающему)
    stub.fail(new Error("location.get is broken"))
    stub.move(second)
    expect(() => key()).toThrow("location.get is broken")
    await settle()

    // Assert — sync-throw идёт путём reject: вопрос снят, работает общий резолв
    // (second — не репозиторий, ключ — сама директория), вопрос не висит в pending
    expect(key()).toBe(second)
  })

  test("a late answer to the question left behind by a location change is ignored and tells no one", async () => {
    // Arrange — первый корень известен, слушатель подписан
    const first = await tmpDir("idea-inbox-root-late-a-")
    const second = await tmpDir("idea-inbox-root-late-b-")
    const third = await tmpDir("idea-inbox-root-late-c-")
    const stub = stubHost(first)
    const key = createTuiRoot(stub.ctx)
    key()
    stub.requests[0]!.resolve({ directory: first, project: { id: "prj", directory: "/declared/first" } })
    await settle()
    let told = 0
    key.subscribe(() => {
      told++
    })

    // Act — локация сменилась дважды, ни одного ответа: один знак «корень неизвестен»
    stub.move(second)
    key()
    stub.move(third)
    key()
    expect(stub.requests.map((request) => request.asked)).toEqual([first, second, third])
    await settle()
    expect(told).toBe(1)

    // Поздний ответ на вопрос о второй директории
    stub.requests[1]!.resolve({ directory: second, project: { id: "prj", directory: "/declared/second" } })
    await settle()

    // Assert — не принят и никого не уведомил
    expect(key()).toBeUndefined()
    expect(told).toBe(1)
  })

  test("a host without project.directory leaves both sides on the shared resolver", async () => {
    // Arrange
    const repo = await tmpDir("idea-inbox-root-noproject-")
    execSync("git init -q", { cwd: repo })
    const sub = path.join(repo, "packages", "app")
    await fs.mkdir(sub, { recursive: true })
    await serverAdd(sub, "идея без поля project")

    // Act
    const key = known(await tuiKey(sub))

    // Assert
    expect(key).toBe(gitToplevel(sub))
    expect(texts(key)).toEqual(["идея без поля project"])
  })

  test("the resolver follows the host root once it is known; an unset host root gives the cwd", () => {
    // Arrange
    let host: string | null = null
    const root = createRoot(() => "/not/a/repo", () => host)
    expect(root()).toBe("/not/a/repo")

    // Act — ответ хоста пришёл позже
    host = "/declared/by/host"

    // Assert
    expect(root()).toBe("/declared/by/host")
    for (const unset of ["/", ""]) {
      host = unset
      expect(root()).toBe(process.cwd())
    }
  })
})

describe("store root: resolver", () => {
  test("an unset or root directory falls back to the cwd key", () => {
    const cwdKey = createRoot(() => process.cwd())()

    for (const unset of [undefined, "", "/"]) {
      const key = createRoot(() => unset)()
      expect(key).toBe(cwdKey)
      expect(key).not.toBe("/")
    }
  })

  test("the key is cached until the directory changes", async () => {
    // Arrange
    const parent = await tmpDir("idea-inbox-root-cache-")
    const sub = path.join(parent, "sub")
    await fs.mkdir(sub)
    let current = sub
    const root = createRoot(() => current)
    expect(root()).toBe(sub)

    // Act — родитель стал репозиторием; ключ пересчитается только вместе с директорией
    execSync("git init -q", { cwd: parent })

    // Assert
    expect(root()).toBe(sub)
    current = parent
    expect(root()).toBe(gitToplevel(parent))
    current = sub
    expect(root()).toBe(gitToplevel(parent))
  })
})
