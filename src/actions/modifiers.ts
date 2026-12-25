// src/actions/modifiers.ts
'use server'

import { prisma } from '@/lib/prisma'
import { revalidatePath } from 'next/cache'
import { revalidateMenu } from '@/lib/menu'
import { createClient } from '@/utils/supabase/server'
import { getSubscriptionInfo } from '@/lib/subscription'
import { z } from 'zod'

const modifierGroupSchema = z.object({
    name: z.string().trim().min(1, 'El nombre del grupo es obligatorio').max(80, 'Nombre demasiado largo'),
    isRequired: z.boolean(),
    maxSelect: z.number().int().min(1).max(50).nullable(),
})

const modifierOptionSchema = z.object({
    name: z.string().trim().min(1, 'El nombre de la opción es obligatorio').max(80, 'Nombre demasiado largo'),
    price: z.number().finite().min(0, 'El precio no puede ser negativo').max(10000, 'Precio excede el límite'),
})

export async function createModifierGroup(productId: string, formData: FormData) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const product = await prisma.product.findFirst({
        where: { id: productId, category: { store: { userId: user.id } } },
        include: { category: { include: { store: { include: { plan: true } } } } },
    })
    if (!product) throw new Error('No autorizado')
    if (getSubscriptionInfo(product.category.store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada.')
    }

    const maxSelectRaw = ((formData.get('maxSelect') as string) || '').trim()
    let maxSelect: number | null = null
    if (maxSelectRaw !== '') {
        const parsedMax = Number(maxSelectRaw)
        if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 50) {
            throw new Error('El límite de selección debe ser un número entero entre 1 y 50.')
        }
        maxSelect = parsedMax
    }

    const parsed = modifierGroupSchema.safeParse({
        name: formData.get('name'),
        isRequired: formData.get('isRequired') === 'true',
        maxSelect,
    })
    if (!parsed.success) throw new Error(parsed.error.issues[0].message)

    await prisma.modifierGroup.create({
        data: {
            name: parsed.data.name,
            isRequired: parsed.data.isRequired,
            maxSelect: parsed.data.maxSelect,
            productId,
        },
    })

    revalidatePath('/dashboard/products')
    revalidateMenu(product.category.store.slug)
}

export async function createModifierOption(modifierGroupId: string, formData: FormData) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const group = await prisma.modifierGroup.findFirst({
        where: {
            id: modifierGroupId,
            product: { category: { store: { userId: user.id } } },
        },
        include: {
            product: {
                include: {
                    category: {
                        include: { store: { include: { plan: true } } },
                    },
                },
            },
        },
    })
    if (!group) throw new Error('No autorizado')
    if (getSubscriptionInfo(group.product.category.store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada.')
    }

    const rawPrice = ((formData.get('price') as string) || '0').trim()
    const parsedPrice = rawPrice === '' ? 0 : Number(rawPrice)

    const parsed = modifierOptionSchema.safeParse({
        name: formData.get('name'),
        price: parsedPrice,
    })
    if (!parsed.success) throw new Error(parsed.error.issues[0].message)

    await prisma.modifierOption.create({
        data: {
            name: parsed.data.name,
            price: parsed.data.price,
            modifierGroupId,
        },
    })

    revalidatePath('/dashboard/products')
    revalidateMenu(group.product.category.store.slug)
}

export async function deleteModifierGroup(id: string) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const group = await prisma.modifierGroup.findFirst({
        where: {
            id,
            product: { category: { store: { userId: user.id } } },
        },
        include: {
            product: {
                include: {
                    category: {
                        include: { store: { include: { plan: true } } },
                    },
                },
            },
        },
    })

    if (!group) throw new Error('No autorizado o grupo no encontrado.')
    if (getSubscriptionInfo(group.product.category.store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada.')
    }

    const slug = group.product.category.store.slug
    await prisma.modifierGroup.delete({ where: { id } })
    revalidatePath('/dashboard/products')
    revalidateMenu(slug)
}

export async function deleteModifierOption(id: string) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const option = await prisma.modifierOption.findFirst({
        where: {
            id,
            modifierGroup: {
                product: { category: { store: { userId: user.id } } },
            },
        },
        include: {
            modifierGroup: {
                include: {
                    product: {
                        include: {
                            category: {
                                include: { store: { include: { plan: true } } },
                            },
                        },
                    },
                },
            },
        },
    })

    if (!option) throw new Error('No autorizado u opción no encontrada.')
    if (getSubscriptionInfo(option.modifierGroup.product.category.store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada.')
    }

    const slug = option.modifierGroup.product.category.store.slug
    await prisma.modifierOption.delete({ where: { id } })
    revalidatePath('/dashboard/products')
    revalidateMenu(slug)
}

export async function toggleModifierOptionAvailability(id: string, isAvailable: boolean) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const option = await prisma.modifierOption.findFirst({
        where: {
            id,
            modifierGroup: {
                product: { category: { store: { userId: user.id } } },
            },
        },
        include: {
            modifierGroup: {
                include: {
                    product: {
                        include: {
                            category: {
                                include: { store: { include: { plan: true } } },
                            },
                        },
                    },
                },
            },
        },
    })

    if (!option) throw new Error('No autorizado u opción no encontrada.')
    if (getSubscriptionInfo(option.modifierGroup.product.category.store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada.')
    }

    const slug = option.modifierGroup.product.category.store.slug
    await prisma.modifierOption.update({
        where: { id },
        data: { isAvailable: Boolean(isAvailable) },
    })

    revalidatePath('/dashboard/products')
    revalidateMenu(slug)
}
