import { execSync } from "node:child_process"

/** Источник директории проекта: в момент активации плагина может быть ещё не задана. */
export type Directory = () => string | undefined

/**
 * Источник корня по мнению хоста (opencode 2.5.0+, location.project.directory):
 * путь — хост уже резолвил корень текущего checkout'а; null — поля нет,
 * резолвим по директории сами.
 */
export type HostRoot = () => string | null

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
 * Незаданная директория (undefined, "", "/") — глобальный инстанс до
 * привязки проекта — даёт cwd: mkdir "/.opencode" падает с EACCES.
 */
function baseOf(directory: string | undefined): string {
  return directory === undefined || directory === "" || directory === "/" ? process.cwd() : directory
}

/**
 * Резолвер корня стора — общий для сервера и TUI: один ключ стора с обеих
 * сторон, агент, работающий в подкаталоге, пишет туда, где пикер и сайдбар
 * читают.
 *
 * host — корень, который хост резолвил сам (toplevel git-репозитория, корень
 * hg-репозитория, realpath директории): тогда git не зовём. Хосту без поля —
 * прежний путь: git toplevel по directory → директория → cwd.
 *
 * Ответ кешируется до смены входов: резолвер зовётся на каждый вызов тула,
 * команды и тик сайдбара, а без хоста это spawn процесса git.
 */
export function createRoot(directory: Directory, host?: HostRoot): () => string {
  let cachedFrom: string | undefined
  let cachedHost: string | null | undefined
  let cachedRoot: string | undefined

  return () => {
    const from = directory()
    const known = host === undefined ? null : host()
    if (from === cachedFrom && known === cachedHost && cachedRoot !== undefined) return cachedRoot

    cachedRoot = known === null ? toplevel(baseOf(from)) : baseOf(known)
    cachedFrom = from
    cachedHost = known
    return cachedRoot
  }
}
