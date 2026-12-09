import type { Plugin } from "@opencode/plugin"
import type { Info, Result } from "@opencode/plugin/promise/tool"
import * as store from "../store.js"
import { glyph, isStatus, type Idea } from "../types.js"
import { start, type Background, type Outcome } from "./mission.js"

/** Ответ тула: строка → Result.content. */
function reply(text: string): Result {
  return { content: text }
}

/** Единая формулировка ошибок хранилища: тул возвращает ответ, а не throw. */
function storeError(error: unknown): Result {
  return reply(`Ошибка хранилища idea-inbox: ${(error as Error).message}`)
}

// Входы тула приходят JSON Schema-валидированными; интерфейсы ниже —
// локальная расшифровка формы для читаемости execute.
interface AddInput {
  text: string
}
interface ListInput {
  status?: string
}
interface UpdateInput {
  id: string
  text: string
}
interface StartInput {
  id: string
}

/**
 * Тулы idea-inbox для агента (V2 Tool.Info: JSON Schema вход, Result-ответ).
 *
 * Корень стора передаётся фабрикой и резолвится на каждый вызов:
 * в момент активации плагина путь может быть ещё "/" (глобальный
 * сервер-инстанс до привязки проекта). Домен session нужен idea_start
 * для создания фоновой сессии, реестр background — чтобы насос событий
 * знал, какие сессии закрыть автоматически.
 *
 * Статусы идей тулами не меняются: in_progress ставит код на взятии
 * (пикер, /ideas run, /ideas start, idea_start), done и documented —
 * явные команды /ideas done|documented.
 *
 * Все обращения к стору обёрнуты try/catch: при конкурентной записи
 * (несколько копий opencode) SQLite может отдать BUSY после таймаута —
 * агент должен получить понятную строку ошибки, а не падение тула.
 */
export function create(root: () => string, ctx: Plugin.Context, background: Background): Info[] {
  return [
    {
      name: "idea_add",
      description:
        "Зафиксировать идею в бэклоге idea-inbox (сайдбар пользователя). Используй, когда пользователь озвучивает мысль вида «хорошо бы ещё…», которую надо не забыть, но не делать сейчас. Идея отложена: после сохранения НЕ выполняй её и НЕ меняй текущие планы — немедленно продолжи прерванную задачу с места остановки.",
      input: {
        type: "object",
        properties: {
          text: { type: "string", description: "Текст идеи, одна строка без переносов" },
        },
        required: ["text"],
        additionalProperties: false,
      },
      async execute(raw, context) {
        const args = raw as AddInput
        const text = args.text.trim()
        if (text === "") return reply("Ошибка: пустой текст идеи")

        const worktree = root()
        let idea: Idea
        let activeCount: number
        try {
          idea = store.add(worktree, text, context.sessionID)
          activeCount = store.active(worktree).length
        } catch (error) {
          return storeError(error)
        }
        return reply(
          [
            `Идея сохранена: \`${idea.id}\` (○ pending). Активных в бэклоге: ${activeCount}.`,
            `Идея отложена — не выполняй её сейчас. Если ты был в середине другой задачи, немедленно продолжи её с места остановки.`,
          ].join("\n"),
        )
      },
    },

    {
      name: "idea_list",
      description:
        "Показать бэклог idea-inbox. По умолчанию — активные идеи (pending/in_progress/done); параметр status фильтрует по одному статусу (documented — архив/история).",
      input: {
        type: "object",
        properties: {
          status: {
            type: "string",
            description: "Фильтр: pending | in_progress | done | documented. Опустить — все активные",
          },
        },
        additionalProperties: false,
      },
      async execute(raw) {
        const args = raw as ListInput
        const worktree = root()
        let filtered: Idea[]
        try {
          filtered = isStatus(args.status) ? store.byStatus(worktree, args.status) : store.active(worktree)
        } catch (error) {
          return storeError(error)
        }
        if (filtered.length === 0) return reply("Бэклог пуст.")

        const rows = filtered.map(
          (idea) => `| \`${idea.id}\` | ${glyph(idea.status)} ${idea.status} | ${idea.text} |`,
        )
        return reply(["| id | статус | идея |", "| --- | --- | --- |", ...rows].join("\n"))
      },
    },

    {
      name: "idea_update",
      description: "Изменить текст идеи в бэклоге idea-inbox.",
      input: {
        type: "object",
        properties: {
          id: { type: "string", description: "ID идеи, например idea_k3j2h9" },
          text: { type: "string", description: "Новый текст идеи, одна строка" },
        },
        required: ["id", "text"],
        additionalProperties: false,
      },
      async execute(raw) {
        // Хост не всегда отвергает unknown key (additionalProperties: false):
        // лишние ключи — например status — отвергаем здесь, иначе они молча теряются.
        const extra = Object.keys(raw as object).filter((key) => key !== "id" && key !== "text")
        if (extra.length > 0) {
          return reply(
            `Ошибка: idea_update принимает только id и text, лишние ключи: ${extra.join(", ")}. ` +
              "Текст идеи не изменён. Статус меняет пользователь командой `/ideas done`.",
          )
        }
        const args = raw as UpdateInput
        // Guard от обнуления: sanitize("   ") → "" молча стёр бы текст идеи (C1).
        if (args.text === undefined || args.text.trim() === "") {
          return reply("Ошибка: пустой текст идеи — существующий текст не изменён")
        }

        let result: Idea | undefined
        try {
          result = store.update(root(), args.id, { text: args.text })
        } catch (error) {
          return storeError(error)
        }
        if (result === undefined) return reply(`Ошибка: идея \`${args.id}\` не найдена`)

        return reply(`Обновлено: \`${result.id}\` — ${result.text}`)
      },
    },

    {
      name: "idea_start",
      description:
        "Отправить идею из бэклога idea-inbox в работу: создаёт фоновую сессию, помечает идею in_progress. Статусы ставит плагин, а не модель: фоновая миссия закроется (done), когда её сессия успешно завершит работу.",
      input: {
        type: "object",
        properties: {
          id: { type: "string", description: "ID идеи, например idea_k3j2h9" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      async execute(raw) {
        const args = raw as StartInput
        let started: Outcome<string>
        try {
          started = await start({ root, session: ctx.session, background }, args.id)
        } catch (error) {
          return storeError(error)
        }
        if (!started.ok) return reply(started.message)
        return reply(`Запущено в фон: \`${args.id}\` ◐ in_progress, сессия \`${started.value}\`.`)
      },
    },
  ]
}
