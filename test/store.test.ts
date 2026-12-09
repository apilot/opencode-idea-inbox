import { afterEach, describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { active, add, byStatus, claim, clear, clearDone, connect, find, forSession, load, sanitize, update, remove, removeMany } from "../src/store.js"

const roots: string[] = []

async function root(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "idea-inbox-"))
  roots.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(roots.map((dir) => fs.rm(dir, { recursive: true, force: true })))
  roots.length = 0
})

/** Строка, не проходящая схему Idea: в стор попадает в обход add() — порча данных извне. */
function insertBroken(worktree: string, id: string, status: string): void {
  const stamp = new Date().toISOString()
  connect(worktree).run(
    "INSERT INTO ideas (id, text, status, created_at, updated_at, origin_session_id, session_id) VALUES (?, ?, ?, ?, ?, NULL, NULL)",
    [id, "текст битой строки", status, stamp, stamp],
  )
}

/** diag.log плагина — туда стор пишет след отброшенной строки. */
const diagLog = (worktree: string): Promise<string> =>
  fs.readFile(path.join(worktree, ".opencode", "idea-inbox", "diag.log"), "utf8")

describe("add", () => {
  test("inserts pending idea with timestamps and origin session", async () => {
    // Arrange
    const worktree = await root()
    const now = new Date("2026-09-13T10:00:00.000Z")

    // Act
    const idea = add(worktree, "первая идея", "ses_origin", now)

    // Assert
    expect(idea.status).toBe("pending")
    expect(idea.originSessionID).toBe("ses_origin")
    expect(idea.sessionID).toBeNull()
    expect(idea.createdAt).toBe("2026-09-13T10:00:00.000Z")
    expect(find(worktree, idea.id)?.text).toBe("первая идея")
  })

  test("re-mints the id on a primary key collision instead of failing", async () => {
    // Arrange: 0.5 → id «idea_i»; первый add занимает его, второй обязан коллизировать
    const worktree = await root()
    const real = Math.random
    const random = spyOn(Math, "random").mockImplementation(() => real())
    random.mockReturnValueOnce(0.5)
    const first = add(worktree, "первая")

    // Act
    random.mockReturnValueOnce(0.5)
    let reMinted: string[] = []
    try {
      reMinted = [add(worktree, "вторая").id]
    } finally {
      random.mockRestore()
    }

    // Assert
    expect(first.id).toBe("idea_i")
    expect(reMinted[0]).not.toBe("idea_i")
    expect(load(worktree).map((idea) => idea.text)).toEqual(["первая", "вторая"])
  })

  test("gives up after four re-mints and rethrows the constraint error", async () => {
    // Arrange: каждый mint даёт занятый «idea_i»
    const worktree = await root()
    const random = spyOn(Math, "random").mockReturnValue(0.5)
    const first = add(worktree, "первая")

    // Act
    let failure: unknown
    try {
      add(worktree, "вторая")
    } catch (error) {
      failure = error
    } finally {
      random.mockRestore()
    }

    // Assert
    expect(first.id).toBe("idea_i")
    expect(String(failure)).toMatch(/UNIQUE/)
    expect(load(worktree).map((idea) => idea.text)).toEqual(["первая"])
  })
})

describe("sanitize", () => {
  test("collapses newlines, tabs and repeated spaces into single line", () => {
    expect(sanitize("не срабатывает ctrl+x shift+i\nтеряется, нужно проще")).toBe(
      "не срабатывает ctrl+x shift+i теряется, нужно проще",
    )
    expect(sanitize("a\r\nb\rc\td")).toBe("a b c d")
    expect(sanitize("a    b")).toBe("a b")
    expect(sanitize("  крайние   пробелы  ")).toBe("крайние пробелы")
  })

  test("empty after sanitize stays empty (callers guard)", () => {
    expect(sanitize("\n\t  \n")).toBe("")
  })

  test("unicode line separators collapse, invisible/bidi chars stripped", () => {
    // U+2028/U+2029/U+0085 — разделители строк, нарушают однострочный контракт
    expect(sanitize("a\u{2028}b\u{2029}c\u{85}d")).toBe("a b c d")
    // zero-width (U+200B, U+FEFF) и bidi-override (U+202E) вырезаются
    expect(sanitize("ви\u{200b}димый\u{200b}текст")).toBe("видимыйтекст")
    expect(sanitize("\u{feff}префикс")).toBe("префикс")
    expect(sanitize("текст\u{202e}перевёрнут")).toBe("текстперевёрнут")
  })

  test("add and update store sanitized single-line text", async () => {
    // Arrange
    const worktree = await root()
    const idea = add(worktree, "строка один\nстрока два")

    // Act
    update(worktree, idea.id, { text: "новый\tтекст\nиз двух строк" })

    // Assert
    expect(find(worktree, idea.id)?.text).toBe("новый текст из двух строк")
  })
})

