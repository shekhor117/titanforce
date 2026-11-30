import "server-only"

import { NextResponse } from "next/server"

const IMAGE_CACHE_CONTROL = "public, max-age=240, s-maxage=240, stale-while-revalidate=60"

export async function serveCachedImage(signedUrl: string) {
  try {
    const upstream = await fetch(signedUrl, { cache: "no-store" })
    const contentType = upstream.headers.get("content-type")

    if (!upstream.ok || !contentType?.toLowerCase().startsWith("image/")) {
      return NextResponse.json({ error: "Image unavailable" }, { status: 502 })
    }

    const headers = new Headers({
      "Cache-Control": IMAGE_CACHE_CONTROL,
      "Content-Type": contentType,
    })
    const contentLength = upstream.headers.get("content-length")
    if (contentLength) headers.set("Content-Length", contentLength)

    return new NextResponse(upstream.body, { headers })
  } catch {
    return NextResponse.json({ error: "Image unavailable" }, { status: 502 })
  }
}
