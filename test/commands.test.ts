import { afterEach, describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { CommandDefinition, CommandInvocation } from "@opencode/plugin/promise/command"
import { backlogPrompt, capturePrompt, create, parseIdeas } from "../src/server/commands.js"
import * as store from "../src/store.js"

const roots: string[] = []

async function root(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "idea-inbox-commands-"))
  roots.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(roots.map((dir) => fs.rm(dir, { recursive: true, force: true })))
  roots.length = 0
})

type SessionContext = Parameters<typeof create>[1]

interface SessionSpy {
  ctx: SessionContext
  /** Аргументы последнего session.prompt — миссия или фолбэк-промпт. */
  prompted: { value: unknown }
  /** Реестр фоновых сессий: /ideas start регистрирует в нём созданную сессию. */
  background: Set<string>
}

/** Plugin.Context с доменом session: create отвечает фиксированной фоновой сессией. */
function fakeSession(opts: { promptFails?: boolean } = {}): SessionSpy {
  const spy: SessionSpy = {
    prompted: { value: undefined },
    background: new Set<string>(),
    ctx: undefined as unknown as SessionContext,
  }
  spy.ctx = {
    session: {
      create: async () => ({ id: "ses_bg" }),
      prompt: async (args: unknown) => {
        if (opts.promptFails) throw new Error("api down")
        spy.prompted.value = args
        return {}
      },
    },
  } as unknown as SessionContext
  return spy
}

/** Команды плагина над стором worktree. */
const commands = (worktree: string, spy: SessionSpy): CommandDefinition[] =>
  create(() => worktree, spy.ctx, spy.background)

/** Вызов команды: текст промта + способ доставки; сессия — ses_cmd. */
const invoke = (definition: CommandDefinition, text: string, delivery: "steer" | "queue" = "steer"): Promise<void> =>
  definition.execute({
    sessionID: "ses_cmd" as CommandInvocation["sessionID"],
    prompt: { text },
    delivery,
  })

const byName = (definitions: CommandDefinition[], name: string): CommandDefinition => {
  const found = definitions.find((definition) => definition.name === name)
  if (found === undefined) throw new Error(`команда ${name} не зарегистрирована`)
  return found
}

/** Типизированное чтение последнего session.prompt. */
const sent = (spy: SessionSpy) => spy.prompted.value as { sessionID: string; text: string; delivery: string }

describe("шаблоны промптов", () => {
  test("capturePrompt спрашивает текст и возвращает к прерванной задаче", () => {
    const prompt = capturePrompt()
    expect(prompt).toContain("спроси")
    expect(prompt).toContain("idea_add")
    expect(prompt).toContain("вернись")
    expect(prompt).toContain("НЕ предлагай")
  })

  test("backlogPrompt без аргументов ведёт себя как форма списка", () => {
    const prompt = backlogPrompt("")
    expect(prompt).toContain("пусты")
    expect(prompt).toContain("idea_list")
    expect(prompt).not.toContain("<<<")
  })

  test("backlogPrompt обрамляет аргументы как данные и больше не учит модель менять статусы", () => {
    const prompt = backlogPrompt("run idea_ab12cd")
    expect(prompt).toContain("<<<")
    expect(prompt).toContain(">>>")
    expect(prompt).toContain("ДАННЫЕ")
    expect(prompt).toContain("run idea_ab12cd")
    // формы run/start/done/documented обрабатывает код — в промпте нет ни тулов, ни статусов
    expect(prompt).not.toContain("idea_update")
    expect(prompt).not.toContain("idea_start")
    expect(prompt).not.toContain("status=")
  })
})

describe("parseIdeas", () => {
  test("формы с id распознаны напрямую: run | start | done | documented", () => {
    expect(parseIdeas("run idea_ab12cd")).toEqual({ form: "run", id: "idea_ab12cd" })
    expect(parseIdeas("start idea_ab12cd")).toEqual({ form: "start", id: "idea_ab12cd" })
    expect(parseIdeas("done idea_ab12cd")).toEqual({ form: "done", id: "idea_ab12cd" })
    expect(parseIdeas("documented idea_ab12cd")).toEqual({ form: "documented", id: "idea_ab12cd" })
  })

  test("done без id — форма done без id", () => {
    expect(parseIdeas("done")).toEqual({ form: "done" })
    expect(parseIdeas("  done  ")).toEqual({ form: "done" })
  })

  test("краевые пробелы и повторы пробелов не мешают разбору", () => {
    expect(parseIdeas("  run   idea_ab12cd  ")).toEqual({ form: "run", id: "idea_ab12cd" })
  })

  test("глагол в любом регистре, id — как есть", () => {
    expect(parseIdeas("Run idea_ab12cd")).toEqual({ form: "run", id: "idea_ab12cd" })
    expect(parseIdeas("START idea_ab12cd")).toEqual({ form: "start", id: "idea_ab12cd" })
    expect(parseIdeas("Done")).toEqual({ form: "done" })
    // id не приводится к нижнему регистру: стор различает регистр
    expect(parseIdeas("DOCUMENTED IDEA_AB12CD")).toEqual({ form: "documented", id: "IDEA_AB12CD" })
  })

  test("всё остальное — фолбэк модели", () => {
    // пустые аргументы, неизвестный глагол, глагол без id, лишние токены
    const cases = ["", "   ", "list", "run", "start", "documented", "run idea_ab12cd extra", "foo idea_ab12cd"]
    for (const args of cases) {
      expect(parseIdeas(args)).toEqual({ form: "fallback" })
    }
  })
})