describe("update", () => {
  test("changes only provided fields and bumps updated_at", async () => {
    // Arrange
    const worktree = await root()
    const idea = add(worktree, "текст", null, new Date("2026-09-13T10:00:00.000Z"))

    // Act
    const result = update(worktree, idea.id, { status: "in_progress", sessionID: "ses_2" }, new Date("2026-09-13T11:00:00.000Z"))

    // Assert
    expect(result?.status).toBe("in_progress")
    expect(result?.sessionID).toBe("ses_2")
    expect(result?.text).toBe("текст")
    expect(result?.updatedAt).toBe("2026-09-13T11:00:00.000Z")
    expect(result?.createdAt).toBe("2026-09-13T10:00:00.000Z")
  })

  test("unknown id returns undefined", async () => {
    const worktree = await root()
    expect(update(worktree, "idea_missing", { status: "done" })).toBeUndefined()
  })

  test("empty patch returns current row unchanged", async () => {
    const worktree = await root()
    const idea = add(worktree, "текст")
    expect(update(worktree, idea.id, {})?.updatedAt).toBe(idea.updatedAt)
  })
})

describe("claim", () => {
  test("claims pending idea atomically, second claim loses", async () => {
    // Arrange
    const worktree = await root()
    const idea = add(worktree, "гонка")

    // Act + Assert — первый захват проходит, второй видит уже in_progress
    expect(claim(worktree, idea.id)).toBeTrue()
    expect(find(worktree, idea.id)?.status).toBe("in_progress")
    expect(claim(worktree, idea.id)).toBeFalse()
  })

  test("unknown id or non-pending status returns false", async () => {
    const worktree = await root()
    expect(claim(worktree, "idea_missing")).toBeFalse()
    const done = add(worktree, "готово")
    update(worktree, done.id, { status: "done" })
    expect(claim(worktree, done.id)).toBeFalse()
  })
})

describe("remove", () => {
  test("deletes existing row and returns true", async () => {
    // Arrange
    const worktree = await root()
    const idea = add(worktree, "на удаление")

    // Act + Assert
    expect(remove(worktree, idea.id)).toBeTrue()
    expect(find(worktree, idea.id)).toBeUndefined()
  })

  test("unknown id returns false", async () => {
    const worktree = await root()
    expect(remove(worktree, "idea_missing")).toBeFalse()
  })
})

describe("clear", () => {
  test("deletes all active ideas, keeps documented archive, returns count", async () => {
    // Arrange
    const worktree = await root()
    const first = add(worktree, "pending")
    add(worktree, "in_progress")
    const archived = add(worktree, "архивная")
    update(worktree, first.id, { status: "done" })
    update(worktree, archived.id, { status: "documented" })

    // Act
    const removed = clear(worktree)

    // Assert
    expect(removed).toBe(2)
    expect(active(worktree)).toHaveLength(0)
    expect(byStatus(worktree, "documented").map((idea) => idea.id)).toEqual([archived.id])
  })
})

describe("clearDone", () => {
  test("deletes only done ideas, keeps pending/in_progress/documented, returns count", async () => {
    // Arrange
    const worktree = await root()
    const done = add(worktree, "готовая")
    const pending = add(worktree, "в очереди")
    const running = add(worktree, "в работе")
    const archived = add(worktree, "архивная")
    update(worktree, done.id, { status: "done" })
    update(worktree, running.id, { status: "in_progress" })
    update(worktree, archived.id, { status: "documented" })

    // Act
    const removed = clearDone(worktree)

    // Assert
    expect(removed).toBe(1)
    expect(find(worktree, done.id)).toBeUndefined()
    expect(find(worktree, pending.id)?.status).toBe("pending")
    expect(find(worktree, running.id)?.status).toBe("in_progress")
    expect(byStatus(worktree, "documented").map((idea) => idea.id)).toEqual([archived.id])
  })

  test("returns 0 when no done ideas and touches nothing", async () => {
    // Arrange
    const worktree = await root()
    const pending = add(worktree, "в очереди")

    // Act
    const removed = clearDone(worktree)

    // Assert
    expect(removed).toBe(0)
    expect(active(worktree)).toHaveLength(1)
    expect(find(worktree, pending.id)?.status).toBe("pending")
  })
})

