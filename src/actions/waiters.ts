// src/actions/waiters.ts
// MESEROS y MESAS — Sistema de Tres Menús (docs/DESIGN.md §12)
'use server'

import { prisma } from '@/lib/prisma'
import { createClient } from '@/utils/supabase/server'
import { revalidatePath } from 'next/cache'
import { randomBytes, createHash } from 'crypto'
import {
    clearWaiterSessionCookie,
    generateAccessCode,
    getSessionWaiter,
    hashAccessCode,
    normalizeAccessCode,
    setWaiterSessionCookie,
    WAITER_SESSION_TTL_SECONDS,
} from '@/lib/waiterAuth'
import { getSubscriptionInfo } from '@/lib/subscription'
import { requireStoreAccess } from '@/lib/subscription-server'
import { checkRateLimit, clearRateLimit } from '@/lib/rate-limit'

export type ActionResult<T = object> =
    | { success: false; error?: string }
    | ({ success: true; error?: string } & T)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_TABLES_PER_STORE = 200

const SAFE_ERROR_PREFIXES = [
    'No autorizado',
    'No tienes permisos',
    'Tu suscripción',
    'Esta funcionalidad',
    'Sesión expirada',
    'Acceso denegado',
]

function safeErrMsg(e: unknown, fallback: string): string {
    if (e instanceof Error && SAFE_ERROR_PREFIXES.some((p) => e.message.startsWith(p))) {
        return e.message
    }
    return fallback
}

async function requireAuthenticatedUser() {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('Sesión expirada')
    return user
}

async function requireProWaiterStore(storeId: string) {
    return requireStoreAccess(storeId, { requireProFeature: 'mesas' })
}

async function requireActiveProStoreById(storeId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const store = await prisma.store.findUnique({
        where: { id: storeId },
        include: { plan: true },
    })
    if (!store) return { ok: false, error: 'Negocio no encontrado' }
    if (!getSubscriptionInfo(store).canAccessWaiters) {
        return { ok: false, error: 'El panel de meseros no está disponible para este negocio.' }
    }
    return { ok: true }
}

function revalidateMesas() {
    revalidatePath('/dashboard/mesas')
}

// ==============================================================================
// MESEROS (acciones de ADMIN — requieren Plan Pro activo)
// ==============================================================================

export async function createWaiter(
    storeId: string,
    name: string
): Promise<ActionResult<{ waiter?: { id: string; name: string }; accessCode?: string }>> {
    try {
        await requireProWaiterStore(storeId)
        const cleanName = (name || '').trim()
        if (cleanName.length < 2) return { success: false, error: 'El nombre debe tener al menos 2 caracteres' }
        if (cleanName.length > 40) return { success: false, error: 'El nombre no puede superar los 40 caracteres' }

        let code = ''
        let hash = ''
        for (let attempt = 0; attempt < 5; attempt++) {
            code = generateAccessCode()
            hash = hashAccessCode(storeId, code)
            const exists = await prisma.waiter.findFirst({ where: { storeId, accessCodeHash: hash } })
            if (!exists) break
            code = ''
        }
        if (!code) return { success: false, error: 'No se pudo generar una clave única, inténtalo de nuevo' }

        const waiter = await prisma.waiter.create({
            data: { storeId, name: cleanName, accessCodeHash: hash },
            select: { id: true, name: true },
        })

        revalidateMesas()
        return { success: true, waiter, accessCode: code }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudo crear el mesero') }
    }
}

