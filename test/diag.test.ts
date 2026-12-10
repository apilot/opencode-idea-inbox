import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { BUILD, create } from "../src/diag.js"

const dirs: string[] = []

const tmpDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const logPath = (worktree: string): string => path.join(worktree, ".opencode", "idea-inbox", "diag.log")

afterEach(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
  dirs.length = 0
})

describe("диагностика плагина: сборка в diag.log", () => {
  test("BUILD совпадает с версией package.json — по логам видно, какая сборка работала", () => {
    // BUILD задан руками: без сторожа разъехался бы с первым же релизом
    const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }

    expect(BUILD).toBe(manifest.version)
  })
})

describe("диагностика: окно смены location", () => {
  test("сброс при смене location попадает в лог по последнему известному корню", () => {
    // Arrange — корень знал первую директорию, затем локация сменилась: root() → undefined
    let current: string | undefined
    const first = tmpDir("idea-inbox-diag-reset-a-")
    const second = tmpDir("idea-inbox-diag-reset-b-")
    current = first
    const diag = create(() => current)

    // Act — событие при известном корне, затем сброс кадра в окне неизвестности
    diag.log("sb.change", {})
    current = undefined
    diag.log("sb.reset", {})

    // Assert — сброс дожил до лога последнего известного корня
    const log = fs.readFileSync(logPath(first), "utf8")
    expect(log).toContain("sb.change")
    expect(log).toContain("sb.reset")
    // вторая директория лога не получила: она ещё не была известна
    expect(fs.existsSync(logPath(second))).toBeFalse()
  })

  test("после первого известного корня поведение прежнее: каждый известный корень пишет в свой лог", () => {
    // Arrange — неизвестный старт: писать некуда, событие теряется как раньше (и не бросает)
    let current: string | undefined
    const first = tmpDir("idea-inbox-diag-normal-a-")
    const second = tmpDir("idea-inbox-diag-normal-b-")
    const diag = create(() => current)
    current = undefined
    diag.log("cmd.register", {})
    expect(fs.existsSync(logPath(first))).toBeFalse()

    // Act/Assert — корень известен: лог в своей директории, чужой не трогается
    current = first
    diag.log("sb.register", {})
    current = second
    diag.log("sb.change", {})

    const logFirst = fs.readFileSync(logPath(first), "utf8")
    const logSecond = fs.readFileSync(logPath(second), "utf8")
    expect(logFirst).toContain("sb.register")
    expect(logFirst).not.toContain("sb.change")
    expect(logSecond).toContain("sb.change")
    expect(logSecond).not.toContain("sb.register")
  })
})
