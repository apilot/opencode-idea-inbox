import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"

const SRC = new URL("../src", import.meta.url).pathname

/** Все файлы .ts/.tsx под директорией, рекурсивно. */
function walk(dir: string): string[] {
  const entries: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) entries.push(...walk(full))
    else if (/\.(ts|tsx)$/.test(entry.name)) entries.push(full)
  }
  return entries
}

/** Спецификаторы модулей: статические import/export-from и динамический import(). */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g

/** Запрет слоя: спецификатор указывает на src/server/* (прецедент — перенос diag.ts, ф17). */
export function forbidden(file: string, spec: string): boolean {
  // Абсолютные/алиасные варианты: "…/src/server/x", "src/server/x".
  if (/(?:^|\/)src\/server(?:\/|$)/.test(spec)) return true
  // Относительные: "../server/x" из src/tui, "../../server/x" из глубины.
  if (spec.startsWith(".")) {
    const resolved = path.resolve(path.dirname(file), spec)
    const serverDir = path.join(SRC, "server")
    return resolved === serverDir || resolved.startsWith(serverDir + path.sep)
  }
  return false
}

describe("сторож слоёв", () => {
  test("детектор ловит относительный и абсолютный spec, разрешённые импорты не трогает", () => {
    // Самопроверка сторожа: без неё запрет мог бы проходить впустую.
    const file = path.join(SRC, "tui", "commands.tsx")
    expect(forbidden(file, "../server/args.js")).toBeTrue()
    expect(forbidden(path.join(SRC, "tui", "sub", "x.ts"), "../../server/mission.js")).toBeTrue()
    expect(forbidden(file, "idea-inbox/src/server/tools.js")).toBeTrue()
    expect(forbidden(file, "../root.js")).toBeFalse()
    expect(forbidden(file, "../diag.js")).toBeFalse()
    expect(forbidden(file, "@opencode/plugin/tui")).toBeFalse()
  })

  test("src/tui/* не импортирует src/server/* — ни относительными, ни абсолютными путями", () => {
    const offenders: string[] = []
    for (const file of walk(path.join(SRC, "tui"))) {
      const source = fs.readFileSync(file, "utf8")
      for (const match of source.matchAll(SPECIFIER)) {
        if (forbidden(file, match[1]!)) offenders.push(`${path.relative(SRC, file)}: ${match[1]}`)
      }
    }
    expect(offenders).toEqual([])
  })
})