export async function regenerateWaiterCode(
    waiterId: string
): Promise<ActionResult<{ accessCode?: string }>> {
    try {
        // Autenticar primero (sin oráculo de existencia para no autenticados)
        const user = await requireAuthenticatedUser()
        if (!UUID_RE.test(waiterId || '')) return { success: false, error: 'Mesero no encontrado' }

        const waiter = await prisma.waiter.findFirst({
            where: { id: waiterId, store: { userId: user.id } },
            include: { store: { include: { plan: true } } },
        })
        if (!waiter) return { success: false, error: 'Mesero no encontrado o sin permisos' }
        if (!getSubscriptionInfo(waiter.store).canAccessMesas) {
            return { success: false, error: 'Esta funcionalidad requiere el Plan Pro activo.' }
        }

        let code = ''
        let hash = ''
        for (let attempt = 0; attempt < 5; attempt++) {
            code = generateAccessCode()
            hash = hashAccessCode(waiter.storeId, code)
            const exists = await prisma.waiter.findFirst({
                where: { storeId: waiter.storeId, accessCodeHash: hash, NOT: { id: waiterId } },
            })
            if (!exists) break
            code = ''
        }
        if (!code) return { success: false, error: 'No se pudo generar una clave única, inténtalo de nuevo' }

        await prisma.$transaction([
            prisma.waiter.update({ where: { id: waiterId }, data: { accessCodeHash: hash } }),
            prisma.waiterSession.deleteMany({ where: { waiterId } }),
        ])

        revalidateMesas()
        return { success: true, accessCode: code }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudo regenerar la clave') }
    }
}

export async function setWaiterActive(waiterId: string, active: boolean): Promise<ActionResult> {
    try {
        const user = await requireAuthenticatedUser()
        if (!UUID_RE.test(waiterId || '')) return { success: false, error: 'Mesero no encontrado' }

        const waiter = await prisma.waiter.findFirst({
            where: { id: waiterId, store: { userId: user.id } },
            include: { store: { include: { plan: true } } },
        })
        if (!waiter) return { success: false, error: 'Mesero no encontrado o sin permisos' }
        if (!getSubscriptionInfo(waiter.store).canAccessMesas) {
            return { success: false, error: 'Esta funcionalidad requiere el Plan Pro activo.' }
        }

        const isActive = Boolean(active)
        await prisma.$transaction([
            prisma.waiter.update({ where: { id: waiterId }, data: { isActive } }),
            ...(isActive ? [] : [prisma.waiterSession.deleteMany({ where: { waiterId } })]),
        ])

        revalidateMesas()
        return { success: true }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudo actualizar el mesero') }
    }
}

export async function deleteWaiter(waiterId: string): Promise<ActionResult> {
    try {
        const user = await requireAuthenticatedUser()
        if (!UUID_RE.test(waiterId || '')) return { success: false, error: 'Mesero no encontrado' }

        const waiter = await prisma.waiter.findFirst({
            where: { id: waiterId, store: { userId: user.id } },
            include: { store: { include: { plan: true } } },
        })
        if (!waiter) return { success: false, error: 'Mesero no encontrado o sin permisos' }
        if (!getSubscriptionInfo(waiter.store).canAccessMesas) {
            return { success: false, error: 'Esta funcionalidad requiere el Plan Pro activo.' }
        }

        await prisma.waiter.delete({ where: { id: waiterId } })

        revalidateMesas()
        return { success: true }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudo eliminar el mesero') }
    }
}

// ==============================================================================
// MESAS (acciones de ADMIN — requieren Plan Pro activo)
// ==============================================================================

function newQrToken(): string {
    return randomBytes(16).toString('hex')
}

export async function createTable(
    storeId: string,
    number: string
): Promise<ActionResult<{ table?: { id: string; number: string } }>> {
    try {
        await requireProWaiterStore(storeId)
        const clean = (number || '').trim()
        if (!clean) return { success: false, error: 'Ingresa el número o nombre de la mesa' }
        if (clean.length > 30) return { success: false, error: 'El número no puede superar los 30 caracteres' }

        const totalTables = await prisma.table.count({ where: { storeId } })
        if (totalTables >= MAX_TABLES_PER_STORE) {
            return { success: false, error: `Has alcanzado el límite de ${MAX_TABLES_PER_STORE} mesas.` }
        }

        const dup = await prisma.table.findFirst({ where: { storeId, number: clean } })
        if (dup) return { success: false, error: `La mesa "${clean}" ya existe` }

        const table = await prisma.table.create({
            data: { storeId, number: clean, qrToken: newQrToken() },
            select: { id: true, number: true },
        })

        revalidateMesas()
        return { success: true, table }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudo crear la mesa') }
    }
}

