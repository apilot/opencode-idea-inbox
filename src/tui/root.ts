import type { Plugin } from "@opencode/plugin/tui"
import { createRoot } from "../root.js"

/**
 * Резолвер корня проекта для TUI-части.
 *
 * ctx.location в CLI-плагине опционален (может быть undefined до
 * инициализации); источник правды — data.location.default(). Резолвит тот же
 * общий с сервером ключ стора (src/root.ts): в подкаталоге git-репозитория
 * пикер и сайдбар читают стор, в который пишет агент.
 */
export function create(ctx: Plugin.Context): () => string | undefined {
  return createRoot(() => ctx.location?.directory ?? ctx.data.location.default().directory)
}
