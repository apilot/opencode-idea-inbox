import type { Plugin } from "@opencode/plugin"
import type { Info, Result } from "@opencode/plugin/promise/tool"
import * as store from "../store.js"
import { glyph, isStatus, STATUSES, type Idea } from "../types.js"
import { parseArgs } from "./args.js"
import { start, type Background, type Outcome } from "./mission.js"

/** Ответ тула: строка → Result.content. */
function reply(text: string): Result {
  return { content: text }
}

/** Единая формулировка ошибок хранилища: тул возвращает ответ, а не throw. */
function storeError(error: unknown): Result {
  return reply(`Ошибка хранилища idea-inbox: ${(error as Error).message}`)
}

/**
 * Ошибка запуска миссии. Путь idea_start проходит и через стор, и через API
 * хоста (session.create / session.prompt), поэтому заголовок нейтральный:
 * вина на хранилище без проверки не накладывается.
 */
function startError(error: unknown): Result {
  return reply(`Ошибка запуска idea-inbox: ${(error as Error).message}`)
}

/** Хвост отказа idea_update: стор не тронут, за статусом — к команде пользователя. */
const UNTOUCHED = "Текст идеи не изменён. Статус меняет пользователь командой `/ideas done`."

/**
 * Сколько идей idea_list выводит без явного limit. Хост обрезает вывод тула,
 * который не влез в 50 KiB или 2000 строк, с середины — модель теряет строки
 * таблицы молча (opencode v2.6.6, packages/core/src/tool-output.ts: MAX_BYTES,
 * MAX_LINES). Строка таблицы — ~40 байт разметки + текст идеи; обычная
 * однострочная идея даёт 100–250 байт, 100 строк ≈ 10–25 КБ — не больше
 * половины порога хоста. Лишнее отрезаем сами и объявляем это футером.
 */
const LIST_LIMIT = 100

/**
 * Тулы idea-inbox для агента (V2 Tool.Info: JSON Schema вход, Result-ответ).
 *
 * Вход каждого тула сначала проходит строгий guard (parseArgs): отказ —
 * строка ошибки, стор такой вызов не достигает.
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
      // Описания тулов уходляют в каждый запрос агента: коротко, только ключевые
      // инструкции (когда применять, что не делать) — без текста миссии.
      description:
        "Сохранить идею в бэклог idea-inbox — когда пользователь озвучил мысль вида «хорошо бы ещё…»: не забыть, но не делать сейчас. Идею не выполняй: продолжи прерванную задачу.",
      input: {
        type: "object",
        properties: {
          text: { type: "string", description: "Текст идеи, одна строка без переносов" },
        },
        required: ["text"],
        additionalProperties: false,
      },
      async execute(raw, context) {
        const parsed = parseArgs(raw, "idea_add", { required: ["text"] })
        if (!parsed.ok) return reply(parsed.message)
        const text = parsed.value.text.trim()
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
        "Показать бэклог idea-inbox (по умолчанию активные идеи) — когда пользователь спрашивает об идеях.",
      input: {
        type: "object",
        properties: {
          status: {
            type: "string",
            // enum хост тоже проверяет; guard дублирует список — дёшево и не зависит от версии хоста
            enum: [...STATUSES],
            description: "Фильтр по статусу (documented — архив). Опустить — все активные",
          },
          limit: {
            type: "integer",
            minimum: 1,
            description: `Сколько идей вывести (по умолчанию ${LIST_LIMIT}); об усечении скажет футер`,
          },
        },
        additionalProperties: false,
      },
      async execute(raw) {
        const parsed = parseArgs(raw, "idea_list", {
          required: [],
          optional: ["status"],
          enums: { status: STATUSES },
          integers: { limit: 1 },
        })
        if (!parsed.ok) return reply(parsed.message)
        const { status, limit = LIST_LIMIT } = parsed.value
        const worktree = root()
        let filtered: Idea[]
        try {
          filtered = isStatus(status) ? store.byStatus(worktree, status) : store.active(worktree)
        } catch (error) {
          return storeError(error)
        }
        if (filtered.length === 0) return reply("Бэклог пуст.")

        // Явное усечение вместо обрезки хоста с середины: строки и порядок прежние,
        // футер — только когда что-то не показано.
        const shown = filtered.slice(0, limit)
        const rows = shown.map(
          (idea) => `| \`${idea.id}\` | ${glyph(idea.status)} ${idea.status} | ${idea.text} |`,
        )
        const footer =
          shown.length < filtered.length
            ? [`Показано ${shown.length} из ${filtered.length} — уточните фильтр \`status\` или передайте \`limit\`.`]
            : []
        return reply(["| id | статус | идея |", "| --- | --- | --- |", ...rows, ...footer].join("\n"))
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
        // Хост пропускает unknown key даже при additionalProperties: false:
        // лишние ключи — например status — отвергает guard, иначе они молча теряются.
        const parsed = parseArgs(raw, "idea_update", { required: ["id", "text"] })
        if (!parsed.ok) return reply(`${parsed.message} ${UNTOUCHED}`)
        const { id, text } = parsed.value
        // Guard от обнуления: sanitize("   ") → "" молча стёр бы текст идеи (C1).
        if (text.trim() === "") {
          return reply("Ошибка: пустой текст идеи — существующий текст не изменён")
        }

        let result: Idea | undefined
        try {
          result = store.update(root(), id, { text })
        } catch (error) {
          return storeError(error)
        }
        if (result === undefined) return reply(`Ошибка: идея \`${id}\` не найдена`)

        return reply(`Обновлено: \`${result.id}\` — ${result.text}`)
      },
    },

    {
      name: "idea_start",
      description:
        "Запустить идею бэклога idea-inbox в фоновой сессии — когда пользователь просит её начать. Статусы ставит плагин, а не модель: `/ideas done` — команда пользователя.",
      input: {
        type: "object",
        properties: {
          id: { type: "string", description: "ID идеи, например idea_k3j2h9" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      async execute(raw, context) {
        const parsed = parseArgs(raw, "idea_start", { required: ["id"] })
        if (!parsed.ok) return reply(parsed.message)
        const { id } = parsed.value
        // opencode 2.6.0+ передаёт AbortSignal вызывающего шага (#70874): шаг уже
        // отменён — фоновую миссию не запускаем. На хостах младше 2.6.0 сигнала в
        // контексте нет (undefined) — обычный путь. Само чтение context.signal
        // подключает тул к cooperative stop хоста (SDK, tool.d.ts:10–16): остановка
        // в середине запуска даёт тулу завершиться, и его результат уходит модели
        // (сессия к этому моменту может быть уже запущена). Pre-check отменяет
        // только запуск, который ещё не начался; откат уже запущенного не делаем —
        // фоновая сессия переживает вызывающую, лишняя сложность.
        const signal: AbortSignal | undefined = context.signal
        if (signal?.aborted) {
          return reply(`Запуск отменён: вызывающий шаг прерван. Идея \`${id}\` не запущена, статус не изменён.`)
        }
        let started: Outcome<string>
        try {
          started = await start({ root, session: ctx.session, background }, id)
        } catch (error) {
          return startError(error)
        }
        if (!started.ok) return reply(started.message)
        return reply(`Запущено в фон: \`${id}\` ◐ in_progress, сессия \`${started.value}\`.`)
      },
    },
  ]
}
