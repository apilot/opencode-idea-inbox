import type { Plugin } from "@opencode/plugin/tui"
import { createRoot } from "../root.js"

/**
 * Ключ стора TUI — тот же, что у сервера. Корень резолвит хост
 * (location.project.directory: git worktree, hg-репозиторий, realpath
 * директории): серверный плагин читает его из своего location, TUI узнаёт
 * тем же ответом через location.get. Пока ответ не пришёл, ключ неизвестен:
 * по директории не угадываем — общий резолв дал бы подкаталог hg-репозитория
 * вместо его корня. Хост без поля — общий резолвер по директории.
 */
export function create(ctx: Plugin.Context): () => string | undefined {
  let host: string | null | undefined
  const root = createRoot(() => ctx.location?.directory ?? ctx.data.location.default().directory, () => host ?? null)
  void ctx.client.location.get().then(
    (location) => {
      host = location.project?.directory ?? null
    },
    () => {
      host = null
    },
  )
  return () => (host === undefined ? undefined : root())
}
