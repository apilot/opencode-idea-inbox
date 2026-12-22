import fs from "node:fs"
import path from "node:path"

const MAX_BYTES = 128 * 1024
export const BUILD = "0.10.0"

export interface Diag {
  log(event: string, detail?: Record<string, unknown>): void
}

/**
 * Диагностика плагина: append-only лог рядом со стором
 * (<worktree>/.opencode/idea-inbox/diag.log). Файл один на проект, пишут
 * в него и серверная часть, и TUI. Никогда не бросает — диагностика не
 * имеет права ронять плагин. Ротация по размеру.
 */
export function create(root: () => string | undefined): Diag {
  // Последний известный корень: в окне смены location (root() → undefined)
  // события этого окна — сброс кадра — пишутся по нему, а не теряются.
  let lastWorktree: string | undefined
  const logPath = (worktree: string): string => path.join(worktree, ".opencode", "idea-inbox", "diag.log")
  const file = (): string | undefined => {
    const worktree = root()
    if (worktree === undefined || worktree === "" || worktree === "/") {
      return lastWorktree === undefined ? undefined : logPath(lastWorktree)
    }
    lastWorktree = worktree
    return logPath(worktree)
  }
  // Каталог создаёт и стор (connect → mkdirSync), но первые строки лога
  // (cmd.register, сброс при смене location) пишутся до любого обращения
  // к стору. Ленивый mkdir, но не одноразовый: при переключении проекта
  // каталог нового корня создаётся первой же записью в него.
  let ensuredDir: string | undefined
  return {
    log(event, detail) {
      const target = file()
      if (target === undefined) return
      try {
        const dir = path.dirname(target)
        if (ensuredDir !== dir) {
          fs.mkdirSync(dir, { recursive: true })
          ensuredDir = dir
        }
        try {
          const size = fs.statSync(target).size
          if (size > MAX_BYTES) fs.writeFileSync(target, "")
        } catch {
          // файла ещё нет — не ошибка
        }
        const line = `${new Date().toISOString()} ${event}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}\n`
        fs.appendFileSync(target, line)
      } catch {
        // тихо: диск/права — не наша забота
      }
    },
  }
}
