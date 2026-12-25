const TRIPO_BASE_URL = 'https://openapi.tripo3d.ai/v3'
const TRIPO_MODEL_VERSION = 'v3.1-20260211'

export type TripoTaskStatus =
    | 'queued'
    | 'running'
    | 'success'
    | 'failed'
    | 'banned'
    | 'expired'
    | 'cancelled'
    | 'unknown'

export interface TripoTask {
    task_id: string
    type: string
    status: TripoTaskStatus
    progress?: number
    output?: {
        model_url?: string
        rendered_image_url?: string
    }
}

interface TripoResponse<T> {
    code: number
    message?: string
    data: T
}

function getApiKey(): string {
    const key = process.env.TRIPO_API_KEY
    if (!key) throw new Error('Falta la variable de entorno TRIPO_API_KEY')
    return key
}

async function tripoRequest<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${TRIPO_BASE_URL}${path}`, {
        ...init,
        headers: {
            Authorization: `Bearer ${getApiKey()}`,
            ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
            ...init?.headers,
        },
        cache: 'no-store',
    })

    let body: TripoResponse<T> | null = null
    try {
        body = await res.json()
    } catch {
        // respuesta sin JSON
    }

    if (!res.ok || !body || body.code !== 0) {
        const detail = body?.message || `HTTP ${res.status}`
        throw new Error(`Error de la API de Tripo: ${detail}`)
    }

    return body.data
}

export async function createImageToModel(imageUrl: string): Promise<string> {
    const data = await tripoRequest<{ task_id: string }>('/generation/image-to-model', {
        method: 'POST',
        body: JSON.stringify({
            input: imageUrl,
            model: TRIPO_MODEL_VERSION,
            texture: true,
            pbr: true,
            face_limit: 50000,
        }),
    })
    return data.task_id
}

export async function createMultiviewToModel(imageUrls: string[]): Promise<string> {
    const views: Array<Record<string, string>> = [
        { front: imageUrls[0] },
        { back: imageUrls[1] },
    ]
    if (imageUrls[2]) views.push({ right: imageUrls[2] })

    const data = await tripoRequest<{ task_id: string }>('/generation/multiview-to-model', {
        method: 'POST',
        body: JSON.stringify({
            inputs: views,
            model: TRIPO_MODEL_VERSION,
            texture: true,
            pbr: true,
            face_limit: 50000,
        }),
    })
    return data.task_id
}

const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024 // 100 MB (coincide con el límite del bucket models-3d)

export async function getTask(taskId: string): Promise<TripoTask> {
    if (!/^[a-zA-Z0-9_\-]{4,128}$/.test(taskId)) {
        throw new Error('Identificador de tarea inválido')
    }
    return tripoRequest<TripoTask>(`/tasks/${encodeURIComponent(taskId)}`)
}

export async function downloadFile(url: string): Promise<ArrayBuffer> {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        throw new Error('URL de descarga inválida')
    }
    if (parsed.protocol !== 'https:') {
        throw new Error('Solo se permiten descargas HTTPS')
    }
    // Bloquear hosts locales / privados (defensa SSRF)
    const host = parsed.hostname.toLowerCase()
    if (
        host === 'localhost' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?)/.test(host)
    ) {
        throw new Error('Host de descarga no permitido')
    }

    const res = await fetch(parsed.toString(), { cache: 'no-store' })
    if (!res.ok) throw new Error(`No se pudo descargar el archivo (HTTP ${res.status})`)

    const contentLength = Number(res.headers.get('content-length') || 0)
    if (contentLength > MAX_DOWNLOAD_BYTES) {
        throw new Error('El archivo descargado excede el tamaño máximo permitido')
    }

    const buf = await res.arrayBuffer()
    if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
        throw new Error('El archivo descargado excede el tamaño máximo permitido')
    }
    return buf
}
