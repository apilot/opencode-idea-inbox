import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { Info, Result, ToolContext } from "@opencode/plugin/promise/tool"
import { create } from "../src/server/tools.js"
import { mission } from "../src/server/mission.js"
import * as store from "../src/store.js"
import { glyph, type Idea } from "../src/types.js"

/** V2 create() возвращает массив — доступ к тулу по имени. */
const tool = (tools: Info[], name: string): Info => {
  const found = tools.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`тул ${name} не зарегистрирован`)
  return found
}

const roots: string[] = []

async function root(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "idea-inbox-tools-"))
  roots.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(roots.map((dir) => fs.rm(dir, { recursive: true, force: true })))
  roots.length = 0
})

/** Тулы игнорируют большую часть контекста, но контракт требует его presence. */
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

/** V2-тулы отвечают Result{content}, а не строкой. */
const text = (result: Result): string => (typeof result === "string" ? result : (result.content as string) ?? "")

type ServerContext = Parameters<typeof create>[1]

interface SessionSpy {
  ctx: ServerContext
  created: { value: unknown }
  prompted: { value: unknown }
  /** Реестр фоновых сессий: idea_start регистрирует в нём созданную сессию. */
  background: Set<string>
}

/** Plugin.Context с записью вызовов: idea_start создаёт сессию и шлёт промт. */
function fakeSession(sessionID: string): SessionSpy {
  const spy: SessionSpy = {
    created: { value: undefined },
    prompted: { value: undefined },
    background: new Set<string>(),
    ctx: undefined as unknown as ServerContext,
  }
  spy.ctx = {
    session: {
      // V2: create возвращает SessionInfo напрямую, prompt принимает {sessionID, text}
      create: async (args: unknown) => {
        spy.created.value = args
        return { id: sessionID }
      },
      prompt: async (args: unknown) => {
        spy.prompted.value = args
        return {}
      },
    },
  } as unknown as ServerContext
  return spy
}

/** Тулы плагина над стором worktree: стор + шпион сессий с его реестром. */
const build = (worktree: string, spy: SessionSpy): Info[] => create(() => worktree, spy.ctx, spy.background)

/** Контекст, у которого API лежит: session.create бросает. */
function failingSession(): ServerContext {
  return {
    session: {
      create: async () => {
        throw new Error("api down")
      },
      prompt: async () => {
        throw new Error("api down")
      },
    },
  } as unknown as ServerContext
}

/** Корень, в котором стор не может создать каталог (например, /proc). */
const badRoot = () => "/proc/idea-inbox-cannot-exist"

describe("idea_add", () => {
  test("saves pending idea and answers with id and resume directive", async () => {
    // Arrange
    const worktree = await root()
    const tools = build(worktree, fakeSession("ses_x"))

    // Act
    const out = text(await tool(tools, "idea_add").execute({ text: "добавить поиск" }, toolCtx))

    // Assert
    const saved = store.active(worktree)
    expect(saved).toHaveLength(1)
    expect(saved[0]?.status).toBe("pending")
    expect(out).toContain(saved[0]?.id ?? "")
    expect(out).toContain("Активных в бэклоге: 1")
    // директива возобновления прерванной задачи
    expect(out).toContain("немедленно продолжи")
  })

  test("empty text is rejected without touching the store", async () => {
    const worktree = await root()
    const tools = build(worktree, fakeSession("ses_x"))

    const out = text(await tool(tools, "idea_add").execute({ text: "   " }, toolCtx))

    expect(out).toContain("пустой текст")
    expect(store.active(worktree)).toHaveLength(0)
  })

  test("multiline text is sanitized to one line", async () => {
    const worktree = await root()
    const tools = build(worktree, fakeSession("ses_x"))

    await tool(tools, "idea_add").execute({ text: "строка один\nстрока два" }, toolCtx)

    expect(store.active(worktree)[0]?.text).toBe("строка один строка два")
  })

  test("saves origin session id from tool context", async () => {
    const worktree = await root()
    const tools = build(worktree, fakeSession("ses_x"))

    await tool(tools, "idea_add").execute({ text: "идея из сессии" }, toolCtx)

    expect(store.active(worktree)[0]?.originSessionID).toBe("ses_test")
  })

  test("store failure returns error string instead of throwing", async () => {
    const tools = create(badRoot, fakeSession("ses_x").ctx, new Set<string>())

    const out = text(await tool(tools, "idea_add").execute({ text: "обречена" }, toolCtx))

    expect(out).toContain("Ошибка хранилища")
  })
})

