// src/actions/auth.ts
'use server'

import { createClient } from '@/utils/supabase/server'
import { redirect } from 'next/navigation'
import { cookies, headers } from 'next/headers'

const RECOVERY_PENDING_COOKIE = 'komy_recovery_pending'

async function getAppOrigin() {
    const envUrl = process.env.NEXT_PUBLIC_URL?.trim().replace(/\/+$/, '')
    if (envUrl && /^https?:\/\//i.test(envUrl)) {
        return envUrl
    }
    const headersList = await headers()
    const host = headersList.get('host') ?? 'localhost:3000'
    const proto = headersList.get('x-forwarded-proto') ?? (host.startsWith('localhost') ? 'http' : 'https')
    return `${proto}://${host}`
}

export async function signOut() {
    const supabase = await createClient();
    const cookieStore = await cookies();
    cookieStore.delete(RECOVERY_PENDING_COOKIE);

    await supabase.auth.signOut();

    redirect('/login');
}

export async function signInAction(formData: FormData) {
    const email = (formData.get('email') as string || '').trim().toLowerCase()
    const password = (formData.get('password') as string || '')

    if (!email || !password) return { error: "Por favor, completa todos los campos." }

    const supabase = await createClient()

    const { error } = await supabase.auth.signInWithPassword({
        email,
        password,
    })

    if (error) {
        return { error: "Credenciales incorrectas. Revisa tu correo o contraseña." }
    }

    const cookieStore = await cookies()
    cookieStore.delete(RECOVERY_PENDING_COOKIE)

    redirect('/dashboard')
}

export async function signUpAction(formData: FormData) {
    const email = (formData.get('email') as string || '').trim().toLowerCase()
    const password = (formData.get('password') as string || '')

    if (!email || !password) {
        return { error: "Por favor, completa todos los campos requeridos." }
    }

    // Validación estricta de correo electrónico
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (!emailRegex.test(email)) {
        return { error: "Por favor, ingresa un formato de correo electrónico válido (ej: nombre@correo.com)." }
    }

    // Validación de longitud de contraseña
    if (password.length < 6) {
        return { error: "La contraseña debe tener al menos 6 caracteres." }
    }

    const supabase = await createClient()

    // Obtener la URL de origen para redireccionar al callback tras verificar
    const headersList = await headers()
    const host = headersList.get('host') ?? 'localhost:3000'
    const proto = headersList.get('x-forwarded-proto') ?? (host.startsWith('localhost') ? 'http' : 'https')
    const origin = `${proto}://${host}`

    const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
            emailRedirectTo: `${origin}/auth/callback`,
        }
    })

    if (error) {
        const errorMsg = error.message.toLowerCase()
        if (errorMsg.includes('already registered') || errorMsg.includes('user already exists')) {
            return { error: "Este correo electrónico ya está registrado. Por favor, inicia sesión." }
        }
        return { error: error.message || "No se pudo completar el registro. Inténtalo de nuevo." }
    }

    // Si el usuario ya existe en Supabase y tiene confirmación previa, identities viene vacío
    if (data.user && data.user.identities && data.user.identities.length === 0) {
        return { error: "Este correo ya se encuentra registrado. Por favor, inicia sesión con tu contraseña." }
    }

    // Si Supabase tiene autoconfirmación activa y generó sesión directamente
    if (data.session) {
        redirect('/dashboard')
    }

    return {
        success: true,
        email,
        message: "Código de verificación enviado a tu correo."
    }
}

export async function verifyOtpAction({ email, token }: { email: string; token: string }) {
    const cleanEmail = (email || '').trim().toLowerCase()
    const cleanToken = (token || '').trim().replace(/\s+/g, '')

    if (!cleanEmail) {
        return { error: "Correo electrónico no válido." }
    }

    if (!cleanToken || cleanToken.length !== 8) {
        return { error: "Por favor, ingresa el código de 8 dígitos que llegó a tu correo." }
    }

    const supabase = await createClient()

    // 1. Intentar verificación con tipo 'signup'
    let { data, error } = await supabase.auth.verifyOtp({
        email: cleanEmail,
        token: cleanToken,
        type: 'signup',
    })

    // 2. Si falla como signup, intentar con tipo 'email' (compatibilidad con diferentes configuraciones de Supabase)
    if (error) {
        const fallback = await supabase.auth.verifyOtp({
            email: cleanEmail,
            token: cleanToken,
            type: 'email',
        })
        if (!fallback.error) {
            data = fallback.data
            error = null
        }
    }

    if (error) {
        return {
            error: "El código es incorrecto o ha expirado. Por favor, verifica el código recibido o solicita uno nuevo."
        }
    }

    // Redirigir al dashboard (si el usuario no tiene tienda, el dashboard lo enviará a /onboarding para configurar)
    redirect('/dashboard')
}

