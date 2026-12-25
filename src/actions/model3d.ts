'use server'

import { prisma } from '@/lib/prisma'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/utils/supabase/server'
import { getSubscriptionInfo } from '@/lib/subscription'
import { validateImageFile } from '@/lib/security'
import { checkRateLimit } from '@/lib/rate-limit'
import {
    createImageToModel,
    createMultiviewToModel,
    getTask,
    downloadFile,
} from '@/lib/tripo'

const BUCKET = 'models-3d'
const MAX_PHOTOS = 3
const MAX_PHOTO_BYTES = 8 * 1024 * 1024
const PHOTO_EXTS = ['jpg', 'png', 'webp'] as const

export type Model3DResult = { ok: true } | { ok: false; error: string }

function productSrcPaths(storeId: string, productId: string): string[] {
    return [1, 2, 3].flatMap((n) =>
        PHOTO_EXTS.map((ext) => `${storeId}/${productId}/src-${n}.${ext}`),
    )
}

export type Model3DPollResult =
    | { status: 'NONE' }
    | { status: 'PROCESSING'; progress: number }
    | { status: 'SUCCEEDED'; modelUrl: string; thumbUrl: string | null }
    | { status: 'FAILED'; error: string }

async function authProduct(productId: string, options?: { requirePro?: boolean }) {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const product = await prisma.product.findFirst({
        where: { id: productId, category: { store: { userId: user.id } } },
        include: { category: { include: { store: { include: { plan: true } } } } },
    })
    if (!product) throw new Error('No autorizado')

    const sub = getSubscriptionInfo(product.category.store)
    if (sub.isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada.')
    }
    if (options?.requirePro && !sub.canAccessPro) {
        throw new Error('La generación de modelos 3D requiere el Plan Pro activo.')
    }

    return { product, supabase, storeId: product.category.storeId }
}

async function uploadToBucket(
    supabase: Awaited<ReturnType<typeof createClient>>,
    path: string,
    data: Blob | Buffer,
    contentType: string,
): Promise<string> {
    const { error } = await supabase.storage.from(BUCKET).upload(path, data, {
        contentType,
        upsert: true,
    })
    if (error) {
        console.error('[model3d] Error subiendo archivo:', error)
        throw new Error('No se pudo subir el archivo al almacenamiento.')
    }
    const { data: publicUrl } = supabase.storage.from(BUCKET).getPublicUrl(path)
    return publicUrl.publicUrl
}

export async function startModel3D(productId: string, formData: FormData): Promise<Model3DResult> {
    try {
        const { product, supabase, storeId } = await authProduct(productId, { requirePro: true })

        // Evitar doble consumo de API paga mientras ya existe una generación en curso
        if (product.model3dStatus === 'PROCESSING') {
            return { ok: false, error: 'Este producto ya tiene una conversión 3D en proceso.' }
        }

        // Rate limit por negocio para prevenir drenaje de saldo de la API de Tripo 3D
        const rl = checkRateLimit(`model3d:${storeId}`, {
            limit: 5,
            windowMs: 60 * 60 * 1000, // máximo 5 generaciones por hora por tienda
        })
        if (!rl.allowed) {
            return {
                ok: false,
                error: 'Alcanzaste el límite temporal de generaciones 3D. Intenta más tarde.',
            }
        }

        const photos = formData.getAll('photos').filter(
            (f): f is File => f instanceof File && f.size > 0,
        )

        let sourceUrls: string[]

        if (photos.length > 0) {
            if (photos.length > MAX_PHOTOS) {
                return { ok: false, error: `Máximo ${MAX_PHOTOS} fotos` }
            }

            // Validar magic bytes y tamaño real de cada foto antes de subir
            const validatedPhotos = []
            for (const photo of photos) {
                const check = await validateImageFile(photo, { maxBytes: MAX_PHOTO_BYTES })
                if (!check.ok) {
                    return { ok: false, error: check.error }
                }
                validatedPhotos.push(check)
            }

            await supabase.storage.from(BUCKET).remove(productSrcPaths(storeId, productId))

            sourceUrls = []
            for (let i = 0; i < validatedPhotos.length; i++) {
                const validated = validatedPhotos[i]
                const path = `${storeId}/${productId}/src-${i + 1}.${validated.ext}`
                sourceUrls.push(await uploadToBucket(supabase, path, validated.buffer, validated.mime))
            }
        } else if (product.model3dSources.length > 0) {
            sourceUrls = product.model3dSources
        } else {
            return { ok: false, error: 'Sube al menos una foto para convertir el producto en 3D.' }
        }

        const taskId =
            sourceUrls.length === 1
                ? await createImageToModel(sourceUrls[0])
                : await createMultiviewToModel(sourceUrls)

        await supabase.storage.from(BUCKET).remove([
            `${storeId}/${productId}/model.glb`,
            `${storeId}/${productId}/preview.png`,
        ])

        await prisma.product.update({
            where: { id: productId },
            data: {
                model3dStatus: 'PROCESSING',
                model3dTaskId: taskId,
                model3dSources: sourceUrls,
                model3dUrl: null,
                model3dThumbUrl: null,
                model3dError: null,
            },
        })

        revalidatePath('/dashboard/products')
        return { ok: true }
    } catch (error) {
        console.error('[model3d] startModel3D error:', error)
        const safe =
            error instanceof Error &&
            (error.message.includes('Plan Pro') ||
                error.message.includes('suscripción') ||
                error.message === 'No autenticado' ||
                error.message === 'No autorizado')
                ? error.message
                : 'No se pudo iniciar la conversión 3D. Intenta nuevamente.'
        return { ok: false, error: safe }
    }
}

