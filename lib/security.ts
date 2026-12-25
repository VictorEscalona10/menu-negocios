// lib/security.ts
// Helpers compartidos de sanitización, validación de URLs/colores/fuentes y magic bytes de archivos.

const ALLOWED_FONT_RE = /^[a-zA-Z0-9\s\-]{1,50}$/
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const RGB_COLOR_RE = /^rgba?\(\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)\s*,\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)\s*,\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i
const SAFE_HANDLE_RE = /^@?[a-zA-Z0-9._\-]{1,60}$/

export const RESERVED_STORE_SLUGS = new Set([
    'api',
    'admin',
    'auth',
    'dashboard',
    'forgot-password',
    'login',
    'menu',
    'mesero',
    'onboarding',
    'privacidad',
    'register',
    'reset-password',
    'terminos',
    'www',
    'static',
    '_next',
])

/**
 * Valida y normaliza una URL estrictamente HTTP(S).
 * Bloquea `javascript:`, `data:`, `vbscript:` y cualquier esquema no HTTP(S).
 */
export function sanitizeHttpUrl(raw?: string | null): string | null {
    const trimmed = (raw || '').trim()
    if (!trimmed) return null
    if (trimmed.length > 2048) return null
    try {
        const parsed = new URL(trimmed)
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return null
        }
        return parsed.toString()
    } catch {
        return null
    }
}

/**
 * Valida URL o @handle de red social (Instagram, TikTok, Google Maps, Custom).
 * Para `custom` o `maps` exige URL HTTP(S) estricta.
 */
export function sanitizeSocialLink(
    raw: string | null | undefined,
    kind: 'instagram' | 'tiktok' | 'maps' | 'whatsapp' | 'custom'
): string | null {
    const trimmed = (raw || '').trim()
    if (!trimmed) return null
    if (trimmed.length > 500) return null

    if (kind === 'whatsapp') {
        const digits = trimmed.replace(/\D/g, '')
        return digits.length >= 7 && digits.length <= 16 ? digits : null
    }

    if (kind === 'maps' || kind === 'custom') {
        return sanitizeHttpUrl(trimmed)
    }

    // Instagram / TikTok: aceptar URL HTTP(S) o handle seguro
    if (/^https?:\/\//i.test(trimmed)) {
        return sanitizeHttpUrl(trimmed)
    }
    if (SAFE_HANDLE_RE.test(trimmed)) {
        return trimmed
    }
    return null
}

/**
 * Sanitiza el nombre de una fuente de Google Fonts contra inyección CSS/HTML.
 */
export function sanitizeFontName(raw: string | null | undefined, fallback = 'Manrope'): string {
    const cleaned = (raw || '').trim().replace(/[^a-zA-Z0-9\s\-]/g, '').slice(0, 50).trim()
    if (!cleaned || !ALLOWED_FONT_RE.test(cleaned)) return fallback
    return cleaned
}

/**
 * Valida un color CSS estricto (#hex o rgb/rgba numérico).
 */
export function sanitizeCssColor(raw: string | null | undefined, fallback: string): string {
    const trimmed = (raw || '').trim()
    if (HEX_COLOR_RE.test(trimmed) || RGB_COLOR_RE.test(trimmed)) {
        return trimmed
    }
    return fallback
}

/**
 * Normaliza números de teléfono/WhatsApp a solo dígitos.
 */
export function sanitizeDigits(raw: string | null | undefined, maxLen = 16): string {
    return (raw || '').replace(/\D/g, '').slice(0, maxLen)
}

/**
 * Resuelve el origen de la app sin confiar ciegamente en cabeceras `Host` arbitrarias.
 */
export function resolveSafeOriginFromHeaders(headersList: Headers): string {
    const envUrl = process.env.NEXT_PUBLIC_URL?.trim().replace(/\/+$/, '')
    if (envUrl) {
        const safe = sanitizeHttpUrl(envUrl)
        if (safe) return safe.replace(/\/+$/, '')
    }

    const vercelUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim() || process.env.VERCEL_URL?.trim()
    if (vercelUrl && /^[a-zA-Z0-9.-]+$/.test(vercelUrl)) {
        return `https://${vercelUrl}`
    }

    const rawHost = (headersList.get('host') ?? 'localhost:3000').trim()
    // Solo permitir hostnames sintácticamente válidos (sin espacios, rutas ni credenciales)
    if (!/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(rawHost)) {
        return 'http://localhost:3000'
    }

    const isLocal = rawHost.startsWith('localhost') || rawHost.startsWith('127.0.0.1')
    const rawProto = (headersList.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase()
    const proto = isLocal ? 'http' : rawProto === 'http' ? 'http' : 'https'
    return `${proto}://${rawHost}`
}

export type ValidatedImageResult =
    | { ok: true; ext: 'jpg' | 'png' | 'webp' | 'gif'; mime: string; buffer: Buffer }
    | { ok: false; error: string }

/**
 * Valida una imagen por tamaño, MIME permitido y **magic bytes reales** del binario.
 * Nunca confía en la extensión del nombre del archivo subido por el cliente.
 */
export async function validateImageFile(
    file: File,
    options?: { maxBytes?: number; allowGif?: boolean }
): Promise<ValidatedImageResult> {
    const maxBytes = options?.maxBytes ?? 2 * 1024 * 1024
    const allowGif = options?.allowGif ?? false

    if (!file || file.size <= 0) {
        return { ok: false, error: 'Archivo vacío o inválido.' }
    }
    if (file.size > maxBytes) {
        const mb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10
        return { ok: false, error: `La imagen excede el tamaño máximo permitido (${mb}MB).` }
    }

    const buf = Buffer.from(await file.arrayBuffer())
    if (buf.length < 12) {
        return { ok: false, error: 'Archivo de imagen corrupto o demasiado pequeño.' }
    }

    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        return { ok: true, ext: 'jpg', mime: 'image/jpeg', buffer: buf }
    }

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
    ) {
        return { ok: true, ext: 'png', mime: 'image/png', buffer: buf }
    }

    // WEBP: "RIFF" .... "WEBP"
    if (
        buf[0] === 0x52 &&
        buf[1] === 0x49 &&
        buf[2] === 0x46 &&
        buf[3] === 0x46 &&
        buf[8] === 0x57 &&
        buf[9] === 0x45 &&
        buf[10] === 0x42 &&
        buf[11] === 0x50
    ) {
        return { ok: true, ext: 'webp', mime: 'image/webp', buffer: buf }
    }

    // GIF: "GIF87a" o "GIF89a"
    if (
        allowGif &&
        buf[0] === 0x47 &&
        buf[1] === 0x49 &&
        buf[2] === 0x46 &&
        buf[3] === 0x38 &&
        (buf[4] === 0x37 || buf[4] === 0x39) &&
        buf[5] === 0x61
    ) {
        return { ok: true, ext: 'gif', mime: 'image/gif', buffer: buf }
    }

    const allowedText = allowGif ? 'JPEG, PNG, WEBP o GIF' : 'JPEG, PNG o WEBP'
    return {
        ok: false,
        error: `Formato de imagen no válido. Solo se permiten archivos ${allowedText} válidos.`,
    }
}