export async function createTablesBulk(
    storeId: string,
    from: number,
    to: number
): Promise<ActionResult<{ created: number; skipped: number }>> {
    try {
        await requireProWaiterStore(storeId)
        if (
            !Number.isInteger(from) ||
            !Number.isInteger(to) ||
            from < 1 ||
            to < from ||
            to > 9999
        ) {
            return { success: false, error: 'Rango inválido (solo números enteros positivos, ej: 1 a 20)' }
        }
        if (to - from + 1 > 100) return { success: false, error: 'Máximo 100 mesas por lote' }

        const currentCount = await prisma.table.count({ where: { storeId } })
        if (currentCount + (to - from + 1) > MAX_TABLES_PER_STORE) {
            return {
                success: false,
                error: `El total superaría el límite de ${MAX_TABLES_PER_STORE} mesas por negocio.`,
            }
        }

        const existing = await prisma.table.findMany({
            where: {
                storeId,
                number: { in: Array.from({ length: to - from + 1 }, (_, i) => String(from + i)) },
            },
            select: { number: true },
        })
        const existingSet = new Set(existing.map((t) => t.number))

        let created = 0
        let skipped = 0
        for (let n = from; n <= to; n++) {
            const num = String(n)
            if (existingSet.has(num)) {
                skipped++
                continue
            }
            await prisma.table.create({
                data: { storeId, number: num, qrToken: newQrToken() },
            })
            created++
        }

        revalidateMesas()
        return { success: true, created, skipped }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudieron crear las mesas') }
    }
}

export async function deleteTable(tableId: string): Promise<ActionResult> {
    try {
        const user = await requireAuthenticatedUser()
        if (!UUID_RE.test(tableId || '')) return { success: false, error: 'Mesa no encontrada' }

        const table = await prisma.table.findFirst({
            where: { id: tableId, store: { userId: user.id } },
            include: { store: { include: { plan: true } } },
        })
        if (!table) return { success: false, error: 'Mesa no encontrada o sin permisos' }
        if (!getSubscriptionInfo(table.store).canAccessMesas) {
            return { success: false, error: 'Esta funcionalidad requiere el Plan Pro activo.' }
        }

        await prisma.table.delete({ where: { id: tableId } })
        revalidateMesas()
        return { success: true }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudo eliminar la mesa') }
    }
}

export async function setTableActive(tableId: string, active: boolean): Promise<ActionResult> {
    try {
        const user = await requireAuthenticatedUser()
        if (!UUID_RE.test(tableId || '')) return { success: false, error: 'Mesa no encontrada' }

        const table = await prisma.table.findFirst({
            where: { id: tableId, store: { userId: user.id } },
            include: { store: { include: { plan: true } } },
        })
        if (!table) return { success: false, error: 'Mesa no encontrada o sin permisos' }
        if (!getSubscriptionInfo(table.store).canAccessMesas) {
            return { success: false, error: 'Esta funcionalidad requiere el Plan Pro activo.' }
        }

        const isActive = Boolean(active)
        await prisma.table.update({
            where: { id: tableId },
            data: { isActive, ...(isActive ? {} : { waiterId: null }) },
        })
        revalidateMesas()
        return { success: true }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudo actualizar la mesa') }
    }
}