export async function pollModel3D(productId: string): Promise<Model3DPollResult> {
    try {
        const { product, supabase, storeId } = await authProduct(productId, { requirePro: true })

        if (!product.model3dStatus) return { status: 'NONE' }
        if (product.model3dStatus === 'SUCCEEDED' && product.model3dUrl) {
            return { status: 'SUCCEEDED', modelUrl: product.model3dUrl, thumbUrl: product.model3dThumbUrl }
        }
        if (product.model3dStatus === 'FAILED') {
            return { status: 'FAILED', error: product.model3dError || 'La conversión falló' }
        }
        if (!product.model3dTaskId) return { status: 'NONE' }

        let task
        try {
            task = await getTask(product.model3dTaskId)
        } catch (error) {
            const message = error instanceof Error ? error.message : ''
            if (message.startsWith('Error de la API de Tripo')) {
                const publicErr = 'El servicio de generación 3D reportó un error. Intenta nuevamente.'
                await prisma.product.update({
                    where: { id: productId },
                    data: { model3dStatus: 'FAILED', model3dError: publicErr },
                })
                revalidatePath('/dashboard/products')
                return { status: 'FAILED', error: publicErr }
            }
            return { status: 'PROCESSING', progress: 0 }
        }

        if (task.status === 'queued') return { status: 'PROCESSING', progress: 0 }
        if (task.status === 'running') {
            return { status: 'PROCESSING', progress: task.progress ?? 0 }
        }

        if (task.status === 'success') {
            const modelUrl = task.output?.model_url
            if (!modelUrl) {
                const error = 'No se recibió el archivo del modelo 3D generado.'
                await prisma.product.update({
                    where: { id: productId },
                    data: { model3dStatus: 'FAILED', model3dError: error },
                })
                revalidatePath('/dashboard/products')
                return { status: 'FAILED', error }
            }

            const glb = await downloadFile(modelUrl)
            const savedModelUrl = await uploadToBucket(
                supabase,
                `${storeId}/${productId}/model.glb`,
                new Blob([glb], { type: 'model/gltf-binary' }),
                'model/gltf-binary',
            )

            let savedThumbUrl: string | null = null
            const previewUrl = task.output?.rendered_image_url
            if (previewUrl) {
                try {
                    const preview = await downloadFile(previewUrl)
                    savedThumbUrl = await uploadToBucket(
                        supabase,
                        `${storeId}/${productId}/preview.png`,
                        new Blob([preview], { type: 'image/png' }),
                        'image/png',
                    )
                } catch {
                    savedThumbUrl = null
                }
            }

            await prisma.product.update({
                where: { id: productId },
                data: {
                    model3dStatus: 'SUCCEEDED',
                    model3dUrl: savedModelUrl,
                    model3dThumbUrl: savedThumbUrl,
                    model3dError: null,
                },
            })
            revalidatePath('/dashboard/products')
            return { status: 'SUCCEEDED', modelUrl: savedModelUrl, thumbUrl: savedThumbUrl }
        }

        const errorByStatus: Record<string, string> = {
            failed: 'No se pudo generar el modelo 3D',
            banned: 'La imagen fue rechazada por la política de contenido',
            expired: 'La tarea expiró',
            cancelled: 'La tarea fue cancelada',
            unknown: 'No se pudo determinar el estado de la tarea',
        }
        const error = errorByStatus[task.status] || 'La generación del modelo 3D no pudo completarse'
        await prisma.product.update({
            where: { id: productId },
            data: { model3dStatus: 'FAILED', model3dError: error },
        })
        revalidatePath('/dashboard/products')
        return { status: 'FAILED', error }
    } catch (error) {
        if (error instanceof Error && (error.message === 'No autenticado' || error.message === 'No autorizado')) {
            throw error
        }
        return { status: 'PROCESSING', progress: 0 }
    }
}

export async function deleteModel3D(productId: string): Promise<Model3DResult> {
    try {
        const { supabase, storeId } = await authProduct(productId)

        await supabase.storage.from(BUCKET).remove([
            ...productSrcPaths(storeId, productId),
            `${storeId}/${productId}/model.glb`,
            `${storeId}/${productId}/preview.png`,
        ])

        await prisma.product.update({
            where: { id: productId },
            data: {
                model3dStatus: null,
                model3dTaskId: null,
                model3dUrl: null,
                model3dThumbUrl: null,
                model3dError: null,
                model3dSources: [],
            },
        })

        revalidatePath('/dashboard/products')
        return { ok: true }
    } catch (error) {
        console.error('[model3d] deleteModel3D error:', error)
        return { ok: false, error: 'No se pudo eliminar el modelo 3D.' }
    }
}
