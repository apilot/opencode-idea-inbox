import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import { BUILD } from "../src/diag.js"

describe("диагностика плагина: сборка в diag.log", () => {
  test("BUILD совпадает с версией package.json — по логам видно, какая сборка работала", () => {
    // BUILD задан руками: без сторожа разъехался бы с первым же релизом
    const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }

    expect(BUILD).toBe(manifest.version)
  })
})