export async function resendOtpAction({ email }: { email: string }) {
    const cleanEmail = (email || '').trim().toLowerCase()
    if (!cleanEmail) {
        return { error: "Correo electrónico no proporcionado." }
    }

    const supabase = await createClient()

    const headersList = await headers()
    const host = headersList.get('host') ?? 'localhost:3000'
    const proto = headersList.get('x-forwarded-proto') ?? (host.startsWith('localhost') ? 'http' : 'https')
    const origin = `${proto}://${host}`

    const { error } = await supabase.auth.resend({
        type: 'signup',
        email: cleanEmail,
        options: {
            emailRedirectTo: `${origin}/auth/callback`,
        }
    })

    if (error) {
        return { error: error.message || "No se pudo reenviar el código. Inténtalo en unos instantes." }
    }

    return { success: true, message: "Hemos reenviado el código a tu correo." }
}

// ==============================================================================
// RECUPERACIÓN DE CONTRASEÑA CON CÓDIGO OTP (SUPABASE AUTH)
// ==============================================================================

export async function requestPasswordResetOtpAction({ email }: { email: string }) {
    const cleanEmail = (email || '').trim().toLowerCase()
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

    if (!cleanEmail || !emailRegex.test(cleanEmail)) {
        return { error: "Por favor, ingresa un correo electrónico válido." }
    }

    const supabase = await createClient()
    const origin = await getAppOrigin()

    const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
        redirectTo: `${origin}/auth/callback?next=${encodeURIComponent('/forgot-password?step=reset')}`,
    })

    if (error) {
        const msg = error.message.toLowerCase()
        if (
            msg.includes('rate limit') ||
            msg.includes('over_email_send_rate_limit') ||
            msg.includes('only request this after') ||
            msg.includes('security purposes')
        ) {
            return {
                error: "Por seguridad, debes esperar unos segundos antes de solicitar otro código.",
            }
        }
        return {
            error: "No pudimos enviar el correo de recuperación en este momento. Inténtalo nuevamente.",
        }
    }

    return {
        success: true,
        email: cleanEmail,
        message: "Si el correo está registrado en Komy, te enviamos un código de verificación.",
    }
}

export async function verifyRecoveryOtpAction({
    email,
    token,
}: {
    email: string
    token: string
}) {
    const cleanEmail = (email || '').trim().toLowerCase()
    const cleanToken = (token || '').trim().replace(/\D/g, '')

    if (!cleanEmail) {
        return { error: "Correo electrónico no válido." }
    }

    if (cleanToken.length < 6 || cleanToken.length > 8) {
        return { error: "Ingresa el código numérico completo que llegó a tu correo (6 a 8 dígitos)." }
    }

    const supabase = await createClient()

    const { data, error } = await supabase.auth.verifyOtp({
        email: cleanEmail,
        token: cleanToken,
        type: 'recovery',
    })

    if (error) {
        return {
            error: "El código es incorrecto o ha expirado. Verifica el correo o solicita un código nuevo.",
        }
    }

    const cookieStore = await cookies()
    cookieStore.set(RECOVERY_PENDING_COOKIE, '1', {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        maxAge: 900, // 15 minutos para completar el cambio de clave
        path: '/',
    })

    return {
        success: true,
        email: data.user?.email || cleanEmail,
    }
}

export async function updateRecoveredPasswordAction({
    password,
    confirmPassword,
}: {
    password: string
    confirmPassword: string
}) {
    if (!password || password.length < 6) {
        return { error: "La nueva contraseña debe tener al menos 6 caracteres." }
    }

    if (password.length > 72) {
        return { error: "La contraseña no puede superar los 72 caracteres." }
    }

    if (password !== confirmPassword) {
        return { error: "Las contraseñas no coinciden. Revísalas e intenta de nuevo." }
    }

    const supabase = await createClient()
    const {
        data: { user },
        error: userError,
    } = await supabase.auth.getUser()

    if (userError || !user) {
        return {
            error: "Tu sesión de recuperación expiró. Solicita un nuevo código para continuar.",
            expired: true,
        }
    }

    const { error } = await supabase.auth.updateUser({ password })

    if (error) {
        const msg = error.message.toLowerCase()
        if (msg.includes('different from the old password') || msg.includes('same_password')) {
            return { error: "La nueva contraseña debe ser diferente a tu contraseña anterior." }
        }
        if (msg.includes('weak') || msg.includes('password')) {
            return { error: "Elige una contraseña más segura (mínimo 6 caracteres)." }
        }
        return { error: "No se pudo actualizar tu contraseña. Inténtalo nuevamente." }
    }

    const cookieStore = await cookies()
    cookieStore.delete(RECOVERY_PENDING_COOKIE)

    // Invalidar sesiones previas en otros dispositivos por seguridad
    try {
        await supabase.auth.signOut({ scope: 'others' })
    } catch {
        // No bloquear si el revocado de sesiones secundarias falla
    }

    return { success: true }
}

export async function cancelPasswordRecoveryAction() {
    const supabase = await createClient()
    const cookieStore = await cookies()
    cookieStore.delete(RECOVERY_PENDING_COOKIE)

    try {
        await supabase.auth.signOut()
    } catch {
        // Ignorar si no había sesión activa
    }

    redirect('/login')
}

