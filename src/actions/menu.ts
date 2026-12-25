// src/actions/menu.ts
'use server'

import crypto from 'crypto'
import { prisma } from '@/lib/prisma'
import { revalidatePath } from 'next/cache'
import { revalidateMenu } from '@/lib/menu'
import { createClient } from '@/utils/supabase/server'
import { getSubscriptionInfo } from '@/lib/subscription'
import { requireStoreAccess } from '@/lib/subscription-server'
import { validateImageFile } from '@/lib/security'
import { z } from 'zod'

const categoryNameSchema = z
    .string({ message: 'Nombre de categoría inválido' })
    .trim()
    .min(1, 'El nombre de la categoría es obligatorio')
    .max(80, 'El nombre de la categoría no puede superar los 80 caracteres')

const productSchema = z.object({
    name: z
        .string({ message: 'Nombre inválido o ausente' })
        .trim()
        .min(1, 'El nombre es obligatorio')
        .max(120, 'El nombre no puede superar los 120 caracteres'),
    description: z
        .union([z.string(), z.null()])
        .optional()
        .transform((v) => {
            if (!v) return null
            const trimmed = String(v).trim()
            return trimmed ? trimmed.slice(0, 600) : null
        }),
    price: z.coerce
        .number({ message: 'El precio debe ser un número válido' })
        .finite('El precio debe ser un número finito')
        .min(0, 'El precio no puede ser negativo')
        .max(100000, 'El precio excede el máximo permitido'),
    categoryId: z
        .string({ message: 'Categoría inválida o ausente' })
        .uuid('Identificador de categoría inválido'),
})

const orderedIdsSchema = z.array(z.string().uuid()).min(1).max(500)

export async function createCategory(storeId: string, formData: FormData) {
    const { store } = await requireStoreAccess(storeId)

    const parsedName = categoryNameSchema.safeParse(formData.get('name'))
    if (!parsedName.success) {
        throw new Error(parsedName.error.issues[0].message)
    }

    await prisma.category.create({
        data: {
            name: parsedName.data,
            storeId: store.id,
        },
    })

    revalidatePath('/dashboard/products')
    revalidateMenu(store.slug)
}

export async function createProduct(formData: FormData) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const validatedData = productSchema.safeParse({
        name: formData.get('name'),
        description: formData.get('description'),
        price: formData.get('price'),
        categoryId: formData.get('categoryId'),
    })

    if (!validatedData.success) {
        throw new Error(validatedData.error.issues[0].message)
    }

    const { name, description, price, categoryId } = validatedData.data

    const isCombo = formData.get('isCombo') === 'on'
    const rawComboBadge = ((formData.get('comboBadge') as string) || '').trim()
    const comboBadge = rawComboBadge ? rawComboBadge.slice(0, 40) : null

    // Verificar que la categoría pertenece al local del usuario y que la suscripción está activa
    const category = await prisma.category.findFirst({
        where: {
            id: categoryId,
            store: { userId: user.id },
        },
        include: { store: { include: { plan: true } } },
    })
    if (!category) throw new Error('No autorizado para agregar productos a esta categoría')
    if (getSubscriptionInfo(category.store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada. Renueva tu plan para continuar.')
    }

    const imageFile = formData.get('image') as File | null
    let imageUrl: string | null = null

    if (imageFile && imageFile.size > 0) {
        const validated = await validateImageFile(imageFile, { maxBytes: 2 * 1024 * 1024 })
        if (!validated.ok) {
            return { error: validated.error }
        }

        const fileName = `${category.store.id}-${crypto.randomUUID()}.${validated.ext}`

        const { error } = await supabase.storage
            .from('products')
            .upload(fileName, validated.buffer, { contentType: validated.mime })

        if (error) {
            console.error('Error subiendo imagen de producto:', error)
            return { error: 'La imagen no pudo subirse. Intenta nuevamente.' }
        }

        const {
            data: { publicUrl },
        } = supabase.storage.from('products').getPublicUrl(fileName)
        imageUrl = publicUrl
    }

    await prisma.product.create({
        data: {
            name,
            description,
            price,
            categoryId,
            imageUrl,
            isCombo,
            comboBadge,
        },
    })

    revalidatePath('/dashboard/products')
    revalidateMenu(category.store.slug)
}

