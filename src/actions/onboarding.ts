// src/actions/onboarding.ts
'use server'

import crypto from 'crypto'
import { prisma } from '@/lib/prisma'
import { createClient } from '@/utils/supabase/server'
import { revalidatePath } from 'next/cache'
import { getPlanByCode } from '@/lib/subscription-server'
import {
    RESERVED_STORE_SLUGS,
    sanitizeCssColor,
    sanitizeDigits,
    sanitizeFontName,
    sanitizeSocialLink,
    validateImageFile,
} from '@/lib/security'

const MENU_LAYOUTS = new Set(['LIST', 'GRID', 'LINKTREE'])

export async function createStoreFromOnboarding(formData: FormData) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
        throw new Error('No autenticado')
    }

    const existing = await prisma.store.findUnique({
        where: { userId: user.id },
    })

    if (existing) {
        return { success: true, slug: existing.slug }
    }

    const name = ((formData.get('name') as string) || '').trim().slice(0, 100)
    const whatsapp = sanitizeDigits(formData.get('whatsapp') as string, 16)
    const customSlug = ((formData.get('slug') as string) || '').trim().slice(0, 60)

    if (!name) throw new Error('El nombre del local es obligatorio')
    if (whatsapp.length < 7) throw new Error('Ingresa un número de WhatsApp válido')

    let baseSlug = (customSlug || name)
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 50)

    if (!baseSlug || RESERVED_STORE_SLUGS.has(baseSlug)) {
        baseSlug = `local-${crypto.randomBytes(3).toString('hex')}`
    }

    // Asegurar unicidad del slug con límite acotado de intentos
    let finalSlug = baseSlug
    for (let attempt = 1; attempt <= 20; attempt++) {
        const collision = await prisma.store.findUnique({
            where: { slug: finalSlug },
            select: { id: true },
        })
        if (!collision) break
        finalSlug =
            attempt <= 10
                ? `${baseSlug}-${attempt}`
                : `${baseSlug}-${crypto.randomBytes(3).toString('hex')}`
    }

    const backgroundColor = sanitizeCssColor(formData.get('backgroundColor') as string, '#0e0e10')
    const cardBackgroundColor = sanitizeCssColor(
        formData.get('cardBackgroundColor') as string,
        'rgba(255,255,255,0.06)'
    )
    const themeColor = sanitizeCssColor(formData.get('themeColor') as string, '#FF5630')
    const textColor = sanitizeCssColor(formData.get('textColor') as string, '#ffffff')
    const subtextColor = sanitizeCssColor(formData.get('subtextColor') as string, '#a1a1aa')
    const buttonTextColor = sanitizeCssColor(formData.get('buttonTextColor') as string, '#ffffff')
    const fontHeading = sanitizeFontName(formData.get('fontHeading') as string, 'Epilogue')
    const fontBody = sanitizeFontName(formData.get('fontBody') as string, 'Manrope')
    const rawLayout = ((formData.get('menuLayout') as string) || 'LINKTREE').trim().toUpperCase()
    const menuLayout = MENU_LAYOUTS.has(rawLayout) ? rawLayout : 'LINKTREE'

    const instagramUrl = sanitizeSocialLink(formData.get('instagramUrl') as string, 'instagram')
    const tiktokUrl = sanitizeSocialLink(formData.get('tiktokUrl') as string, 'tiktok')
    const googleMapsUrl = sanitizeSocialLink(formData.get('googleMapsUrl') as string, 'maps')

    let logoUrl: string | null = null
    const logoFile = formData.get('logo') as File | null

    if (logoFile && logoFile.size > 0) {
        const validated = await validateImageFile(logoFile, { maxBytes: 2 * 1024 * 1024 })
        if (validated.ok) {
            const fileName = `logo-${user.id}-${crypto.randomUUID()}.${validated.ext}`
            const { data, error } = await supabase.storage
                .from('logos')
                .upload(fileName, validated.buffer, { contentType: validated.mime, upsert: true })
            if (!error && data) {
                const {
                    data: { publicUrl },
                } = supabase.storage.from('logos').getPublicUrl(fileName)
                logoUrl = publicUrl
            }
        }
    }

    const rawPlan = ((formData.get('plan') as string) || 'BASIC').toUpperCase()
    const targetCode = rawPlan === 'PRO' ? 'PRO' : 'BASIC'
    const planRecord = await getPlanByCode(targetCode)

    const trialDays = planRecord.trialDays || 15
    const trialEndsAt = new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000)

    const newStore = await prisma.store.create({
        data: {
            userId: user.id,
            name,
            slug: finalSlug,
            whatsapp,
            backgroundColor,
            cardBackgroundColor,
            themeColor,
            textColor,
            subtextColor,
            buttonTextColor,
            fontHeading,
            fontBody,
            menuLayout,
            logoUrl,
            instagramUrl,
            tiktokUrl,
            googleMapsUrl,
            planId: planRecord.id,
            subscriptionStatus: 'TRIAL',
            trialEndsAt,
            hasUsedTrial: true,
            subscriptionUpdatedAt: new Date(),
        },
    })

    const initialCategory = ((formData.get('initialCategory') as string) || '').trim().slice(0, 80)
    if (initialCategory) {
        await prisma.category.create({
            data: {
                name: initialCategory,
                storeId: newStore.id,
                order: 0,
            },
        })
    }

    revalidatePath('/dashboard')
    revalidatePath(`/menu/${finalSlug}`)

    return { success: true, slug: finalSlug }
}
