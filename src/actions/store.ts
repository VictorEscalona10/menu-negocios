// src/actions/store.ts
'use server'

import crypto from 'crypto'
import { prisma } from '@/lib/prisma'
import { revalidatePath } from 'next/cache'
import { revalidateMenu } from '@/lib/menu'
import { createClient } from '@/utils/supabase/server'
import { getSubscriptionInfo } from '@/lib/subscription'
import { requireStoreAccess } from '@/lib/subscription-server'
import {
    sanitizeCssColor,
    sanitizeDigits,
    sanitizeFontName,
    sanitizeSocialLink,
    validateImageFile,
} from '@/lib/security'
import { z } from 'zod'

const MENU_LAYOUTS = new Set(['LIST', 'GRID', 'LINKTREE'])

const deliveryZoneSchema = z.object({
    name: z.string().trim().min(1, 'El nombre de la zona es obligatorio').max(80, 'Nombre demasiado largo'),
    price: z.coerce
        .number({ message: 'El precio debe ser un número válido' })
        .finite('El precio debe ser un número válido')
        .min(0, 'El precio no puede ser negativo')
        .max(10000, 'El precio excede el límite permitido'),
})

export async function updateStoreSettings(storeId: string, formData: FormData) {
    const { store } = await requireStoreAccess(storeId)
    const supabase = await createClient()

    const name = ((formData.get('name') as string) || '').trim().slice(0, 100)
    const whatsapp = sanitizeDigits(formData.get('whatsapp') as string, 16)

    if (!name) throw new Error('El nombre del negocio es obligatorio.')
    if (whatsapp.length < 7) throw new Error('Ingresa un número de WhatsApp válido (solo dígitos).')

    const backgroundColor = sanitizeCssColor(formData.get('backgroundColor') as string, '#ffffff')
    const themeColor = sanitizeCssColor(formData.get('themeColor') as string, '#ef4444')
    const cardBackgroundColor = sanitizeCssColor(formData.get('cardBackgroundColor') as string, '#ffffff')
    const buttonTextColor = sanitizeCssColor(formData.get('buttonTextColor') as string, '#ffffff')
    const textColor = sanitizeCssColor(formData.get('textColor') as string, '#e5e2e1')
    const subtextColor = sanitizeCssColor(formData.get('subtextColor') as string, '#e4beb5')

    const whatsappHeader = ((formData.get('whatsappHeader') as string) || '🍔 *NUEVO PEDIDO* 🍔')
        .trim()
        .slice(0, 300)
    const whatsappFooter = (
        (formData.get('whatsappFooter') as string) ||
        '¡Hola! Quisiera realizar este pedido, quedo atento a su confirmación.'
    )
        .trim()
        .slice(0, 500)

    const rawLayout = ((formData.get('menuLayout') as string) || 'LIST').trim().toUpperCase()
    const menuLayout = MENU_LAYOUTS.has(rawLayout) ? rawLayout : 'LIST'

    const instagramUrl = sanitizeSocialLink(formData.get('instagramUrl') as string, 'instagram')
    const tiktokUrl = sanitizeSocialLink(formData.get('tiktokUrl') as string, 'tiktok')
    const googleMapsUrl = sanitizeSocialLink(formData.get('googleMapsUrl') as string, 'maps')

    const enableDelivery = formData.get('enableDelivery') === 'on'
    const enablePickup = formData.get('enablePickup') === 'on'
    const enableDineIn = formData.get('enableDineIn') === 'on'
    const showProductImages = formData.get('showProductImages') === 'on'
    const forceNotesModal = formData.get('forceNotesModal') === 'on'
    const requireCedula = formData.get('requireCedula') === 'on'
    const showBsPrice = formData.get('showBsPrice') === 'on'

    const fontHeading = sanitizeFontName(formData.get('fontHeading') as string, 'Epilogue')
    const fontBody = sanitizeFontName(formData.get('fontBody') as string, 'Manrope')
    const rawUpsellId = ((formData.get('upsellCategoryId') as string) || '').trim() || null

    if (!enableDelivery && !enablePickup && !enableDineIn) {
        throw new Error('Debes tener al menos un modo de entrega activo.')
    }

    // Prevención de IDOR: validar que upsellCategoryId pertenezca a este negocio
    let upsellCategoryId: string | null = null
    if (rawUpsellId) {
        const ownedCategory = await prisma.category.findFirst({
            where: { id: rawUpsellId, storeId: store.id },
            select: { id: true },
        })
        if (!ownedCategory) {
            throw new Error('La categoría de sugeridos seleccionada no pertenece a tu local.')
        }
        upsellCategoryId = ownedCategory.id
    }

    let logoUrl: string | undefined
    let bannerUrl: string | undefined

    // --- LÓGICA DE SUBIDA DE LOGO ---
    const logo = formData.get('logo') as File | null
    if (logo && logo.size > 0) {
        const validated = await validateImageFile(logo, { maxBytes: 2 * 1024 * 1024 })
        if (!validated.ok) throw new Error(validated.error)

        if (store.logoUrl) {
            const oldFileName = store.logoUrl.split('/').pop()
            if (oldFileName && !oldFileName.includes('..')) {
                await supabase.storage.from('logos').remove([oldFileName])
            }
        }

        const fileName = `${store.id}-${crypto.randomUUID()}.${validated.ext}`
        const { data, error } = await supabase.storage
            .from('logos')
            .upload(fileName, validated.buffer, { contentType: validated.mime, upsert: true })

        if (error) {
            console.error('Error subiendo logotipo:', error)
        } else if (data) {
            const {
                data: { publicUrl },
            } = supabase.storage.from('logos').getPublicUrl(fileName)
            logoUrl = publicUrl
        }
    }

    // --- LÓGICA DE SUBIDA DE BANNER ---
    const banner = formData.get('banner') as File | null
    if (banner && banner.size > 0) {
        const validated = await validateImageFile(banner, { maxBytes: 2 * 1024 * 1024 })
        if (!validated.ok) throw new Error(validated.error)

        if (store.bannerUrl) {
            const oldFileName = store.bannerUrl.split('/').pop()
            if (oldFileName && !oldFileName.includes('..')) {
                await supabase.storage.from('logos').remove([oldFileName])
            }
        }

        const fileName = `banner-${store.id}-${crypto.randomUUID()}.${validated.ext}`
        const { data, error } = await supabase.storage
            .from('logos')
            .upload(fileName, validated.buffer, { contentType: validated.mime, upsert: true })

        if (error) {
            console.error('Error subiendo banner:', error)
        } else if (data) {
            const {
                data: { publicUrl },
            } = supabase.storage.from('logos').getPublicUrl(fileName)
            bannerUrl = publicUrl
        }
    }

    await prisma.store.update({
        where: { id: store.id },
        data: {
            name,
            whatsapp,
            backgroundColor,
            whatsappHeader,
            whatsappFooter,
            themeColor,
            enableDelivery,
            enablePickup,
            enableDineIn,
            showProductImages,
            forceNotesModal,
            requireCedula,
            showBsPrice,
            textColor,
            subtextColor,
            fontHeading,
            fontBody,
            upsellCategoryId,
            cardBackgroundColor,
            buttonTextColor,
            menuLayout,
            instagramUrl,
            tiktokUrl,
            googleMapsUrl,
            ...(logoUrl ? { logoUrl } : {}),
            ...(bannerUrl ? { bannerUrl } : {}),
        },
    })

    revalidatePath('/dashboard/settings')
    revalidatePath('/dashboard')
    revalidateMenu(store.slug)
}

