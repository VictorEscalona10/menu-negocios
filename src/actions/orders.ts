// src/actions/orders.ts
'use server'

import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { getSessionWaiter } from '@/lib/waiterAuth'
import { createClient } from '@/utils/supabase/server'
import { getSubscriptionInfo } from '@/lib/subscription'
import { assertStoreSubscriptionForPublic } from '@/lib/subscription-server'
import { checkRateLimit } from '@/lib/rate-limit'

export type OrderSource = 'whatsapp' | 'table' | 'waiter'

export interface CreateOrderPayload {
    storeId: string
    customerName?: string // Opcional en modos mesa/mesero (docs/DESIGN.md §13.2)
    customerCedula?: string
    items: Array<{
        productId: string
        name?: string
        quantity: number
        price?: number
        notes?: string
        selectedOptionIds?: string[]
        selectedOptions?: Array<{ id?: string; name: string; price: number }>
    }>
    total?: number
    deliveryType?: 'delivery' | 'pickup' | 'dinein' | string
    deliveryZoneId?: string | null
    notes?: string
    // --- Sistema de Tres Menús ---
    tableToken?: string // ?mesa=<qrToken>. Se resuelve TODO en el servidor
    source?: OrderSource // default 'whatsapp'
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const orderItemSchema = z.object({
    productId: z.string().uuid('Producto inválido'),
    quantity: z.number().int().min(1, 'Cantidad mínima 1').max(99, 'Cantidad máxima 99'),
    notes: z.string().trim().max(250).optional(),
    selectedOptionIds: z.array(z.string().min(1).max(64)).max(30).optional(),
    selectedOptions: z
        .array(
            z.object({
                id: z.string().min(1).max(64).optional(),
                name: z.string().max(100),
                price: z.number(),
            })
        )
        .max(30)
        .optional(),
})

const createOrderSchema = z.object({
    storeId: z.string().uuid('Negocio inválido'),
    customerName: z.string().trim().max(100).optional(),
    customerCedula: z.string().trim().max(30).optional(),
    items: z.array(orderItemSchema).min(1, 'El carrito está vacío').max(50, 'Máximo 50 ítems por pedido'),
    deliveryType: z.enum(['delivery', 'pickup', 'dinein']).optional(),
    deliveryZoneId: z.string().uuid().nullable().optional(),
    notes: z.string().trim().max(500).optional(),
    tableToken: z.string().trim().min(8).max(128).optional(),
    source: z.enum(['whatsapp', 'table', 'waiter']).default('whatsapp'),
})

export async function createPublicOrder(payload: CreateOrderPayload) {
    try {
        const parsed = createOrderSchema.safeParse({
            ...payload,
            deliveryType:
                payload.deliveryType === 'delivery' ||
                payload.deliveryType === 'pickup' ||
                payload.deliveryType === 'dinein'
                    ? payload.deliveryType
                    : undefined,
            deliveryZoneId: payload.deliveryZoneId || null,
            tableToken: payload.tableToken?.trim() || undefined,
            source: payload.source ?? 'whatsapp',
        })

        if (!parsed.success) {
            return {
                success: false,
                error: parsed.error.issues[0]?.message || 'Datos incompletos para crear el pedido',
            }
        }

        const {
            storeId,
            customerName,
            customerCedula,
            items,
            deliveryType,
            deliveryZoneId,
            notes,
            tableToken,
            source,
        } = parsed.data

        // Rate limiting por tienda y por mesa para proteger cocina y Realtime contra spam
        const storeRl = checkRateLimit(`order:store:${storeId}`, {
            limit: 40,
            windowMs: 60 * 1000,
        })
        if (!storeRl.allowed) {
            return {
                success: false,
                error: 'Demasiados pedidos en este momento. Intenta de nuevo en unos segundos.',
            }
        }
        if (tableToken) {
            const tableRl = checkRateLimit(`order:table:${tableToken}`, {
                limit: 8,
                windowMs: 5 * 60 * 1000,
            })
            if (!tableRl.allowed) {
                return {
                    success: false,
                    error: 'Has enviado varios pedidos seguidos desde esta mesa. Espera un momento.',
                }
            }
        }

        if (source === 'whatsapp' && (!customerName || customerName.length < 2)) {
            return { success: false, error: 'Faltan datos del cliente' }
        }

        // 1. Buscar el Store con su Plan y validar estado de suscripción / PRO
        const store = await prisma.store.findUnique({
            where: { id: storeId },
            include: { plan: true },
        })

        if (!store || !store.userId) {
            return { success: false, error: 'Restaurante no encontrado' }
        }

        const access = assertStoreSubscriptionForPublic(store, {
            requirePro: source === 'table' || source === 'waiter',
        })
        if (!access.ok) {
            return { success: false, error: access.error }
        }

        // 2. Resolver mesa y mesero EN EL SERVIDOR
        let tableNumber: string | null = null
        let waiterName: string | null = null
        let waiterId: string | null = null

        if (tableToken) {
            const table = await prisma.table.findFirst({
                where: { qrToken: tableToken, storeId: store.id, isActive: true },
                select: { id: true, number: true, waiterId: true },
            })
            if (!table) {
                return { success: false, error: 'Código de mesa no válido' }
            }
            tableNumber = table.number

            if (source === 'waiter') {
                const session = await getSessionWaiter()
                if (!session || session.storeId !== store.id) {
                    return { success: false, error: 'Tu sesión de mesero expiró. Ingresa tu clave.' }
                }
                if (table.waiterId && table.waiterId !== session.id) {
                    return { success: false, error: 'Esta mesa está asignada a otro mesero' }
                }
                waiterName = session.name
                waiterId = session.id
            }
        } else if (source !== 'whatsapp') {
            return { success: false, error: 'Falta el código de la mesa' }
        }

        // 3. Recalcular precios, nombres, modificadores y total 100% EN EL SERVIDOR desde Prisma
        const productIds = Array.from(new Set(items.map((i) => i.productId)))
        const dbProducts = await prisma.product.findMany({
            where: {
                id: { in: productIds },
                isAvailable: true,
                category: { storeId: store.id, isActive: true },
            },
            include: {
                modifierGroups: {
                    include: {
                        options: {
                            where: { isAvailable: true },
                            select: { id: true, name: true, price: true },
                        },
                    },
                },
            },
        })

        const productMap = new Map(dbProducts.map((p) => [p.id, p]))

        let calculatedSubtotal = 0
        const formattedItems: Array<{
            id?: string
            productId?: string
            name: string
            quantity: number
            price: number
            notes?: string
        }> = []

        for (const reqItem of items) {
            const dbProduct = productMap.get(reqItem.productId)
            if (!dbProduct) {
                return {
                    success: false,
                    error: 'Uno o más productos del carrito ya no están disponibles.',
                }
            }

            // Resolver opciones válidas pertenecientes a este producto
            const optionMap = new Map<string, { id: string; name: string; price: number }>()
            for (const group of dbProduct.modifierGroups) {
                for (const opt of group.options) {
                    optionMap.set(opt.id, opt)
                }
            }

            const rawOptionIds =
                reqItem.selectedOptionIds && reqItem.selectedOptionIds.length > 0
                    ? reqItem.selectedOptionIds
                    : (reqItem.selectedOptions || [])
                          .map((o) => o.id)
                          .filter((id): id is string => Boolean(id))

            const uniqueOptionIds = Array.from(new Set(rawOptionIds))
            const resolvedOptions: Array<{ name: string; price: number }> = []
            let optionsUnitTotal = 0

            for (const optId of uniqueOptionIds) {
                const dbOpt = optionMap.get(optId)
                if (!dbOpt) {
                    return {
                        success: false,
                        error: `Una opción seleccionada en "${dbProduct.name}" ya no está disponible.`,
                    }
                }
                const safeOptPrice = Math.max(0, Number(dbOpt.price) || 0)
                optionsUnitTotal += safeOptPrice
                resolvedOptions.push({ name: dbOpt.name, price: safeOptPrice })
            }

            const unitPrice = Math.round((Math.max(0, Number(dbProduct.price) || 0) + optionsUnitTotal) * 100) / 100
            calculatedSubtotal += unitPrice * reqItem.quantity

            const optionsStr =
                resolvedOptions.length > 0 ? resolvedOptions.map((o) => o.name).join(', ') : ''
            const itemNotesParts = [
                reqItem.notes,
                optionsStr ? `Extras: ${optionsStr}` : '',
            ].filter(Boolean)

            formattedItems.push({
                id: dbProduct.id,
                productId: dbProduct.id,
                name: dbProduct.name,
                quantity: reqItem.quantity,
                price: unitPrice,
                notes: itemNotesParts.length > 0 ? itemNotesParts.join(' • ') : undefined,
            })
        }

        // Recalcular tarifa de delivery desde Prisma si aplica
        let deliveryFee = 0
        if (source === 'whatsapp' && deliveryType === 'delivery' && deliveryZoneId) {
            const zone = await prisma.deliveryZone.findFirst({
                where: { id: deliveryZoneId, storeId: store.id },
                select: { price: true },
            })
            if (!zone) {
                return { success: false, error: 'La zona de delivery seleccionada no es válida.' }
            }
            deliveryFee = Math.max(0, Number(zone.price) || 0)
        }

        const safeTotal = Math.round((calculatedSubtotal + deliveryFee) * 100) / 100

        if (notes || deliveryType) {
            const extraDetails = [
                deliveryType ? `Tipo: ${deliveryType.toUpperCase()}` : '',
                notes ? `Nota cliente: ${notes}` : '',
            ]
                .filter(Boolean)
                .join(' | ')

            if (extraDetails) {
                formattedItems.push({
                    name: `ℹ️ ${extraDetails}`,
                    quantity: 1,
                    price: 0,
                    notes: undefined,
                })
            }
        }

        const itemsJson = JSON.stringify(formattedItems)

        const cedulaDigits = (customerCedula || '').replace(/\D/g, '')
        const safeCedula = /^\d{5,10}$/.test(cedulaDigits) ? cedulaDigits : null

        const cleanName = (customerName || '').trim()
        let customerDisplayName: string
        if (cleanName) {
            customerDisplayName = safeCedula ? `${cleanName} (C.I: ${safeCedula})` : cleanName
        } else if (tableNumber) {
            customerDisplayName =
                source === 'waiter' && waiterName
                    ? `Mesa ${tableNumber} (${waiterName})`
                    : `Mesa ${tableNumber}`
        } else {
            customerDisplayName = 'Cliente'
        }

        await prisma.$executeRaw`
            INSERT INTO public.orders (
                restaurant_id,
                customer_name,
                customer_cedula,
                items,
                total,
                status,
                table_number,
                waiter_name,
                waiter_id,
                source
            ) VALUES (
                ${store.userId}::uuid,
                ${customerDisplayName},
                ${safeCedula},
                ${itemsJson}::jsonb,
                ${safeTotal},
                'pending',
                ${tableNumber},
                ${waiterName},
                ${waiterId},
                ${source}
            );
        `

        return { success: true }
    } catch (error) {
        console.error('Error al registrar pedido en public.orders:', error)
        return { success: false, error: 'Error interno al registrar el pedido' }
    }
}

// ==============================================================================
// ENTREGA DE PEDIDOS — ADMIN
// ==============================================================================

export async function markOrderDeliveredAdmin(
    orderId: string
): Promise<{ success: false; error: string } | { success: true; deliveredAt: Date }> {
    try {
        if (!UUID_RE.test(orderId || '')) return { success: false, error: 'Pedido no encontrado' }

        const supabase = await createClient()
        const {
            data: { user },
        } = await supabase.auth.getUser()
        if (!user) return { success: false, error: 'Sesión expirada' }

        const store = await prisma.store.findUnique({
            where: { userId: user.id },
            include: { plan: true },
        })
        if (!store || !getSubscriptionInfo(store).canAccessLiveKitchen) {
            return { success: false, error: 'Esta funcionalidad requiere el Plan Pro activo.' }
        }

        const updated = await prisma.$queryRaw<Array<{ deliveredAt: Date }>>`
            UPDATE public.orders
               SET delivered_at = now(), delivered_by = 'admin'
             WHERE id = ${orderId}::uuid
               AND restaurant_id = ${user.id}::uuid
               AND status = 'completed'
         RETURNING delivered_at AS "deliveredAt"
        `
        if (updated.length === 1) return { success: true, deliveredAt: updated[0].deliveredAt }

        // Sin oráculo cross-tenant: verificar solo dentro del propio restaurant_id
        const ownOrder = await prisma.$queryRaw<Array<{ status: string }>>`
            SELECT status FROM public.orders
             WHERE id = ${orderId}::uuid
               AND restaurant_id = ${user.id}::uuid
        `
        if (ownOrder.length === 0) return { success: false, error: 'Pedido no encontrado o sin permisos' }
        return { success: false, error: 'El pedido aún no está listo para entregarlo' }
    } catch (error) {
        console.error('Error al marcar pedido como entregado (admin):', error)
        return { success: false, error: 'No se pudo marcar el pedido como entregado' }
    }
}