export async function updateProduct(productId: string, formData: FormData) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const validatedData = productSchema.safeParse({
        name: formData.get('name'),
        description: formData.get('description'),
        price: formData.get('price'),
        categoryId: formData.get('categoryId'),
    })

    if (!validatedData.success) {
        throw new Error(validatedData.error.issues[0].message)
    }

    const { name, description, price, categoryId } = validatedData.data

    const isCombo = formData.get('isCombo') === 'on'
    const rawComboBadge = ((formData.get('comboBadge') as string) || '').trim()
    const comboBadge = rawComboBadge ? rawComboBadge.slice(0, 40) : null

    // 1. Verificar propiedad del producto actual
    const currentProduct = await prisma.product.findFirst({
        where: {
            id: productId,
            category: { store: { userId: user.id } },
        },
        select: {
            imageUrl: true,
            category: { select: { store: { include: { plan: true } } } },
        },
    })

    if (!currentProduct) throw new Error('No autorizado o producto no encontrado')
    if (getSubscriptionInfo(currentProduct.category.store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada. Renueva tu plan para continuar.')
    }

    // 2. Prevención de IDOR: verificar que el categoryId destino también pertenece al usuario
    const targetCategory = await prisma.category.findFirst({
        where: {
            id: categoryId,
            store: { userId: user.id },
        },
        select: { id: true },
    })
    if (!targetCategory) {
        throw new Error('No autorizado para mover el producto a esta categoría')
    }

    const imageFile = formData.get('image') as File | null
    let imageUrl = currentProduct.imageUrl

    if (imageFile && imageFile.size > 0) {
        const validated = await validateImageFile(imageFile, { maxBytes: 2 * 1024 * 1024 })
        if (!validated.ok) {
            return { error: validated.error }
        }

        const fileName = `${currentProduct.category.store.id}-${crypto.randomUUID()}.${validated.ext}`

        const { error } = await supabase.storage
            .from('products')
            .upload(fileName, validated.buffer, { contentType: validated.mime })

        if (error) {
            console.error('Error subiendo imagen en updateProduct:', error)
            return { error: 'La imagen no pudo subirse. Intenta nuevamente.' }
        }

        const {
            data: { publicUrl },
        } = supabase.storage.from('products').getPublicUrl(fileName)

        if (currentProduct.imageUrl) {
            const oldFileName = currentProduct.imageUrl.split('/').pop()
            if (oldFileName && !oldFileName.includes('..')) {
                await supabase.storage.from('products').remove([oldFileName])
            }
        }

        imageUrl = publicUrl
    }

    await prisma.product.update({
        where: { id: productId },
        data: {
            name,
            description,
            price,
            categoryId: targetCategory.id,
            imageUrl,
            isCombo,
            comboBadge,
        },
    })

    revalidatePath('/dashboard/products')
    revalidateMenu(currentProduct.category.store.slug)
}

export async function deleteCategory(categoryId: string) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const category = await prisma.category.findFirst({
        where: { id: categoryId, store: { userId: user.id } },
        include: { store: { include: { plan: true } } },
    })
    if (!category) throw new Error('No autorizado')
    if (getSubscriptionInfo(category.store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada.')
    }

    await prisma.category.delete({
        where: { id: categoryId },
    })
    revalidatePath('/dashboard/products')
    revalidateMenu(category.store.slug)
}

