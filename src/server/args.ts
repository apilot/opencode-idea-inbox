import type { Outcome } from "./mission.js"

/** Форма проверенного входа: обязательные ключи всегда на месте, значения — строки. */
type Shape<R extends readonly string[], O extends readonly string[]> = Record<R[number], string> &
  Partial<Record<O[number], string>>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Имя типа значения для текста ошибки: null, array, string, number… */
const kindOf = (value: unknown): string => (Array.isArray(value) ? "array" : value === null ? "null" : typeof value)

/**
 * Строгий guard входа тула на границе (validate at boundaries) — один на все тулы.
 * Хост не всегда отвергает чужие ключи (additionalProperties: false) и не
 * гарантирует объект: cast `raw as …` без проверки молча терял лишние ключи или
 * бросал TypeError. Пропускает только объект с разрешёнными строковыми ключами;
 * отказ — готовый текст ошибки, до стора такой вызов не доходит.
 */
export function parseArgs<const R extends readonly string[], const O extends readonly string[] = []>(
  raw: unknown,
  tool: string,
  fields: { required: R; optional?: O },
): Outcome<Shape<R, O>> {
  const fail = (problem: string): Outcome<Shape<R, O>> => ({ ok: false, message: `Ошибка: ${problem}` })
  if (!isRecord(raw)) {
    return fail(`${tool} ожидает объект аргументов, получено значение типа ${kindOf(raw)}.`)
  }
  const allowed = [...fields.required, ...(fields.optional ?? [])]
  const extra = Object.keys(raw).filter((key) => !allowed.includes(key))
  if (extra.length > 0) {
    return fail(`${tool} принимает только ${allowed.join(", ")}, лишние ключи: ${extra.join(", ")}.`)
  }
  const missing = fields.required.filter((key) => !(key in raw))
  if (missing.length > 0) {
    return fail(`${tool} требует ${missing.length === 1 ? "ключ" : "ключи"} ${missing.join(", ")}.`)
  }
  const bad = Object.entries(raw).find(([, value]) => typeof value !== "string")
  if (bad !== undefined) {
    return fail(`${tool} требует строку в ключе ${bad[0]}, получено значение типа ${kindOf(bad[1])}.`)
  }
  return { ok: true, value: raw as Shape<R, O> }
}