/** Строки таблицы idea_list — по одной на показанную идею (шапку, разделитель и футер отсекает). */
const dataRows = (out: string): string[] => out.split("\n").filter((line) => line.startsWith("| `idea_"))

/** Таблица idea_list целиком в прежнем формате — эталон побайтовой регрессии (без футера). */
const table = (ideas: readonly Idea[]): string =>
  [
    "| id | статус | идея |",
    "| --- | --- | --- |",
    ...ideas.map((idea) => `| \`${idea.id}\` | ${glyph(idea.status)} ${idea.status} | ${idea.text} |`),
  ].join("\n")

/** Default параметра limit — закреплён комментарием в схеме idea_list. */
const DEFAULT_LIMIT = 100

describe("idea_list", () => {
  test("empty backlog reports emptiness", async () => {
    const worktree = await root()
    const tools = build(worktree, fakeSession("ses_x"))

    expect(text(await tool(tools, "idea_list").execute({}, toolCtx))).toContain("Бэклог пуст")
  })

  test("renders markdown table of active ideas only", async () => {
    // Arrange
    const worktree = await root()
    const first = store.add(worktree, "первая")
    store.add(worktree, "вторая")
    store.update(worktree, first.id, { status: "documented" })

    // Act
    const out = text(await tool(build(worktree, fakeSession("ses_x")), "idea_list").execute({}, toolCtx))

    // Assert — documented скрыт, активная в таблице со своим id
    expect(out.startsWith("| id | статус | идея |")).toBeTrue()
    expect(out).toContain("вторая")
    expect(out).not.toContain("первая")
  })

  test("status filter returns exactly that status", async () => {
    const worktree = await root()
    const tools = build(worktree, fakeSession("ses_x"))
    const done = store.add(worktree, "выполнено")
    store.add(worktree, "ждёт")
    store.update(worktree, done.id, { status: "done" })

    const out = text(await tool(tools, "idea_list").execute({ status: "done" }, toolCtx))

    expect(out).toContain("выполнено")
    expect(out).not.toContain("ждёт")
  })

  test("small backlog: the table is byte-identical and carries no footer", async () => {
    const worktree = await root()
    store.add(worktree, "первая")
    store.add(worktree, "вторая")
    store.add(worktree, "третья")

    const out = text(await tool(build(worktree, fakeSession("ses_x")), "idea_list").execute({}, toolCtx))

    // Всё поместилось — вывод ровно такой, как до появления limit
    expect(out).toBe(table(store.active(worktree)))
    expect(out).not.toContain("Показано")
  })

  test("more ideas than the default limit: exactly that many rows and a footer with both counts", async () => {
    const worktree = await root()
    for (let i = 1; i <= DEFAULT_LIMIT + 3; i++) store.add(worktree, `идея ${i}`)
    const shown = store.active(worktree).slice(0, DEFAULT_LIMIT)

    const out = text(await tool(build(worktree, fakeSession("ses_x")), "idea_list").execute({}, toolCtx))

    // Act + Assert — порядок стора сохранён, усечение объявлено явным футером
    expect(dataRows(out)).toEqual(dataRows(table(shown)))
    expect(out.split("\n")).toHaveLength(DEFAULT_LIMIT + 3)
    expect(out.split("\n").at(-1)).toBe(
      `Показано ${DEFAULT_LIMIT} из ${DEFAULT_LIMIT + 3} — уточните фильтр \`status\` или передайте \`limit\`.`,
    )
  })

  test("limit above the idea count: every row of the filtered list, no footer", async () => {
    const worktree = await root()
    store.add(worktree, "первая")
    store.add(worktree, "вторая")
    const done = store.add(worktree, "выполнено")
    store.update(worktree, done.id, { status: "done" })

    // limit применяется к уже отфильтрованному списку
    const out = text(await tool(build(worktree, fakeSession("ses_x")), "idea_list").execute({ status: "done", limit: 10 }, toolCtx))

    expect(out).toBe(table([store.find(worktree, done.id)!]))
  })

  test("limit under a status filter: first rows of that status, footer counts the filtered list", async () => {
    const worktree = await root()
    for (let i = 1; i <= 5; i++) store.add(worktree, `ждёт ${i}`)
    for (let i = 1; i <= 3; i++) {
      const done = store.add(worktree, `выполнено ${i}`)
      store.update(worktree, done.id, { status: "done" })
    }
    const shown = store.byStatus(worktree, "pending").slice(0, 2)

    const out = text(await tool(build(worktree, fakeSession("ses_x")), "idea_list").execute({ status: "pending", limit: 2 }, toolCtx))

    // M в футере — число отфильтрованных идей, а не весь бэклог
    expect(dataRows(out)).toEqual(dataRows(table(shown)))
    expect(out.split("\n")).toHaveLength(2 + 2 + 1)
    expect(out.split("\n").at(-1)).toBe("Показано 2 из 5 — уточните фильтр `status` или передайте `limit`.")
  })

  test("explicit limit is respected: first rows in store order, footer with both counts", async () => {
    const worktree = await root()
    for (let i = 1; i <= 5; i++) store.add(worktree, `идея ${i}`)
    const shown = store.active(worktree).slice(0, 2)

    const out = text(await tool(build(worktree, fakeSession("ses_x")), "idea_list").execute({ limit: 2 }, toolCtx))

    expect(dataRows(out)).toEqual(dataRows(table(shown)))
    expect(out.split("\n").at(-1)).toBe("Показано 2 из 5 — уточните фильтр `status` или передайте `limit`.")
  })

  test("schema declares the allowed values for the model: status enum, integer limit", () => {
    const tools = build("/unused", fakeSession("ses_x"))
    const schema = tool(tools, "idea_list").input as { properties: Record<string, unknown> }

    // Тот же список, что проверяет guard: модель видит допустимые значения до вызова
    expect(schema.properties.status).toMatchObject({
      type: "string",
      enum: ["pending", "in_progress", "done", "documented"],
    })
    // limit — то же ограничение, что проверяет guard (целое ≥ 1)
    expect(schema.properties.limit).toMatchObject({ type: "integer", minimum: 1 })
  })
})