export async function deleteProduct(productId: string) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const product = await prisma.product.findFirst({
        where: {
            id: productId,
            category: { store: { userId: user.id } },
        },
        select: {
            imageUrl: true,
            category: { select: { store: { include: { plan: true } } } },
        },
    })

    if (!product) throw new Error('No autorizado')
    if (getSubscriptionInfo(product.category.store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada.')
    }

    if (product.imageUrl) {
        const fileName = product.imageUrl.split('/').pop()
        if (fileName && !fileName.includes('..')) {
            await supabase.storage.from('products').remove([fileName])
        }
    }

    await prisma.product.delete({
        where: { id: productId },
    })

    revalidatePath('/dashboard/products')
    revalidateMenu(product.category.store.slug)
}

export async function toggleProductAvailability(productId: string, _currentValue: boolean) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const product = await prisma.product.findFirst({
        where: { id: productId, category: { store: { userId: user.id } } },
        include: {
            category: {
                include: { store: { include: { plan: true } } },
            },
        },
    })
    if (!product) throw new Error('No autorizado')
    if (getSubscriptionInfo(product.category.store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada.')
    }

    await prisma.product.update({
        where: { id: productId },
        data: { isAvailable: !product.isAvailable },
    })

    revalidatePath('/dashboard/products')
    revalidateMenu(product.category.store.slug)
}

export async function updateProductsOrder(orderedIds: string[]) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const parsed = orderedIdsSchema.safeParse(orderedIds)
    if (!parsed.success) return

    const uniqueIds = Array.from(new Set(parsed.data))

    const userProducts = await prisma.product.findMany({
        where: {
            id: { in: uniqueIds },
            category: { store: { userId: user.id } },
        },
        select: { id: true, category: { select: { store: { include: { plan: true } } } } },
    })

    if (userProducts.length !== uniqueIds.length) {
        throw new Error('No autorizado: uno o más productos no pertenecen a tu local.')
    }

    if (userProducts[0]?.category?.store && getSubscriptionInfo(userProducts[0].category.store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada.')
    }

    await prisma.$transaction(
        uniqueIds.map((id, index) =>
            prisma.product.update({
                where: { id },
                data: { order: index },
            })
        )
    )

    if (userProducts[0]?.category?.store?.slug) {
        revalidateMenu(userProducts[0].category.store.slug)
    }

    revalidatePath('/dashboard/products')
}

export async function updateCategoriesOrder(orderedIds: string[]) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const parsed = orderedIdsSchema.safeParse(orderedIds)
    if (!parsed.success) return

    const uniqueIds = Array.from(new Set(parsed.data))

    const userCategories = await prisma.category.findMany({
        where: {
            id: { in: uniqueIds },
            store: { userId: user.id },
        },
        select: { id: true, store: { include: { plan: true } } },
    })

    if (userCategories.length !== uniqueIds.length) {
        throw new Error('No autorizado: una o más categorías no pertenecen a tu local.')
    }

    if (userCategories[0]?.store && getSubscriptionInfo(userCategories[0].store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada.')
    }

    await prisma.$transaction(
        uniqueIds.map((id, index) =>
            prisma.category.update({
                where: { id },
                data: { order: index },
            })
        )
    )

    if (userCategories[0]?.store?.slug) {
        revalidateMenu(userCategories[0].store.slug)
    }

    revalidatePath('/dashboard/products')
}

export async function toggleCategoryAvailability(categoryId: string, _currentValue: boolean) {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()
    if (!user) throw new Error('No autenticado')

    const category = await prisma.category.findFirst({
        where: { id: categoryId, store: { userId: user.id } },
        include: { store: { include: { plan: true } } },
    })
    if (!category) throw new Error('No autorizado')
    if (getSubscriptionInfo(category.store).isBlocked) {
        throw new Error('Tu suscripción está vencida o pausada.')
    }

    await prisma.category.update({
        where: { id: categoryId },
        data: { isActive: !category.isActive },
    })
    revalidatePath('/dashboard/products')
    revalidateMenu(category.store.slug)
}
