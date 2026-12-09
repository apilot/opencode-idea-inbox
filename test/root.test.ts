import { afterEach, describe, expect, test } from "bun:test"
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

/** Серверная часть плагина, активированная над директорией проекта; возвращает её тулы. */
async function serverTools(directory: string): Promise<Info[]> {
  const tools: Info[] = []
  const registration = { dispose: async () => {} }
  const ctx = {
    location: { directory },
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
async function serverAdd(directory: string, text: string): Promise<void> {
  const add = (await serverTools(directory)).find((candidate) => candidate.name === "idea_add")
  if (add === undefined) throw new Error("тул idea_add не зарегистрирован")
  await add.execute({ text }, toolCtx)
}

/** Ключ стора TUI над директорией проекта — тот же root, что получают пикер и сайдбар. */
const tuiKey = (directory: string | undefined): string => {
  const ctx = { location: directory === undefined ? undefined : { directory } } as unknown as Parameters<
    typeof createTuiRoot
  >[0]
  const key = createTuiRoot(ctx)()
  if (key === undefined) throw new Error("TUI не резолвила корень")
  return key
}

const texts = (key: string): string[] => store.active(key).map((idea) => idea.text)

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
    const key = tuiKey(sub)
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
    const key = tuiKey(dir)
    expect(key).toBe(dir)
    expect(texts(key)).toEqual(["идея вне git"])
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