export async function createDeliveryZone(storeId: string, formData: FormData) {
    const { store } = await requireStoreAccess(storeId)

    const parsed = deliveryZoneSchema.safeParse({
        name: formData.get('name'),
        price: formData.get('price') ?? '0',
    })
    if (!parsed.success) {
        throw new Error(parsed.error.issues[0].message)
    }

    await prisma.deliveryZone.create({
        data: { name: parsed.data.name, price: parsed.data.price, storeId: store.id },
    })

    revalidatePath('/dashboard/settings')
    revalidateMenu(store.slug)
}

export async function updateDeliveryZone(zoneId: string, formData: FormData) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const zone = await prisma.deliveryZone.findFirst({
        where: { id: zoneId, store: { userId: user.id } },
        include: { store: { include: { plan: true } } },
    })
    if (!zone) throw new Error('No autorizado')
    if (getSubscriptionInfo(zone.store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada.')
    }

    const parsed = deliveryZoneSchema.safeParse({
        name: formData.get('name'),
        price: formData.get('price') ?? '0',
    })
    if (!parsed.success) {
        throw new Error(parsed.error.issues[0].message)
    }

    await prisma.deliveryZone.update({
        where: { id: zoneId },
        data: { name: parsed.data.name, price: parsed.data.price },
    })

    revalidatePath('/dashboard/settings')
    revalidateMenu(zone.store.slug)
}

export async function deleteDeliveryZone(zoneId: string) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const zone = await prisma.deliveryZone.findFirst({
        where: { id: zoneId, store: { userId: user.id } },
        include: { store: { include: { plan: true } } },
    })
    if (!zone) throw new Error('No autorizado')
    if (getSubscriptionInfo(zone.store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada.')
    }

    await prisma.deliveryZone.delete({ where: { id: zoneId } })

    revalidatePath('/dashboard/settings')
    revalidateMenu(zone.store.slug)
}