describe("idea_update", () => {
  test("status is gone from the schema: the tool edits text only (breaking)", async () => {
    // Arrange
    const worktree = await root()
    const update = tool(build(worktree, fakeSession("ses_x")), "idea_update")
    const schema = update.input as { properties: Record<string, unknown>; required?: string[] }

    // Assert — только id и text, оба обязательные; статус меняет код, не модель
    expect(Object.keys(schema.properties).sort()).toEqual(["id", "text"])
    expect(schema.required).toEqual(["id", "text"])
    expect(update.description).not.toContain("статус")
  })

  test("unknown id reports not found", async () => {
    const worktree = await root()
    const tools = build(worktree, fakeSession("ses_x"))

    const out = text(await tool(tools, "idea_update").execute({ id: "idea_missing", text: "новый текст" }, toolCtx))

    expect(out).toContain("не найдена")
  })

  test("blank text is rejected without erasing the stored idea (C1)", async () => {
    const worktree = await root()
    const tools = build(worktree, fakeSession("ses_x"))
    const idea = store.add(worktree, "важный текст")

    const out = text(await tool(tools, "idea_update").execute({ id: idea.id, text: "   " }, toolCtx))

    expect(out).toContain("пустой текст")
    expect(store.find(worktree, idea.id)?.text).toBe("важный текст") // текст не тронут
  })

  test("extra keys such as status are rejected by name, the idea stays untouched", async () => {
    // Arrange — модель пытается закрыть идею через idea_update (smoke 09.12)
    const worktree = await root()
    const tools = build(worktree, fakeSession("ses_x"))
    const idea = store.add(worktree, "текст остаётся как был")

    // Act — хост не отверг unknown key: лишний `status` приходит в execute
    const out = text(
      await tool(tools, "idea_update").execute({ id: idea.id, text: "новый текст", status: "done" }, toolCtx),
    )

    // Assert — отказ называет лишний ключ и шлёт за статусом к /ideas done
    expect(out).toContain("Ошибка")
    expect(out).toContain("status")
    expect(out).toContain("не изменён")
    expect(out).toContain("/ideas done")
    expect(store.find(worktree, idea.id)).toEqual(idea) // стор не тронут
  })

  test("text patch rewrites the stored text and echoes it back", async () => {
    // Arrange — правка текста: единственное, что осталось тулу
    const worktree = await root()
    const tools = build(worktree, fakeSession("ses_x"))
    const idea = store.add(worktree, "черновик формулировки")

    // Act — многострочный текст сохраняется одной строкой
    const out = text(await tool(tools, "idea_update").execute({ id: idea.id, text: "уточнённая\nформулировка" }, toolCtx))

    // Assert
    expect(out).toContain("Обновлено")
    expect(out).toContain("уточнённая формулировка")
    expect(store.find(worktree, idea.id)?.text).toBe("уточнённая формулировка")
  })

  test("store failure returns error string instead of throwing", async () => {
    const tools = create(badRoot, fakeSession("ses_x").ctx, new Set<string>())

    const out = text(await tool(tools, "idea_update").execute({ id: "idea_x", text: "новый текст" }, toolCtx))

    expect(out).toContain("Ошибка хранилища")
  })
})

