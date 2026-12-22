import type { Outcome } from "./mission.js"

/**
 * Форма проверенного входа: обязательные ключи всегда на месте, значения — строки;
 * ключи из integers — целые числа.
 */
type Shape<R extends readonly string[], O extends readonly string[], I extends Record<string, number>> = Record<
  R[number],
  string
> &
  Partial<Record<O[number], string>> &
  Partial<Record<keyof I, number>>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Имя типа значения для текста ошибки: null, array, string, number… */
const kindOf = (value: unknown): string => (Array.isArray(value) ? "array" : value === null ? "null" : typeof value)

/**
 * Допустимые значения ключа (enum схемы аргумента). Тип разрешает только ключи самого
 * тула: опечатка в имени ключа — ошибка компиляции, а не молчаливо выключенная проверка.
 */
type Enums<R extends readonly string[], O extends readonly string[]> = Partial<
  Record<R[number] | O[number], readonly string[]>
>

/**
 * Строгий guard входа тула на границе (validate at boundaries) — один на все тулы.
 * Хост отвергает не-объект, неверный тип, отсутствующий required-ключ и значение
 * вне enum, но лишние ключи пропускает даже при additionalProperties: false —
 * их ловит только этот guard (cast `raw as …` без проверки молча терял лишние
 * ключи или бросал TypeError). Пропускает только объект с разрешёнными
 * строковыми ключами, для ключей с enum — со значением из списка, для ключей
 * из integers — с целым не меньше минимума; отказ — готовый текст ошибки, до
 * стора такой вызов не доходит.
 */
export function parseArgs<
  const R extends readonly string[],
  const O extends readonly string[] = [],
  I extends Record<string, number> = {},
>(
  raw: unknown,
  tool: string,
  // integers: имя ключа → минимум (включительно)
  fields: { required: R; optional?: O; enums?: Enums<R, O>; integers?: I },
): Outcome<Shape<R, O, I>> {
  const fail = (problem: string): Outcome<Shape<R, O, I>> => ({ ok: false, message: `Ошибка: ${problem}` })
  if (!isRecord(raw)) {
    return fail(`${tool} ожидает объект аргументов, получено значение типа ${kindOf(raw)}.`)
  }
  const allowed = [...fields.required, ...(fields.optional ?? []), ...Object.keys(fields.integers ?? {})]
  const extra = Object.keys(raw).filter((key) => !allowed.includes(key))
  if (extra.length > 0) {
    return fail(`${tool} принимает только ${allowed.join(", ")}, лишние ключи: ${extra.join(", ")}.`)
  }
  // hasOwn, а не `in`: остальной обход идёт по своим свойствам (Object.keys /
  // Object.entries), унаследованный ключ не должен считаться переданным.
  const missing = fields.required.filter((key) => !Object.hasOwn(raw, key))
  if (missing.length > 0) {
    return fail(`${tool} требует ${missing.length === 1 ? "ключ" : "ключи"} ${missing.join(", ")}.`)
  }
  for (const [key, value] of Object.entries(raw)) {
    const min = fields.integers?.[key as keyof I]
    if (min !== undefined) {
      // type: integer и minimum хост проверяет по схеме; guard дублирует — по той
      // же причине, что и enum ниже: не зависит от версии хоста.
      if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
        const got = typeof value === "number" ? `«${value}»` : `значение типа ${kindOf(value)}`
        return fail(`${tool} требует в ключе ${key} целое число не меньше ${min}, получено ${got}.`)
      }
      continue
    }
    if (typeof value !== "string") {
      return fail(`${tool} требует строку в ключе ${key}, получено значение типа ${kindOf(value)}.`)
    }
    // enum хост проверяет сам, guard дублирует его тем же списком — дёшево и не
    // зависит от версии хоста: значение вне списка раньше молча читалось как
    // «фильтра нет» (idea_list с status: "foo" отдавал активные).
    // Лишние ключи уже отвергнуты выше, поэтому сужение до keyof Enums корректно.
    const oneOf = fields.enums?.[key as keyof Enums<R, O>]
    if (oneOf !== undefined && !oneOf.includes(value)) {
      return fail(`${tool} требует в ключе ${key} одно из значений: ${oneOf.join(", ")}, получено «${value}».`)
    }
  }
  return { ok: true, value: raw as Shape<R, O, I> }
}