export async function assignWaiter(tableId: string, waiterId: string | null): Promise<ActionResult> {
    try {
        const user = await requireAuthenticatedUser()
        if (!UUID_RE.test(tableId || '')) return { success: false, error: 'Mesa no encontrada' }

        const table = await prisma.table.findFirst({
            where: { id: tableId, store: { userId: user.id } },
            include: { store: { include: { plan: true } } },
        })
        if (!table) return { success: false, error: 'Mesa no encontrada o sin permisos' }
        if (!getSubscriptionInfo(table.store).canAccessMesas) {
            return { success: false, error: 'Esta funcionalidad requiere el Plan Pro activo.' }
        }

        if (waiterId) {
            const waiter = await prisma.waiter.findFirst({
                where: { id: waiterId, storeId: table.storeId },
            })
            if (!waiter) return { success: false, error: 'Mesero no encontrado en este local' }
        }

        await prisma.table.update({ where: { id: tableId }, data: { waiterId } })
        revalidateMesas()
        return { success: true }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudo asignar el mesero') }
    }
}

// ==============================================================================
// SESIÓN DEL MESERO (protegida por rate limit por local + límite de largo pre-scrypt)
// ==============================================================================

export async function signInWaiter(
    slug: string,
    accessCode: string
): Promise<ActionResult<{ waiter?: { id: string; name: string } }>> {
    try {
        const cleanSlug = (slug || '').trim().toLowerCase().slice(0, 80)
        if (!cleanSlug) return { success: false, error: 'Clave incorrecta.' }

        // Límite de peticiones por negocio (previene fuerza bruta y DoS sobre scrypt)
        const rl = checkRateLimit(`waiter-login:${cleanSlug}`, {
            limit: 10,
            windowMs: 5 * 60 * 1000,
        })
        if (!rl.allowed) {
            return {
                success: false,
                error: `Demasiados intentos fallidos. Intenta de nuevo en ${rl.retryAfterSec} segundos.`,
            }
        }

        // Acotar largo de la clave ANTES de ejecutar scryptSync (mitiga CPU DoS)
        if (typeof accessCode !== 'string' || accessCode.length > 32) {
            return { success: false, error: 'Clave incorrecta.' }
        }

        const code = normalizeAccessCode(accessCode)
        if (code.length < 4 || code.length > 20) {
            return { success: false, error: 'Clave incorrecta.' }
        }

        const store = await prisma.store.findUnique({
            where: { slug: cleanSlug },
            include: { plan: true },
        })
        if (!store || !getSubscriptionInfo(store).canAccessWaiters) {
            return { success: false, error: 'Clave incorrecta.' }
        }

        const hash = hashAccessCode(store.id, code)
        const waiter = await prisma.waiter.findFirst({
            where: { storeId: store.id, accessCodeHash: hash, isActive: true },
            select: { id: true, name: true },
        })
        if (!waiter) return { success: false, error: 'Clave incorrecta.' }

        clearRateLimit(`waiter-login:${cleanSlug}`)

        const token = randomBytes(32).toString('hex')
        const tokenHash = createHash('sha256').update(token).digest('hex')

        await prisma.$transaction([
            prisma.waiterSession.deleteMany({
                where: { waiterId: waiter.id, expiresAt: { lt: new Date() } },
            }),
            prisma.waiterSession.create({
                data: {
                    tokenHash,
                    waiterId: waiter.id,
                    expiresAt: new Date(Date.now() + WAITER_SESSION_TTL_SECONDS * 1000),
                },
            }),
        ])

        await setWaiterSessionCookie(token)
        return { success: true, waiter }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudo iniciar sesión') }
    }
}

export async function signOutWaiter(): Promise<ActionResult> {
    try {
        const session = await getSessionWaiter()
        if (session) {
            await prisma.waiterSession.deleteMany({ where: { id: session.sessionId } })
        }
        await clearWaiterSessionCookie()
        return { success: true }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudo cerrar la sesión') }
    }
}

// ==============================================================================
// TOMA / LIBERACIÓN DE MESAS (solo mesero con sesión válida y tienda Pro activa)
// ==============================================================================

