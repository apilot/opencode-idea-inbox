import { execSync } from "node:child_process"

/** Источник директории проекта: в момент активации плагина может быть ещё не задана. */
export type Directory = () => string | undefined

/** Корень git-репозитория либо сама директория, если git не ответил (не репозиторий, нет git). */
export function toplevel(directory: string): string {
  try {
    // stdio pipe: stderr git (напр. "not a git repository") не должен
    // утекать в терминал TUI — execSync по умолчанию печатает его.
    return execSync("git rev-parse --show-toplevel", {
      cwd: directory,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim()
  } catch {
    return directory
  }
}

/**
 * Резолвер корня стора — общий для сервера и TUI: git toplevel → директория →
 * cwd процесса. Один ключ стора с обеих сторон: агент, работающий в подкаталоге
 * репозитория, пишет туда, где пикер и сайдбар читают.
 *
 * Незаданная директория (undefined, "", "/") — глобальный инстанс до привязки
 * проекта — даёт cwd: mkdir "/.opencode" падает с EACCES.
 *
 * Ответ кешируется до смены директории: резолвер зовётся на каждый вызов
 * тула, команды и тик сайдбара, а это spawn процесса git.
 */
export function createRoot(directory: Directory): () => string {
  let cachedFrom: string | undefined
  let cachedRoot: string | undefined

  return () => {
    const from = directory()
    if (from === cachedFrom && cachedRoot !== undefined) return cachedRoot

    const base = from === undefined || from === "" || from === "/" ? process.cwd() : from
    cachedRoot = toplevel(base)
    cachedFrom = from
    return cachedRoot
  }
}