describe("idea_start", () => {
  test("mission sends the model to /ideas done instead of touching the status", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession("ses_bg_1")
    const idea = store.add(worktree, "не трогай статус")

    // Act
    await tool(build(worktree, spy), "idea_start").execute({ id: idea.id }, toolCtx)

    // Assert — миссия прямо говорит, что статус меняет пользователь
    const prompted = spy.prompted.value as { text: string }
    expect(prompted.text).toContain("`/ideas done`")
  })

  test("unknown id reports not found", async () => {
    const worktree = await root()
    const tools = build(worktree, fakeSession("ses_x"))

    expect(text(await tool(tools, "idea_start").execute({ id: "idea_missing" }, toolCtx))).toContain("не найдена")
  })

  test("rejects ideas that are not pending", async () => {
    const worktree = await root()
    const tools = build(worktree, fakeSession("ses_x"))
    const idea = store.add(worktree, "уже в работе")
    store.update(worktree, idea.id, { status: "in_progress" })

    const out = text(await tool(tools, "idea_start").execute({ id: idea.id }, toolCtx))

    expect(out).toContain("только pending")
  })

  test("creates background session, prompts mission, marks in_progress", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession("ses_bg_1")
    const list = build(worktree, spy)
    const idea = store.add(worktree, "написать тесты плагина")

    // Act
    const out = text(await tool(list, "idea_start").execute({ id: idea.id }, toolCtx))

    // Assert — статус и ответ
    const stored = store.find(worktree, idea.id)
    expect(stored?.status).toBe("in_progress")
    expect(stored?.sessionID).toBe("ses_bg_1")
    expect(out).toContain("ses_bg_1")

    // Сессия создана с заголовком из текста идеи и агентом build
    const created = spy.created.value as { title: string; agent: string }
    expect(created.title).toContain("написать тесты плагина")
    expect(created.agent).toBe("build")

    // Созданная сессия — в реестре фоновых: насос закроет её идеи по succeeded
    expect([...spy.background]).toEqual(["ses_bg_1"])

    // Миссия адресована фоновой сессии: идея как данные (анти-инъекция),
    // документирование результата — да, протокол idea_update — нет
    const prompted = spy.prompted.value as { sessionID: string; text: string }
    expect(prompted.sessionID).toBe("ses_bg_1")
    expect(prompted.text).toContain(idea.id)
    expect(prompted.text).toContain("<<<\nнаписать тесты плагина\n>>>")
    expect(prompted.text).toContain("Задокументируй результат")
    expect(prompted.text).not.toContain("idea_update")
    expect(prompted.text).not.toContain("status=")
  })

  test("api failure rolls the idea back to pending (C2)", async () => {
    // Arrange
    const worktree = await root()
    const list = create(() => worktree, failingSession(), new Set<string>())
    const idea = store.add(worktree, "упадёт при запуске")

    // Act
    const out = text(await tool(list, "idea_start").execute({ id: idea.id }, toolCtx))

    // Assert — идея не залипла in_progress без сессии
    expect(out).toContain("возвращена в pending")
    expect(store.find(worktree, idea.id)?.status).toBe("pending")
    expect(store.find(worktree, idea.id)?.sessionID).toBeNull()
  })

  test("store failure is reported as a start failure, not blamed on the store", async () => {
    // Arrange — стор недоступен, API сессий при этом ни при чём
    const list = create(badRoot, fakeSession("ses_bg_1").ctx, new Set<string>())

    // Act
    const out = text(await tool(list, "idea_start").execute({ id: "idea_x" }, toolCtx))

    // Assert — путь запуска покрывает и стор, и хост: заголовок нейтральный
    expect(out).toContain("Ошибка запуска idea-inbox")
    expect(out).not.toContain("Ошибка хранилища")
  })
})