export async function claimTable(
    tableId: string
): Promise<ActionResult<{ table?: { id: string; number: string; qrToken: string } }>> {
    try {
        const session = await getSessionWaiter()
        if (!session) return { success: false, error: 'Tu sesión expiró. Ingresa tu clave de nuevo.' }
        if (!UUID_RE.test(tableId || '')) return { success: false, error: 'Mesa no disponible' }

        const storeCheck = await requireActiveProStoreById(session.storeId)
        if (!storeCheck.ok) return { success: false, error: storeCheck.error }

        const table = await prisma.table.findUnique({ where: { id: tableId } })
        if (!table || !table.isActive || table.storeId !== session.storeId) {
            return { success: false, error: 'Mesa no disponible' }
        }

        if (table.waiterId === session.id) {
            return { success: true, table: { id: table.id, number: table.number, qrToken: table.qrToken } }
        }

        const claimed = await prisma.table.updateMany({
            where: { id: tableId, storeId: session.storeId, isActive: true, waiterId: null },
            data: { waiterId: session.id },
        })

        if (claimed.count === 1) {
            return { success: true, table: { id: table.id, number: table.number, qrToken: table.qrToken } }
        }

        return { success: false, error: 'La mesa ya fue tomada por otro mesero' }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudo tomar la mesa') }
    }
}

export async function releaseTable(tableId: string): Promise<ActionResult> {
    try {
        const session = await getSessionWaiter()
        if (!session) return { success: false, error: 'Tu sesión expiró. Ingresa tu clave de nuevo.' }
        if (!UUID_RE.test(tableId || '')) return { success: false, error: 'Mesa no encontrada' }

        const storeCheck = await requireActiveProStoreById(session.storeId)
        if (!storeCheck.ok) return { success: false, error: storeCheck.error }

        const released = await prisma.table.updateMany({
            where: { id: tableId, storeId: session.storeId, waiterId: session.id },
            data: { waiterId: null },
        })
        if (released.count === 0) return { success: false, error: 'Esta mesa no es tuya' }

        return { success: true }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudo liberar la mesa') }
    }
}

// ==============================================================================
// DISPONIBILIDAD DE MESAS (requiere sesión de mesero del mismo local)
// ==============================================================================

export async function getTableStatuses(storeId: string): Promise<
    ActionResult<{ tables?: Array<{ id: string; number: string; waiterId: string | null; isActive: boolean }> }>
> {
    try {
        if (!UUID_RE.test(storeId || '')) {
            return { success: false, error: 'Negocio no válido' }
        }
        const session = await getSessionWaiter()
        if (!session || session.storeId !== storeId) {
            return { success: false, error: 'Tu sesión expiró. Ingresa tu clave de nuevo.' }
        }

        const storeCheck = await requireActiveProStoreById(session.storeId)
        if (!storeCheck.ok) return { success: false, error: storeCheck.error }

        const tables = await prisma.table.findMany({
            where: { storeId: session.storeId, isActive: true },
            select: { id: true, number: true, waiterId: true, isActive: true },
            orderBy: { number: 'asc' },
        })
        return { success: true, tables }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudieron cargar las mesas') }
    }
}

// ==============================================================================
// MIS MESAS — panel del mesero /mesero/[slug]
// ==============================================================================

export async function getMyTables(storeId: string): Promise<
    ActionResult<{ tables: Array<{ id: string; number: string; qrToken: string }> }>
> {
    try {
        if (!UUID_RE.test(storeId || '')) {
            return { success: false, error: 'Negocio no válido' }
        }
        const session = await getSessionWaiter()
        if (!session || session.storeId !== storeId) {
            return { success: false, error: 'Tu sesión expiró. Ingresa tu clave de nuevo.' }
        }

        const storeCheck = await requireActiveProStoreById(session.storeId)
        if (!storeCheck.ok) return { success: false, error: storeCheck.error }

        const tables = await prisma.table.findMany({
            where: { storeId: session.storeId, waiterId: session.id, isActive: true },
            select: { id: true, number: true, qrToken: true },
            orderBy: { number: 'asc' },
        })
        return { success: true, tables }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudieron cargar tus mesas') }
    }
}

