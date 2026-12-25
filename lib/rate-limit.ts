// lib/rate-limit.ts
// Rate limiter ligero por peticiones / recurso (email, storeId, slug, userId).
// Acotado en memoria (sin fugas) con limpieza automática de ventanas expiradas.

interface Bucket {
    count: number
    resetAt: number
}

const MAX_BUCKETS = 5000

const globalForRateLimit = globalThis as unknown as {
    komyRateLimitStore?: Map<string, Bucket>
}

const store: Map<string, Bucket> =
    globalForRateLimit.komyRateLimitStore ?? (globalForRateLimit.komyRateLimitStore = new Map())

function pruneExpired(now: number) {
    if (store.size < MAX_BUCKETS) return
    for (const [k, bucket] of store.entries()) {
        if (now >= bucket.resetAt) {
            store.delete(k)
        }
    }
    // Si aún supera el límite, expulsar las entradas más antiguas (orden de inserción)
    if (store.size >= MAX_BUCKETS) {
        const overflow = store.size - Math.floor(MAX_BUCKETS * 0.8)
        let removed = 0
        for (const k of store.keys()) {
            store.delete(k)
            removed++
            if (removed >= overflow) break
        }
    }
}

export interface RateLimitResult {
    allowed: boolean
    remaining: number
    retryAfterSec: number
}

/**
 * Consume 1 petición contra la clave lógica indicada (ej: `otp:user@mail.com`, `order:storeId`).
 */
export function checkRateLimit(
    key: string,
    options: { limit: number; windowMs: number }
): RateLimitResult {
    const now = Date.now()
    pruneExpired(now)

    const existing = store.get(key)
    if (!existing || now >= existing.resetAt) {
        store.set(key, { count: 1, resetAt: now + options.windowMs })
        return {
            allowed: true,
            remaining: Math.max(0, options.limit - 1),
            retryAfterSec: 0,
        }
    }

    if (existing.count >= options.limit) {
        return {
            allowed: false,
            remaining: 0,
            retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
        }
    }

    existing.count += 1
    return {
        allowed: true,
        remaining: Math.max(0, options.limit - existing.count),
        retryAfterSec: 0,
    }
}

export function clearRateLimit(key: string): void {
    store.delete(key)
}
