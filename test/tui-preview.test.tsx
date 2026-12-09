/** @jsxImportSource @opentui/solid */
import { afterEach, describe, expect, test } from "bun:test"
import type { TestRendererSetup } from "@opentui/core/testing"
import type { Plugin } from "@opencode/plugin/tui"
import { testRender } from "@opentui/solid"
import type { Idea } from "../src/types.js"
import { Preview, backToPicker, createLayer, header, scrollCommands, viewportHeight } from "../src/tui/preview.js"

/**
 * Превью идеи по Space: чистые фабрики (заголовок, высота, команды скролла,
 * слой) проверяются на стабах, JSX-компонент — на настоящем рендерере
 * (testRender): полный текст читается до конца многоэкранной идеи.
 */

interface LayerCommand {
  id: string
  title: string
  bind?: string
  run: () => void
}

interface LayerSnapshot {
  mode?: string
  commands: LayerCommand[]
}

const idea: Idea = {
  id: "idea-1",
  text: "короткая идея",
  status: "pending",
  createdAt: "2026-12-09T00:00:00.000Z",
  updatedAt: "2026-12-09T00:00:00.000Z",
  originSessionID: null,
  sessionID: null,
}

/** Минимальный контекст: keymap-фабрики и закрытия диалога пишутся в логи. */
function stubContext() {
  const factories: (() => LayerSnapshot)[] = []
  let closed = 0
  let reopened = 0
  const ctx = {
    keymap: {
      layer: (factory: () => LayerSnapshot) => {
        factories.push(factory)
        return () => {}
      },
    },
    ui: { dialog: { clear: () => {
      closed++
    } } },
    theme: { text: { base: "#ffffff", muted: "#888888" } },
  } as unknown as Plugin.Context

  /** Команда слоя превью по бинду; слой не создан — тест падает явно. */
  const command = (bind: string): LayerCommand => {
    const found = factories[0]?.().commands.find((candidate) => candidate.bind === bind)
    if (found === undefined) throw new Error(`команда ${bind} не найдена в слое превью`)
    return found
  }
  const reopen = (): void => {
    reopened++
  }
  return { ctx, factories, command, closed: () => closed, reopen, reopened: () => reopened }
}

/** Макрозадача: все микротаски (отложенный reopen) уже выполнены. */
const macrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("превью идеи — чистые фабрики", () => {
  test("header: «<id> — статус»", () => {
    expect(header(idea)).toBe("idea-1 — pending")
  })

  test("viewportHeight: высота терминала минус окно/шапка/подсказка, но не меньше 3 строк", () => {
    expect(viewportHeight(30)).toBe(22)
    expect(viewportHeight(10)).toBe(3)
  })

  test("команды скролла: стрелки, pgup/pgdn, home/end зовут scrollBy/scrollTo с нужными аргументами", () => {
    // Arrange — стаб scrollbox пишет каждый вызов
    const calls: string[] = []
    const scroll = {
      scrollBy: (...args: unknown[]) => {
        calls.push(`by ${args.join(" ")}`)
      },
      scrollTo: (...args: unknown[]) => {
        calls.push(`to ${args.join(" ")}`)
      },
    }
    const commands = scrollCommands(() => scroll as never)
    const run = (bind: string): void => {
      commands.find((command) => command.bind === bind)?.run()
    }

    // Act
    for (const bind of ["up", "down", "pageup", "pagedown", "home", "end"]) run(bind)

    // Assert
    expect(calls).toEqual(["by -1", "by 1", "by -1 viewport", "by 1 viewport", "to 0", "to Infinity"])
    expect(new Set(commands.map((command) => command.id)).size).toBe(commands.length)
  })

  test("команды скролла не падают, пока scrollbox ещё не смонтирован (ref пуст)", () => {
    for (const command of scrollCommands(() => undefined)) expect(() => command.run()).not.toThrow()
  })

  test("слой превью: mode modal; escape и <space> закрывают через переданный close", () => {
    // Arrange
    let closed = 0
    const layer = createLayer({ scroll: () => undefined, close: () => {
      closed++
    } })
    const run = (bind: string): void => {
      layer.commands.find((command) => command.bind === bind)?.run()
    }

    // Act
    run("escape")
    run("<space>")

    // Assert
    expect(layer.mode).toBe("modal")
    expect(layer.commands.map((command) => command.bind)).toEqual([
      "escape",
      "<space>",
      "up",
      "down",
      "pageup",
      "pagedown",
      "home",
      "end",
    ])
    expect(closed).toBe(2)
  })

  test("backToPicker: clear сразу, reopen — микротаском и один раз", async () => {
    // Arrange
    const calls: string[] = []
    const back = backToPicker(
      () => {
        calls.push("clear")
      },
      () => {
        calls.push("reopen")
      },
    )

    // Act
    back()

    // Assert — пока clear() хоста не завершился, пикер не переоткрывается
    expect(calls).toEqual(["clear"])
    await macrotask()
    expect(calls).toEqual(["clear", "reopen"])
  })
})

describe("превью идеи — рендер", () => {
  let setup: TestRendererSetup | undefined

  afterEach(async () => {
    await setup?.dispose()
    setup = undefined
  })

  test("слой modal создаётся в теле компонента; escape и <space>: clear сразу, reopen — микротаском", async () => {
    // Arrange
    const stub = stubContext()
    setup = await testRender(() => <Preview ctx={stub.ctx} idea={idea} reopen={stub.reopen} />, {
      width: 60,
      height: 14,
    })
    await setup.renderOnce()

    // Assert — слой без mode молчит в диалоге
    expect(stub.factories).toHaveLength(1)
    expect(stub.factories[0]?.().mode).toBe("modal")

    // Act
    stub.command("escape").run()
    stub.command("<space>").run()
    expect(stub.closed()).toBe(2)
    // Возврат в пикер отложен: clear() хоста завершается раньше reopen
    expect(stub.reopened()).toBe(0)
    await macrotask()
    expect(stub.reopened()).toBe(2)
  })

  test("полный текст многоэкранной идеи: end — до последней строки, home — наверх, колесо — нативно", async () => {
    // Arrange — неразрывные токены, чтобы перенос по словам не резал проверяемые метки
    const stub = stubContext()
    const tokens = Array.from({ length: 120 }, (_, index) => `w${String(index + 1).padStart(3, "0")}`)
    const long = { ...idea, text: tokens.join(" ") }
    setup = await testRender(() => <Preview ctx={stub.ctx} idea={long} reopen={stub.reopen} />, {
      width: 60,
      height: 14,
    })
    await setup.renderOnce()

    // Assert — открыт верх текста с заголовком и подсказкой
    const top = setup.captureCharFrame()
    expect(top).toContain("idea-1 — pending")
    expect(top).toContain("w001")
    expect(top).not.toContain("w120")
    expect(top).toContain("space/esc — back")

    // Act — end/home через слой превью
    stub.command("end").run()
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain("w120")

    stub.command("home").run()
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain("w001")

    // Колесо — нативный scrollbox, без команд слоя
    await setup.mockMouse.scroll(30, 5, "down")
    await setup.renderOnce()
    expect(setup.captureCharFrame()).not.toContain("w001")
  })
})