// ==============================================================================
// PEDIDOS DEL MESERO
// ==============================================================================

export type WaiterOrderStatus = 'pending' | 'cooking' | 'completed' | 'cancelled'

export interface WaiterOrder {
    id: string
    customerName: string
    items: Array<{ name?: string; quantity?: number; price?: number; notes?: string }>
    total: number
    status: WaiterOrderStatus
    tableNumber: string | null
    createdAt: Date
    deliveredAt: Date | null
    deliveredBy: string | null
}

type RawWaiterOrderRow = {
    id: string
    customerName: string
    items: unknown
    total: number
    status: string
    tableNumber: string | null
    createdAt: Date
    deliveredAt: Date | null
    deliveredBy: string | null
}

export async function getWaiterOrders(): Promise<ActionResult<{ orders: WaiterOrder[] }>> {
    try {
        const session = await getSessionWaiter()
        if (!session) return { success: false, error: 'Tu sesión expiró. Ingresa tu clave de nuevo.' }

        const storeCheck = await requireActiveProStoreById(session.storeId)
        if (!storeCheck.ok) return { success: false, error: storeCheck.error }

        const startOfToday = new Date()
        startOfToday.setHours(0, 0, 0, 0)

        const rows = await prisma.$queryRaw<RawWaiterOrderRow[]>`
            SELECT
                id::text AS id,
                customer_name AS "customerName",
                items,
                total::float8 AS total,
                status,
                table_number AS "tableNumber",
                created_at AS "createdAt",
                delivered_at AS "deliveredAt",
                delivered_by AS "deliveredBy"
            FROM public.orders
            WHERE waiter_id = ${session.id}
              AND created_at >= ${startOfToday}
            ORDER BY created_at DESC
        `

        const orders: WaiterOrder[] = rows.map((r) => ({
            id: r.id,
            customerName: r.customerName,
            items: Array.isArray(r.items) ? (r.items as WaiterOrder['items']) : [],
            total: Number(r.total) || 0,
            status: (r.status as WaiterOrderStatus) ?? 'pending',
            tableNumber: r.tableNumber,
            createdAt: r.createdAt,
            deliveredAt: r.deliveredAt,
            deliveredBy: r.deliveredBy,
        }))

        return { success: true, orders }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudieron cargar tus pedidos') }
    }
}

export async function markOrderDelivered(orderId: string): Promise<ActionResult<{ deliveredAt: Date }>> {
    try {
        if (!UUID_RE.test(orderId || '')) return { success: false, error: 'Pedido no encontrado' }

        const session = await getSessionWaiter()
        if (!session) return { success: false, error: 'Tu sesión expiró. Ingresa tu clave de nuevo.' }

        const storeCheck = await requireActiveProStoreById(session.storeId)
        if (!storeCheck.ok) return { success: false, error: storeCheck.error }

        const updated = await prisma.$queryRaw<Array<{ deliveredAt: Date }>>`
            UPDATE public.orders
               SET delivered_at = now(), delivered_by = ${session.name}
             WHERE id = ${orderId}::uuid
               AND waiter_id = ${session.id}
               AND status = 'completed'
         RETURNING delivered_at AS "deliveredAt"
        `
        if (updated.length === 1) return { success: true, deliveredAt: updated[0].deliveredAt }

        // Sin oráculo cross-waiter: verificar solo dentro de los pedidos del propio mesero
        const ownOrder = await prisma.$queryRaw<Array<{ status: string }>>`
            SELECT status FROM public.orders
             WHERE id = ${orderId}::uuid
               AND waiter_id = ${session.id}
        `
        if (ownOrder.length === 0) return { success: false, error: 'Pedido no encontrado o sin permisos' }
        return { success: false, error: 'El pedido aún no está listo para entregarlo' }
    } catch (e) {
        return { success: false, error: safeErrMsg(e, 'No se pudo marcar el pedido como entregado') }
    }
}