describe("idea_start × context.signal", () => {
  /**
   * Контекст с сигналом вызывающего шага: opencode 2.6.0+ передаёт в тул AbortSignal шага;
   * undefined — хост младше 2.6.0, сигнал в контекст не приходил.
   */
  const ctxWithSignal = (signal: AbortSignal | undefined): ToolContext =>
    ({ ...toolCtx, signal }) as ToolContext

  test("aborted signal: the launch is cancelled — no session, the idea stays pending", async () => {
    // Arrange
    const worktree = await root()
    const spy = fakeSession("ses_bg_1")
    const list = build(worktree, spy)
    const idea = store.add(worktree, "не запускать")

    // Act — вызывающий шаг прерван ещё до вызова тула
    const out = text(await tool(list, "idea_start").execute({ id: idea.id }, ctxWithSignal(AbortSignal.abort())))

    // Assert — миссия не запускалась, стор не тронут
    expect(out).toContain("отменён")
    expect(spy.created.value).toBeUndefined()
    expect(spy.prompted.value).toBeUndefined()
    expect(spy.background.size).toBe(0)
    expect(store.find(worktree, idea.id)).toEqual(idea)
  })

  test("live signal: launched exactly as without the signal", async () => {
    const worktree = await root()
    const spy = fakeSession("ses_bg_1")
    const idea = store.add(worktree, "запустить")

    const out = text(
      await tool(build(worktree, spy), "idea_start").execute({ id: idea.id }, ctxWithSignal(new AbortController().signal)),
    )

    expect(out).toContain("Запущено в фон")
    expect(store.find(worktree, idea.id)?.status).toBe("in_progress")
    expect(spy.created.value).toBeDefined()
  })

  test("no signal in the context (host < 2.6.0): launched exactly as before", async () => {
    const worktree = await root()
    const spy = fakeSession("ses_bg_1")
    const idea = store.add(worktree, "запустить")

    const out = text(await tool(build(worktree, spy), "idea_start").execute({ id: idea.id }, ctxWithSignal(undefined)))

    expect(out).toContain("Запущено в фон")
    expect(store.find(worktree, idea.id)?.status).toBe("in_progress")
    expect(spy.created.value).toBeDefined()
  })
})

