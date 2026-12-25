// lib/subscription-server.ts
// Helpers internos de suscripción y autorización SOLO-SERVIDOR.
// NO usa `'use server'` para evitar exponer funciones auxiliares como endpoints públicos.

import { prisma } from '@/lib/prisma'
import { createClient } from '@/utils/supabase/server'
import { revalidatePath } from 'next/cache'
import { revalidateMenu } from '@/lib/menu'
import { getSubscriptionInfo, type PlanType, type SubscriptionInfo } from '@/lib/subscription'

export type ProFeature =
    | 'customization'
    | 'mesas'
    | 'pedidos'
    | 'waiters'
    | 'table_orders'
    | 'model3d'

export interface StoreAccessOptions {
    /** Si es true, permite la acción incluso si la suscripción está vencida (ej. pantallas de pago). */
    allowBlocked?: boolean
    /** Exige que la tienda tenga acceso activo a una funcionalidad del Plan Pro. */
    requireProFeature?: ProFeature
}

/**
 * Verifica sesión autenticada de Supabase + propiedad del Store + estado de suscripción / plan.
 */
export async function requireStoreAccess(storeId: string, options?: StoreAccessOptions) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
        throw new Error('No autorizado. Debes iniciar sesión.')
    }

    const store = await prisma.store.findUnique({
        where: { id: storeId },
        include: { plan: true },
    })

    if (!store || store.userId !== user.id) {
        throw new Error('No tienes permisos sobre este negocio.')
    }

    const subscription = getSubscriptionInfo(store)

    if (!options?.allowBlocked && subscription.isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada. Renueva tu plan para continuar.')
    }

    if (options?.requireProFeature && !subscription.canAccessPro) {
        throw new Error('Esta funcionalidad requiere el Plan Pro activo.')
    }

    return { user, store, subscription }
}

/**
 * Verifica que el usuario autenticado es dueño de una tienda (por userId) y valida suscripción.
 */
export async function requireUserStoreAccess(options?: StoreAccessOptions) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
        throw new Error('No autorizado. Debes iniciar sesión.')
    }

    const store = await prisma.store.findUnique({
        where: { userId: user.id },
        include: { plan: true },
    })

    if (!store) {
        throw new Error('No se encontró un negocio asociado a tu cuenta.')
    }

    const subscription = getSubscriptionInfo(store)

    if (!options?.allowBlocked && subscription.isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada. Renueva tu plan para continuar.')
    }

    if (options?.requireProFeature && !subscription.canAccessPro) {
        throw new Error('Esta funcionalidad requiere el Plan Pro activo.')
    }

    return { user, store, subscription }
}

/**
 * Valida acceso a una tienda a partir de su storeId sin sesión de dueño (ej. pedidos públicos o meseros).
 */
export function assertStoreSubscriptionForPublic(
    store: Parameters<typeof getSubscriptionInfo>[0],
    options?: { requirePro?: boolean }
): { ok: true; subscription: SubscriptionInfo } | { ok: false; error: string } {
    const subscription = getSubscriptionInfo(store)
    if (subscription.isBlocked) {
        return { ok: false, error: 'Este negocio no está recibiendo pedidos en este momento.' }
    }
    if (options?.requirePro && !subscription.canAccessPro) {
        return { ok: false, error: 'Esta función no está habilitada para este negocio.' }
    }
    return { ok: true, subscription }
}

/**
 * Resuelve el registro de la tabla Plan solo para códigos válidos ('BASIC' | 'PRO').
 */
export async function getPlanByCode(code: PlanType) {
    if (code !== 'BASIC' && code !== 'PRO') {
        throw new Error('Código de plan no válido.')
    }

    const plan = await prisma.plan.findUnique({
        where: { code },
    })

    if (!plan) {
        return await prisma.plan.create({
            data: {
                code,
                name: code === 'PRO' ? 'Plan Pro' : 'Plan Básico',
                price: code === 'PRO' ? 20.0 : 15.0,
                durationDays: 30,
                trialDays: 15,
                currency: 'USD',
                isActive: true,
            },
        })
    }

    return plan
}

/**
 * Revalida las rutas afectadas por cambios de suscripción de una tienda específica.
 */
export function revalidateAllSubscriptionRoutes(slug?: string) {
    revalidatePath('/dashboard')
    revalidatePath('/dashboard/settings')
    revalidatePath('/dashboard/customization')
    revalidatePath('/dashboard/mesas')
    revalidatePath('/dashboard/pedidos')
    revalidatePath('/dashboard/products')
    if (slug) {
        revalidateMenu(slug)
    }
}
