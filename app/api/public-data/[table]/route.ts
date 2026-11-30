import { createClient as createSupabaseClient } from "@supabase/supabase-js"
import { NextRequest, NextResponse } from "next/server"
import { getRedisCache } from "@/lib/redis-cache"

const PUBLIC_TABLES = new Set([
  "players",
  "matches",
  "news_items",
  "partners",
  "media_items",
  "trophies",
])
const IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const SELECT_PATTERN = /^(\*|[a-zA-Z_][a-zA-Z0-9_]*(\s*,\s*[a-zA-Z_][a-zA-Z0-9_]*)*)$/
const SHARED_CACHE_CONTROL = "public, max-age=0, s-maxage=10, stale-while-revalidate=30"
const REDIS_TTL_SECONDS = 30
const REDIS_OPERATION_TIMEOUT_MS = 800
const REDIS_BACKOFF_MS = 15_000
let redisUnavailableUntil = 0

function withTimeout<T>(operation: Promise<T>, milliseconds: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Redis request timed out")), milliseconds)
    operation.then(
      (value) => {
        clearTimeout(timeout)
        resolve(value)
      },
      (error) => {
        clearTimeout(timeout)
        reject(error)
      },
    )
  })
}

type PublicQueryOptions = {
  select?: string
  filter?: { key: string; value: string | number | boolean | null }
  order?: { key: string; ascending?: boolean }
  limit?: number
}

function parseOptions(value: string | null): PublicQueryOptions | null {
  if (!value) return {}
  if (value.length > 2048) return null

  try {
    const parsed = JSON.parse(value)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    if (Object.keys(parsed).some((key) => !["select", "filter", "order", "limit"].includes(key))) return null

    if (parsed.select !== undefined && (typeof parsed.select !== "string" || !SELECT_PATTERN.test(parsed.select))) {
      return null
    }

    if (parsed.filter !== undefined) {
      const filter = parsed.filter
      if (
        !filter ||
        typeof filter !== "object" ||
        !IDENTIFIER_PATTERN.test(filter.key) ||
        !["string", "number", "boolean"].includes(typeof filter.value) && filter.value !== null
      ) {
        return null
      }
    }

    if (parsed.order !== undefined) {
      const order = parsed.order
      if (
        !order ||
        typeof order !== "object" ||
        !IDENTIFIER_PATTERN.test(order.key) ||
        (order.ascending !== undefined && typeof order.ascending !== "boolean")
      ) {
        return null
      }
    }

    if (parsed.limit !== undefined && (!Number.isInteger(parsed.limit) || parsed.limit < 1 || parsed.limit > 1000)) {
      return null
    }

    return parsed as PublicQueryOptions
  } catch {
    return null
  }
}

function applyOptions(rows: Record<string, unknown>[], options: PublicQueryOptions) {
  let result = rows

  if (options.filter) {
    result = result.filter((row) => row[options.filter!.key] === options.filter!.value)
  }

  if (options.order) {
    const { key, ascending = true } = options.order
    result = [...result].sort((left, right) => {
      const a = left[key]
      const b = right[key]
      const comparison =
        typeof a === "number" && typeof b === "number"
          ? a - b
          : String(a ?? "").localeCompare(String(b ?? ""))
      return comparison * (ascending ? 1 : -1)
    })
  }

  if (options.limit) result = result.slice(0, options.limit)
  if (options.select && options.select !== "*") {
    const fields = options.select.split(",").map((field) => field.trim())
    result = result.map((row) => Object.fromEntries(fields.map((field) => [field, row[field]])))
  }

  return result
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ table: string }> },
) {
  const { table } = await context.params
  if (!PUBLIC_TABLES.has(table)) {
    return NextResponse.json({ error: "Public data table not found" }, { status: 404 })
  }

  const options = parseOptions(request.nextUrl.searchParams.get("options"))
  if (!options) return NextResponse.json({ error: "Invalid query options" }, { status: 400 })

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL
  const supabaseKey =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
    process.env.SUPABASE_ANON_KEY ??
    process.env.SUPABASE_PUBLISHABLE_KEY

  if (!supabaseUrl || !supabaseKey) {
    return NextResponse.json({ error: "Public data is unavailable" }, { status: 503 })
  }

  const supabase = createSupabaseClient(supabaseUrl, supabaseKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const redis = getRedisCache()
  const key = `public-data:v1:${table}`
  let rows: Record<string, unknown>[] | null = null
  let redisAvailable = Boolean(redis) && Date.now() >= redisUnavailableUntil
  let cacheStatus = redisAvailable ? "MISS" : "BYPASS"

  if (redisAvailable && redis) {
    try {
      const cached = await withTimeout(redis.get<Record<string, unknown>[]>(key), REDIS_OPERATION_TIMEOUT_MS)
      if (Array.isArray(cached)) {
        rows = cached
        cacheStatus = "HIT"
      }
    } catch {
      redisAvailable = false
      redisUnavailableUntil = Date.now() + REDIS_BACKOFF_MS
      cacheStatus = "BYPASS"
    }
  }

  if (!rows) {
    const { data, error } = await supabase.from(table).select("*")
    if (error) {
      console.error("[v0] Public data query failed:", table, error.code)
      return NextResponse.json({ error: "Public data is unavailable" }, { status: 503 })
    }

    rows = (data ?? []) as Record<string, unknown>[]
    if (redisAvailable && redis) {
      try {
        await withTimeout(redis.set(key, rows, { ex: REDIS_TTL_SECONDS }), REDIS_OPERATION_TIMEOUT_MS)
      } catch {
        redisUnavailableUntil = Date.now() + REDIS_BACKOFF_MS
        cacheStatus = "BYPASS"
      }
    }
  }

  return NextResponse.json(applyOptions(rows, options), {
    headers: {
      "Cache-Control": SHARED_CACHE_CONTROL,
      "X-Redis-Cache": cacheStatus,
    },
  })
}