describe("argument guard", () => {
  const names = ["idea_add", "idea_list", "idea_update", "idea_start"] as const

  /** Стор с одной идеей и счётчиком обращений к корню: отказ не должен дойти ни до стора, ни до сессии. */
  async function rig() {
    const worktree = await root()
    const idea = store.add(worktree, "идея, которую отказ не тронет")
    const spy = fakeSession("ses_bg_1")
    const state = { rootCalls: 0 }
    const tools = create(
      () => {
        state.rootCalls += 1
        return worktree
      },
      spy.ctx,
      spy.background,
    )
    const untouched = () => {
      expect(state.rootCalls).toBe(0)
      expect(store.active(worktree)).toEqual([idea])
      expect(spy.created.value).toBeUndefined()
    }
    return { tools, untouched }
  }

  const refused = async (tools: Info[], name: string, raw: unknown): Promise<string> => {
    const out = text(await tool(tools, name).execute(raw, toolCtx))
    expect(out).toContain("Ошибка")
    return out
  }

  for (const name of names) {
    test(`${name}: null and non-object input is refused before the store`, async () => {
      const { tools, untouched } = await rig()
      const notObjects: [string, unknown][] = [
        ["null", null],
        ["undefined", undefined],
        ["array", ["idea_x"]],
        ["string", "idea_x"],
        ["number", 7],
      ]

      for (const [kind, raw] of notObjects) {
        // Отказ понятный: называет тип полученного значения
        expect(await refused(tools, name, raw)).toContain(kind)
      }

      untouched()
    })
  }

  test("extra keys are refused by name, the store stays untouched", async () => {
    const { tools, untouched } = await rig()
    const calls = [
      { name: "idea_add", raw: { text: "идея", status: "done" }, extra: "status" },
      { name: "idea_list", raw: { status: "done", id: "idea_x" }, extra: "id" },
      { name: "idea_update", raw: { id: "idea_x", text: "новый текст", status: "done" }, extra: "status" },
      { name: "idea_start", raw: { id: "idea_x", text: "лишний ключ" }, extra: "text" },
    ]

    for (const call of calls) {
      // Act + Assert — хост не отверг unknown key: лишний ключ приходит в execute и называется по имени
      const out = await refused(tools, call.name, call.raw)
      expect(out).toContain(`лишние ключи: ${call.extra}`)
    }

    untouched()
  })

  test("missing required keys are refused by name, the store stays untouched", async () => {
    const { tools, untouched } = await rig()
    const calls = [
      { name: "idea_add", raw: {}, missing: "text" },
      { name: "idea_update", raw: { id: "idea_x" }, missing: "text" },
      { name: "idea_start", raw: {}, missing: "id" },
    ]

    for (const call of calls) {
      const out = await refused(tools, call.name, call.raw)
      expect(out).toContain(`требует ключ ${call.missing}`)
    }

    untouched()
  })

  test("a key inherited from the prototype does not count as present", async () => {
    // Arrange — свои ключи объекта ниже перебираются (Object.keys / Object.entries),
    // а `in` смотрит и прототип: унаследованный «text» раньше считался переданным
    const { tools, untouched } = await rig()

    // Act
    const out = await refused(tools, "idea_add", Object.create({ text: "унаследованный" }))

    // Assert
    expect(out).toContain("требует ключ text")

    untouched()
  })

  test("non-string values are refused instead of reaching the store", async () => {
    const { tools, untouched } = await rig()
    const calls: [string, unknown][] = [
      ["idea_add", { text: 5 }],
      ["idea_list", { status: 1 }],
      ["idea_update", { id: "idea_x", text: ["массив"] }],
      ["idea_start", { id: 7 }],
    ]

    for (const [name, raw] of calls) {
      await refused(tools, name, raw)
    }

    untouched()
  })

  test("limit below 1, fractional or not a number is refused by name, the store stays untouched", async () => {
    const { tools, untouched } = await rig()

    for (const limit of [0, -1, 1.5, "5", null, []]) {
      const out = await refused(tools, "idea_list", { limit })
      expect(out).toContain("idea_list требует в ключе limit целое число не меньше 1")
    }

    untouched()
  })

  test("a value outside the key's allowed list is refused by name, the store stays untouched", async () => {
    const { tools, untouched } = await rig()

    // Хост не отвергает значение вне enum: «foo» доходит до execute и молча давал активный список
    const out = await refused(tools, "idea_list", { status: "foo" })

    expect(out).toContain(
      "idea_list требует в ключе status одно из значений: pending, in_progress, done, documented, получено «foo»",
    )
    untouched()
  })
})

describe("tool descriptions", () => {
  // Описания уходляют в каждый запрос агента: держим их короткими (бюджет — в символах,
  // прокси токенов), но с ключевыми инструкциями — когда применять, что не делать.
  const budget = 450
  const names = ["idea_add", "idea_list", "idea_start"] as const
  const tools = build("/unused", fakeSession("ses_desc"))
  const description = (name: string): string => tool(tools, name).description

  test("idea_add, idea_list and idea_start together fit the per-request budget", () => {
    const total = names.reduce((sum, name) => sum + description(name).length, 0)

    expect(total).toBeLessThanOrEqual(budget)
  })

  test("each description says when to apply the tool", () => {
    for (const name of names) {
      expect(description(name)).toContain("когда")
    }
  })

  test("idea_add keeps the trigger and the do-not-execute instruction", () => {
    const text = description("idea_add").toLowerCase()

    expect(text).toContain("хорошо бы ещё")
    expect(text).toContain("не выполняй")
  })

  test("idea_start: statuses are set by the plugin, /ideas done is the user's command", () => {
    const text = description("idea_start")

    expect(text).toContain("Статусы ставит плагин, а не модель")
    expect(text).toContain("`/ideas done` — команда пользователя")
  })

  test("no description repeats the mission prompt", () => {
    const idea: Idea = {
      id: "idea_x",
      text: "уникальный текст фикстуры 9517",
      status: "pending",
      createdAt: "",
      updatedAt: "",
      originSessionID: null,
      sessionID: null,
    }
    // Короткие строки миссии ( id, <<<, >>>, сам текст идеи) — не инструкции.
    const lines = mission(idea).split("\n").filter((line) => line.trim().length >= 16)

    for (const item of tools) {
      for (const line of lines) {
        expect(item.description).not.toContain(line)
      }
    }
  })
})