describe("removeMany", () => {
  test("deletes all listed ids and returns count", async () => {
    // Arrange
    const worktree = await root()
    const first = add(worktree, "первая")
    const second = add(worktree, "вторая")
    const keep = add(worktree, "остаётся")

    // Act
    const removed = removeMany(worktree, [first.id, second.id])

    // Assert
    expect(removed).toBe(2)
    expect(find(worktree, first.id)).toBeUndefined()
    expect(find(worktree, second.id)).toBeUndefined()
    expect(find(worktree, keep.id)?.text).toBe("остаётся")
  })

  test("skips unknown ids, counts only removed", async () => {
    // Arrange
    const worktree = await root()
    const idea = add(worktree, "существует")

    // Act
    const removed = removeMany(worktree, [idea.id, "idea_missing"])

    // Assert
    expect(removed).toBe(1)
    expect(find(worktree, idea.id)).toBeUndefined()
  })

  test("empty list removes nothing, returns 0", async () => {
    // Arrange
    const worktree = await root()
    const idea = add(worktree, "нетронутая")

    // Act
    const removed = removeMany(worktree, [])

    // Assert
    expect(removed).toBe(0)
    expect(find(worktree, idea.id)?.text).toBe("нетронутая")
  })
})

describe("queries", () => {
  test("active excludes documented, load keeps history", async () => {
    // Arrange
    const worktree = await root()
    const first = add(worktree, "готово")
    add(worktree, "ждёт")
    update(worktree, first.id, { status: "documented" })

    // Act + Assert
    expect(active(worktree).map((idea) => idea.text)).toEqual(["ждёт"])
    expect(load(worktree)).toHaveLength(2)
  })

  test("byStatus filters one status", async () => {
    const worktree = await root()
    const first = add(worktree, "a")
    const second = add(worktree, "b")
    update(worktree, first.id, { status: "done" })
    update(worktree, second.id, { status: "in_progress" })

    expect(byStatus(worktree, "done")).toHaveLength(1)
    expect(byStatus(worktree, "in_progress")[0]?.text).toBe("b")
    expect(byStatus(worktree)).toHaveLength(2) // без фильтра — активные
  })

  test("forSession returns only ideas bound to the session", async () => {
    const worktree = await root()
    const first = add(worktree, "связанная")
    add(worktree, "посторонняя")
    update(worktree, first.id, { status: "in_progress", sessionID: "ses_work" })

    expect(forSession(worktree, "ses_work")).toHaveLength(1)
    expect(forSession(worktree, "ses_other")).toHaveLength(0)
  })

  test("a row that fails the schema is dropped with a trace in diag.log", async () => {
    // Arrange — статус вне схемы: строка не проходит isIdea
    const worktree = await root()
    const healthy = add(worktree, "целая")
    insertBroken(worktree, "idea_broken", "mystery")

    // Act
    const loaded = load(worktree)

    // Assert — в выборке битой строки нет, но и бесследно она не исчезла
    expect(loaded.map((idea) => idea.id)).toEqual([healthy.id])
    const log = await diagLog(worktree)
    expect(log.match(/store\.row\.dropped/g)).toHaveLength(1)
    expect(log).toContain("idea_broken")
    expect(log).toContain("mystery")
    expect(log).not.toContain("текст битой строки") // текст идеи — не диагностика
  })

  test("polling does not repeat the trace of the same dropped row", async () => {
    // Arrange — TUI перечитывает стор каждые 2 с: повторы заливали бы лог
    const worktree = await root()
    insertBroken(worktree, "idea_broken", "mystery")

    // Act
    load(worktree)
    active(worktree)
    load(worktree)

    // Assert
    expect((await diagLog(worktree)).match(/store\.row\.dropped/g)).toHaveLength(1)
  })

  test("find leaves the same trace instead of answering not found silently", async () => {
    // Arrange
    const worktree = await root()
    insertBroken(worktree, "idea_broken", "mystery")

    // Act
    const found = find(worktree, "idea_broken")

    // Assert
    expect(found).toBeUndefined()
    const log = await diagLog(worktree)
    expect(log.match(/store\.row\.dropped/g)).toHaveLength(1)
    expect(log).toContain("idea_broken")
  })
})
