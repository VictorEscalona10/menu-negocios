// src/actions/subscription.ts
'use server'

import crypto from 'crypto'
import { prisma } from '@/lib/prisma'
import { PlanType } from '@/lib/subscription'
import {
    requireStoreAccess,
    getPlanByCode,
    revalidateAllSubscriptionRoutes,
} from '@/lib/subscription-server'
import { getVexpayClient, VEXPAY_ENABLED } from '@/lib/vexpay'
import { resolveSafeOriginFromHeaders } from '@/lib/security'
import { checkRateLimit } from '@/lib/rate-limit'
import { headers } from 'next/headers'

function assertValidPlanCode(code: unknown): PlanType {
    if (code === 'BASIC' || code === 'PRO') return code
    throw new Error('Código de plan no válido.')
}

/**
 * Inicializa la prueba gratuita de 15 días SOLO una única vez por negocio (si nunca usó trial y está activo).
 */
export async function activateFreeTrial(storeId: string, planCode: PlanType) {
    const validPlan = assertValidPlanCode(planCode)
    const { store } = await requireStoreAccess(storeId, { allowBlocked: true })

    if (store.isActive === false) {
        return { success: false, error: 'Tu negocio se encuentra pausado. Contacta a soporte.' }
    }

    if (store.hasUsedTrial) {
        return {
            success: false,
            error: 'Este negocio ya utilizó su período de prueba gratuita.',
        }
    }

    if (store.subscriptionStatus !== 'TRIAL') {
        return {
            success: false,
            error: 'No es posible activar un período de prueba sobre una suscripción existente.',
        }
    }

    const planRecord = await getPlanByCode(validPlan)
    const trialDays = planRecord.trialDays || 15
    const trialEndsAt = new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000)

    await prisma.store.update({
        where: { id: store.id },
        data: {
            planId: planRecord.id,
            subscriptionStatus: 'TRIAL',
            trialEndsAt,
            currentPeriodEnd: null,
            gracePeriodEndsAt: null,
            hasUsedTrial: true,
            subscriptionUpdatedAt: new Date(),
        },
    })

    revalidateAllSubscriptionRoutes(store.slug)
    return { success: true }
}

/**
 * Cambia el plan configurado del negocio.
 * - Durante el período de prueba vigente (`isTrial`) se permite alternar libremente entre BASIC y PRO.
 * - Fuera del trial, solo se permite bajar a BASIC; subir a PRO requiere pago confirmado.
 */
export async function changePlanAction(storeId: string, newPlanCode: PlanType) {
    const validPlan = assertValidPlanCode(newPlanCode)
    const { store, subscription } = await requireStoreAccess(storeId)

    if (validPlan === 'PRO' && subscription.plan !== 'PRO' && !subscription.isTrial) {
        return {
            success: false,
            error: 'Para subir al Plan Pro debes completar el pago de la suscripción.',
        }
    }

    const planRecord = await getPlanByCode(validPlan)

    await prisma.store.update({
        where: { id: store.id },
        data: {
            planId: planRecord.id,
            subscriptionUpdatedAt: new Date(),
        },
    })

    revalidateAllSubscriptionRoutes(store.slug)
    return { success: true, message: `Plan cambiado a ${planRecord.name}` }
}

// ==============================================================================
// PASARELA DE PAGO VEXPAY — Pago en Bolívares (Pago Móvil / C2P)
// ==============================================================================

/**
 * Crea una sesión de checkout en VEXPay y retorna la URL de pago.
 * El monto se envía en USD y VEXPay lo convierte automáticamente a Bs con tasa BCV.
 */
export async function createVexpayCheckout(storeId: string, planCode: PlanType) {
    if (!VEXPAY_ENABLED) {
        return {
            success: false,
            checkoutUrl: null,
            error: 'La pasarela VEXPay está desactivada temporalmente. Los planes se gestionan de forma manual.',
        }
    }

    const validPlan = assertValidPlanCode(planCode)
    const { store } = await requireStoreAccess(storeId, { allowBlocked: true })

    if (store.isActive === false) {
        return {
            success: false,
            checkoutUrl: null,
            error: 'Tu negocio se encuentra pausado manualmente. Contacta a soporte.',
        }
    }

    const rl = checkRateLimit(`vexpay-checkout:${store.id}`, {
        limit: 5,
        windowMs: 10 * 60 * 1000,
    })
    if (!rl.allowed) {
        return {
            success: false,
            checkoutUrl: null,
            error: `Demasiados intentos de pago. Espera ${rl.retryAfterSec} segundos.`,
        }
    }

    const planRecord = await getPlanByCode(validPlan)
    if (!planRecord.isActive) {
        return {
            success: false,
            checkoutUrl: null,
            error: 'El plan seleccionado no está disponible.',
        }
    }

    const headersList = await headers()
    const baseUrl = resolveSafeOriginFromHeaders(headersList)

    // Referencia impredecible con entropía criptográfica
    const nonce = crypto.randomBytes(8).toString('hex')
    const reference = `sub_${store.id}_${validPlan}_${nonce}`

    const vexpay = getVexpayClient()

    let amountBs: number | null = null
    let bcvRate: number | null = null
    try {
        const quote = await vexpay.quotes.retrieve({ usdAmount: planRecord.price })
        if (quote) {
            amountBs = quote.vesAmount
            bcvRate = quote.bcvRate
        }
    } catch (err) {
        console.warn('[VEXPay] No se pudo pre-calcular la tasa BCV:', err)
    }

    const session = await vexpay.checkout.sessions.create({
        amountUsd: planRecord.price,
        description: `Suscripción ${planRecord.name} — ${store.name}`,
        reference,
        successUrl: `${baseUrl}/dashboard/settings/pago?status=success&ref=${encodeURIComponent(reference)}`,
        cancelUrl: `${baseUrl}/dashboard?payment=cancelled`,
        allowedOrigins: [baseUrl],
    })

    const now = new Date()
    const startsAt =
        store.currentPeriodEnd && new Date(store.currentPeriodEnd) > now
            ? new Date(store.currentPeriodEnd)
            : now
    const periodEndsAt = new Date(startsAt.getTime() + planRecord.durationDays * 24 * 60 * 60 * 1000)

    await prisma.subscriptionPayment.create({
        data: {
            storeId: store.id,
            planId: planRecord.id,
            amountUsd: planRecord.price,
            amountBs,
            bcvRate,
            gateway: 'VEXPAY',
            gatewayRef: reference,
            status: 'PENDING',
            periodStartsAt: startsAt,
            periodEndsAt: periodEndsAt,
        },
    })

    return {
        success: true,
        checkoutUrl: session.url,
        sessionId: session.id,
    }
}
