import "server-only"

import { Redis } from "@upstash/redis"

let redisClient: Redis | null | undefined

export function getRedisCache(): Redis | null {
  if (redisClient !== undefined) return redisClient

  const url = process.env.KV_REST_API_URL
  const token = process.env.KV_REST_API_TOKEN
  redisClient = url && token ? new Redis({ url, token }) : null

  return redisClient
}