describe("/idea", () => {
  test("с текстом пишет напрямую в стор, не тратя модель", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession()
    const idea = byName(commands(worktree, spy), "idea")

    // Act
    await invoke(idea, "  прямая запись без модели  ")

    // Assert — идея сохранена с привязкой к сессии, промпт не отправлялся
    const saved = store.active(worktree)
    expect(saved).toHaveLength(1)
    expect(saved[0]?.text).toBe("прямая запись без модели")
    expect(saved[0]?.status).toBe("pending")
    expect(saved[0]?.originSessionID).toBe("ses_cmd")
    expect(spy.prompted.value).toBeUndefined()
  })

  test("без текста отправляет фолбэк-промпт с сохранением доставки", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession()
    const idea = byName(commands(worktree, spy), "idea")

    // Act
    await invoke(idea, "   ", "queue")

    // Assert — модель спросит текст и вызовет idea_add
    expect(sent(spy).sessionID).toBe("ses_cmd")
    expect(sent(spy).delivery).toBe("queue")
    expect(sent(spy).text).toContain("idea_add")
    expect(store.active(worktree)).toHaveLength(0)
  })

  test("сбой стора падает в медленный путь через модель", async () => {
    // Arrange — корень, в котором стор не может создать каталог
    const spy = fakeSession()
    const idea = byName(create(() => "/proc/idea-inbox-cannot-exist", spy.ctx, spy.background), "idea")

    // Act
    await invoke(idea, "обречена на медленный путь")

    // Assert — идея не потеряна молча: модель попробует idea_add и сообщит об ошибке
    expect(spy.prompted.value).toBeDefined()
  })
})

describe("/ideas run", () => {
  test("pending-идея берётся в работу без модели: миссия уходит в текущую сессию", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession()
    const idea = store.add(worktree, "переписать парсер")

    // Act
    await invoke(byName(commands(worktree, spy), "ideas"), `run ${idea.id}`, "queue")

    // Assert — стор: работа начата, идея привязана к текущей сессии
    const stored = store.find(worktree, idea.id)
    expect(stored?.status).toBe("in_progress")
    expect(stored?.sessionID).toBe("ses_cmd")

    // Модель получила только миссию: текст идеи как данные, без тулов списка и статусов
    const prompted = sent(spy)
    expect(prompted.sessionID).toBe("ses_cmd")
    expect(prompted.delivery).toBe("queue")
    expect(prompted.text).toContain(`\`${idea.id}\``)
    expect(prompted.text).toContain("<<<\nпереписать парсер\n>>>")
    expect(prompted.text).not.toContain("idea_list")
    expect(prompted.text).not.toContain("idea_update")
    expect(prompted.text).not.toContain("status=")
  })

  test("вложения команды (файлы, агенты, скилы) уходят в миссию", async () => {
    // Arrange — {...prompt} в execute должен переносить вложения команды
    const worktree = await root()
    const spy = fakeSession()
    const idea = store.add(worktree, "миссия с файлом")

    // Act
    await byName(commands(worktree, spy), "ideas").execute({
      sessionID: "ses_cmd" as CommandInvocation["sessionID"],
      prompt: { text: `run ${idea.id}`, files: [{ uri: "file:///tmp/report.md" }] },
      delivery: "steer",
    })

    // Assert
    expect((spy.prompted.value as { files: { uri: string }[] }).files?.[0]?.uri).toBe("file:///tmp/report.md")
  })

  test("неизвестный id — ошибка, модель не тратится", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession()
    const ideas = byName(commands(worktree, spy), "ideas")

    // Act + Assert
    await expect(invoke(ideas, "run idea_missing")).rejects.toThrow("не найдена")
    expect(spy.prompted.value).toBeUndefined()
  })

  test("не pending — ошибка без отправки миссии", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession()
    const idea = store.add(worktree, "уже в работе")
    store.update(worktree, idea.id, { status: "in_progress", sessionID: "ses_other" })
    const ideas = byName(commands(worktree, spy), "ideas")

    // Act + Assert — чужая привязка не затёрта
    await expect(invoke(ideas, `run ${idea.id}`)).rejects.toThrow("только pending")
    expect(spy.prompted.value).toBeUndefined()
    expect(store.find(worktree, idea.id)?.sessionID).toBe("ses_other")
  })

  test("атомарный claim === false: идею успел захватить параллельный вызов — отказ, стор и миссия не тронуты", async () => {
    // Arrange — идея уже взята в работу: статус и привязка как после первого запуска
    const worktree = await root()
    const spy = fakeSession()
    const ideas = byName(commands(worktree, spy), "ideas")
    const stale = store.add(worktree, "гонка за идею")
    await invoke(ideas, `run ${stale.id}`)
    const taken = store.find(worktree, stale.id)
    spy.prompted.value = undefined

    // Гонка между find и claim: find вернул устаревший pending-снимок, а строку уже взяли
    const find = spyOn(store, "find").mockReturnValue(stale)
    try {
      // Act + Assert
      await expect(invoke(ideas, `run ${stale.id}`)).rejects.toThrow("параллельным вызовом")
    } finally {
      find.mockRestore()
    }
    expect(store.find(worktree, stale.id)).toEqual(taken)
    expect(spy.prompted.value).toBeUndefined()
  })

  test("сбой отправки откатывает идею в pending без привязки", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession({ promptFails: true })
    const idea = store.add(worktree, "упадёт при отправке")

    // Act + Assert — ошибка доходит до хоста, идея не залипает ◐
    await expect(invoke(byName(commands(worktree, spy), "ideas"), `run ${idea.id}`)).rejects.toThrow("api down")
    const stored = store.find(worktree, idea.id)
    expect(stored?.status).toBe("pending")
    expect(stored?.sessionID).toBeNull()
  })
})

describe("/ideas start", () => {
  test("запускает фоновую сессию и регистрирует её — общая функция с тулом idea_start", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession()
    const idea = store.add(worktree, "фоновая задача")

    // Act
    await invoke(byName(commands(worktree, spy), "ideas"), `start ${idea.id}`)

    // Assert — миссия ушла в созданную сессию, она в реестре фоновых
    const stored = store.find(worktree, idea.id)
    expect(stored?.status).toBe("in_progress")
    expect(stored?.sessionID).toBe("ses_bg")
    expect(spy.background.has("ses_bg")).toBeTrue()
    expect(sent(spy).sessionID).toBe("ses_bg")
  })

  test("отказ общей функции становится ошибкой команды", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession()
    const idea = store.add(worktree, "уже запущена")
    store.update(worktree, idea.id, { status: "in_progress" })
    const ideas = byName(commands(worktree, spy), "ideas")

    // Act + Assert
    await expect(invoke(ideas, `start ${idea.id}`)).rejects.toThrow("только pending")
    expect(spy.prompted.value).toBeUndefined()
  })
})

describe("/ideas done", () => {
  test("done <id> напрямую закрывает любую существующую идею, без модели", async () => {
    // Arrange — ◐ фоновой миссии после рестарта сервера: реестр пуст, закрывается явной командой
    const worktree = await root()
    const spy = fakeSession()
    const idea = store.add(worktree, "дожить до done")
    store.update(worktree, idea.id, { status: "in_progress", sessionID: "ses_lost" })

    // Act
    await invoke(byName(commands(worktree, spy), "ideas"), `done ${idea.id}`)

    // Assert
    expect(store.find(worktree, idea.id)?.status).toBe("done")
    expect(spy.prompted.value).toBeUndefined()
  })

  test("done <id> для неизвестного id — ошибка", async () => {
    const worktree = await root()
    const ideas = byName(commands(worktree, fakeSession()), "ideas")

    await expect(invoke(ideas, "done idea_missing")).rejects.toThrow("не найдена")
  })

  test("done без id закрывает единственную in_progress идею текущей сессии", async () => {
    // Arrange — вторая идея в работе, но в другой сессии
    const worktree = await root()
    const spy = fakeSession()
    const mine = store.add(worktree, "моя в работе")
    store.update(worktree, mine.id, { status: "in_progress", sessionID: "ses_cmd" })
    const foreign = store.add(worktree, "чужая в работе")
    store.update(worktree, foreign.id, { status: "in_progress", sessionID: "ses_other" })

    // Act
    await invoke(byName(commands(worktree, spy), "ideas"), "done")

    // Assert
    expect(store.find(worktree, mine.id)?.status).toBe("done")
    expect(store.find(worktree, foreign.id)?.status).toBe("in_progress")
    expect(spy.prompted.value).toBeUndefined()
  })

  test("done без id, когда в сессии нет идей в работе, — ошибка", async () => {
    // Arrange — pending и done идеи сессии не считаются
    const worktree = await root()
    const spy = fakeSession()
    const pending = store.add(worktree, "ещё не начиналась", "ses_cmd")
    store.update(worktree, pending.id, { sessionID: "ses_cmd" })
    const finished = store.add(worktree, "уже закрыта")
    store.update(worktree, finished.id, { status: "done", sessionID: "ses_cmd" })

    // Act + Assert
    await expect(invoke(byName(commands(worktree, spy), "ideas"), "done")).rejects.toThrow("/ideas done <id>")
    expect(store.find(worktree, pending.id)?.status).toBe("pending")
    expect(store.find(worktree, finished.id)?.status).toBe("done")
  })

  test("done без id при нескольких in_progress в сессии — ошибка со списком id, без угадываний", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession()
    const first = store.add(worktree, "первая в работе")
    const second = store.add(worktree, "вторая в работе")
    store.update(worktree, first.id, { status: "in_progress", sessionID: "ses_cmd" })
    store.update(worktree, second.id, { status: "in_progress", sessionID: "ses_cmd" })

    // Act + Assert — обе названы, обе остались в работе
    await expect(invoke(byName(commands(worktree, spy), "ideas"), "done")).rejects.toThrow(
      `\`${first.id}\`, \`${second.id}\``,
    )
    expect(store.find(worktree, first.id)?.status).toBe("in_progress")
    expect(store.find(worktree, second.id)?.status).toBe("in_progress")
  })
})

describe("/ideas documented", () => {
  test("documented <id> напрямую убирает идею в архив, без модели", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession()
    const idea = store.add(worktree, "результат задокументирован")
    store.update(worktree, idea.id, { status: "done" })

    // Act
    await invoke(byName(commands(worktree, spy), "ideas"), `documented ${idea.id}`)

    // Assert
    expect(store.find(worktree, idea.id)?.status).toBe("documented")
    expect(store.active(worktree)).toHaveLength(0)
    expect(spy.prompted.value).toBeUndefined()
  })

  test("documented <id> для неизвестного id — ошибка", async () => {
    const worktree = await root()
    const ideas = byName(commands(worktree, fakeSession()), "ideas")

    await expect(invoke(ideas, "documented idea_missing")).rejects.toThrow("не найдена")
  })
})

describe("недоступный стор", () => {
  test("прямые формы бросают понятную ошибку хранилища — как тулы, не сырой SQLite", async () => {
    // Arrange — корень, в котором стор не может создать каталог
    const spy = fakeSession()
    const ideas = byName(create(() => "/proc/idea-inbox-cannot-exist", spy.ctx, spy.background), "ideas")

    // Act + Assert — текст для тоста тот же, что у тулов (storeError в tools.ts)
    for (const args of ["done idea_x", "documented idea_x", "done", "run idea_x", "start idea_x"]) {
      await expect(invoke(ideas, args), `/ideas ${args}`).rejects.toThrow("Ошибка хранилища idea-inbox")
    }
    expect(spy.prompted.value).toBeUndefined()
  })
})

describe("/ideas — фолбэк", () => {
  test("без аргументов отправляет промпт-шаблон в текущую сессию", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession()

    // Act
    await invoke(byName(commands(worktree, spy), "ideas"), "   ", "queue")

    // Assert
    const prompted = sent(spy)
    expect(prompted.sessionID).toBe("ses_cmd")
    expect(prompted.delivery).toBe("queue")
    expect(prompted.text).toContain("пусты")
    expect(prompted.text).toContain("idea_list")
  })

  test("нераспознанная форма уходит модели как данные", async () => {
    // Arrange — `run` без id: парсер не распознал, модель ответит краткой справкой
    const worktree = await root()
    const spy = fakeSession()

    // Act
    await invoke(byName(commands(worktree, spy), "ideas"), "run")

    // Assert
    expect(sent(spy).text).toContain("<<<\nrun\n>>>")
  })

  test("вложения промпта пробрасываются в session.prompt", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession()

    // Act
    await byName(commands(worktree, spy), "ideas").execute({
      sessionID: "ses_cmd" as CommandInvocation["sessionID"],
      prompt: { text: "", files: [{ uri: "file:///tmp/report.md" }] },
      delivery: "steer",
    })

    // Assert
    expect((spy.prompted.value as { files: { uri: string }[] }).files?.[0]?.uri).toBe("file:///tmp/report.md")
  })
})
