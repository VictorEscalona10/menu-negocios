// src/actions/auth.ts
'use server'

import { createClient } from '@/utils/supabase/server'
import { redirect } from 'next/navigation'
import { cookies, headers } from 'next/headers'
import { resolveSafeOriginFromHeaders } from '@/lib/security'
import { checkRateLimit, clearRateLimit } from '@/lib/rate-limit'

const RECOVERY_PENDING_COOKIE = 'komy_recovery_pending'
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const MIN_PASSWORD_LENGTH = 8
const MAX_PASSWORD_LENGTH = 72

function isTurnstileConfigured(): boolean {
    return Boolean(process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim())
}

function validateCaptchaToken(token?: string | null): { ok: true; token?: string } | { ok: false; error: string } {
    const clean = (token || '').trim()
    if (isTurnstileConfigured() && !clean) {
        return {
            ok: false,
            error: 'Completa la verificación de seguridad (Cloudflare) antes de continuar.',
        }
    }
    return { ok: true, token: clean || undefined }
}

function isCaptchaError(message: string): boolean {
    const m = message.toLowerCase()
    return m.includes('captcha') || m.includes('turnstile')
}

async function getAppOrigin() {
    const headersList = await headers()
    return resolveSafeOriginFromHeaders(headersList)
}

export async function signOut() {
    const supabase = await createClient()
    const cookieStore = await cookies()
    cookieStore.delete(RECOVERY_PENDING_COOKIE)

    await supabase.auth.signOut()

    redirect('/login')
}

export async function signInAction(formData: FormData) {
    // Honeypot anti-bot silencioso
    if (((formData.get('website') as string) || '').trim()) {
        return { error: 'Credenciales incorrectas. Revisa tu correo o contraseña.' }
    }

    const email = (formData.get('email') as string || '').trim().toLowerCase()
    const password = (formData.get('password') as string || '')
    const captchaCheck = validateCaptchaToken(formData.get('captchaToken') as string | null)
    if (!captchaCheck.ok) return { error: captchaCheck.error }

    if (!email || !password) return { error: 'Por favor, completa todos los campos.' }
    if (email.length > 254 || !EMAIL_REGEX.test(email)) {
        return { error: 'Credenciales incorrectas. Revisa tu correo o contraseña.' }
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
        return { error: 'Credenciales incorrectas. Revisa tu correo o contraseña.' }
    }

    const rl = checkRateLimit(`signin:${email}`, { limit: 8, windowMs: 15 * 60 * 1000 })
    if (!rl.allowed) {
        return {
            error: `Demasiados intentos fallidos. Espera ${rl.retryAfterSec} segundos antes de intentarlo de nuevo.`,
        }
    }

    const supabase = await createClient()

    const { error } = await supabase.auth.signInWithPassword({
        email,
        password,
        options: captchaCheck.token ? { captchaToken: captchaCheck.token } : undefined,
    })

    if (error) {
        if (isCaptchaError(error.message)) {
            return { error: 'La verificación de seguridad expiró o falló. Intenta nuevamente.' }
        }
        return { error: 'Credenciales incorrectas. Revisa tu correo o contraseña.' }
    }

    clearRateLimit(`signin:${email}`)
    const cookieStore = await cookies()
    cookieStore.delete(RECOVERY_PENDING_COOKIE)

    redirect('/dashboard')
}

export async function signUpAction(formData: FormData) {
    // Honeypot anti-bot: si un script rellena el campo oculto, cortamos antes de tocar Supabase/Resend
    if (((formData.get('website') as string) || '').trim()) {
        return { error: 'No se pudo completar el registro. Inténtalo de nuevo.' }
    }

    const email = (formData.get('email') as string || '').trim().toLowerCase()
    const password = (formData.get('password') as string || '')
    const captchaCheck = validateCaptchaToken(formData.get('captchaToken') as string | null)
    if (!captchaCheck.ok) return { error: captchaCheck.error }

    if (!email || !password) {
        return { error: 'Por favor, completa todos los campos requeridos.' }
    }

    if (email.length > 254 || !EMAIL_REGEX.test(email)) {
        return { error: 'Por favor, ingresa un formato de correo electrónico válido (ej: nombre@correo.com).' }
    }

    if (password.length < MIN_PASSWORD_LENGTH) {
        return { error: `La contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.` }
    }

    if (password.length > MAX_PASSWORD_LENGTH) {
        return { error: `La contraseña no puede superar los ${MAX_PASSWORD_LENGTH} caracteres.` }
    }

    const rl = checkRateLimit(`signup:${email}`, { limit: 5, windowMs: 15 * 60 * 1000 })
    if (!rl.allowed) {
        return {
            error: `Has realizado demasiadas solicitudes. Espera ${rl.retryAfterSec} segundos.`,
        }
    }

    const supabase = await createClient()
    const origin = await getAppOrigin()

    const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
            emailRedirectTo: `${origin}/auth/callback`,
            ...(captchaCheck.token ? { captchaToken: captchaCheck.token } : {}),
        },
    })

    if (error) {
        const errorMsg = error.message.toLowerCase()
        if (isCaptchaError(errorMsg)) {
            return { error: 'La verificación de seguridad expiró o falló. Vuelve a intentarlo.' }
        }
        if (errorMsg.includes('rate limit') || errorMsg.includes('security purposes')) {
            return { error: 'Por seguridad, espera unos segundos antes de intentar registrarte nuevamente.' }
        }
        if (errorMsg.includes('already registered') || errorMsg.includes('user already exists')) {
            return { error: 'No fue posible crear la cuenta con este correo. Si ya tienes cuenta, inicia sesión o recupera tu contraseña.' }
        }
        return { error: 'No se pudo completar el registro. Inténtalo de nuevo.' }
    }

    if (data.user && data.user.identities && data.user.identities.length === 0) {
        return { error: 'No fue posible crear la cuenta con este correo. Si ya tienes cuenta, inicia sesión o recupera tu contraseña.' }
    }

    if (data.session) {
        redirect('/dashboard')
    }

    return {
        success: true,
        email,
        message: 'Código de verificación enviado a tu correo.',
    }
}

export async function verifyOtpAction({ email, token }: { email: string; token: string }) {
    const cleanEmail = (email || '').trim().toLowerCase()
    const cleanToken = (token || '').trim().replace(/\D/g, '')

    if (!cleanEmail || cleanEmail.length > 254 || !EMAIL_REGEX.test(cleanEmail)) {
        return { error: 'Correo electrónico no válido.' }
    }

    if (cleanToken.length < 6 || cleanToken.length > 8) {
        return { error: 'Por favor, ingresa el código numérico completo que llegó a tu correo.' }
    }

    const rl = checkRateLimit(`verify-signup:${cleanEmail}`, { limit: 6, windowMs: 15 * 60 * 1000 })
    if (!rl.allowed) {
        return {
            error: `Demasiados intentos con el código. Espera ${rl.retryAfterSec} segundos o solicita uno nuevo.`,
        }
    }

    const supabase = await createClient()

    let { data, error } = await supabase.auth.verifyOtp({
        email: cleanEmail,
        token: cleanToken,
        type: 'signup',
    })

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

    if (error || !data?.session) {
        return {
            error: 'El código es incorrecto o ha expirado. Por favor, verifica el código recibido o solicita uno nuevo.',
        }
    }

    clearRateLimit(`verify-signup:${cleanEmail}`)
    redirect('/dashboard')
}

export async function resendOtpAction({
    email,
    captchaToken,
}: {
    email: string
    captchaToken?: string
}) {
    const cleanEmail = (email || '').trim().toLowerCase()
    if (!cleanEmail || cleanEmail.length > 254 || !EMAIL_REGEX.test(cleanEmail)) {
        return { error: 'Correo electrónico no válido.' }
    }

    const captchaCheck = validateCaptchaToken(captchaToken)
    if (!captchaCheck.ok) return { error: captchaCheck.error }

    const rl = checkRateLimit(`resend-signup:${cleanEmail}`, { limit: 3, windowMs: 15 * 60 * 1000 })
    if (!rl.allowed) {
        return {
            error: `Debes esperar ${rl.retryAfterSec} segundos antes de reenviar otro código.`,
        }
    }

    const supabase = await createClient()
    const origin = await getAppOrigin()

    const { error } = await supabase.auth.resend({
        type: 'signup',
        email: cleanEmail,
        options: {
            emailRedirectTo: `${origin}/auth/callback`,
            ...(captchaCheck.token ? { captchaToken: captchaCheck.token } : {}),
        },
    })

    if (error) {
        if (isCaptchaError(error.message)) {
            return { error: 'La verificación de seguridad expiró. Complétala nuevamente para reenviar.' }
        }
        return { error: 'No se pudo reenviar el código en este momento. Inténtalo en unos instantes.' }
    }

    return { success: true, message: 'Hemos reenviado el código a tu correo.' }
}

// ==============================================================================
// RECUPERACIÓN DE CONTRASEÑA CON CÓDIGO OTP (SUPABASE AUTH)
// ==============================================================================

export async function requestPasswordResetOtpAction({
    email,
    captchaToken,
    honeypot,
}: {
    email: string
    captchaToken?: string
    honeypot?: string
}) {
    // Honeypot anti-bot: bloquear silenciosamente sin disparar correo en Resend/Supabase
    if ((honeypot || '').trim()) {
        return {
            success: true,
            email: (email || '').trim().toLowerCase(),
            message: 'Si el correo está registrado en Komy, te enviamos un código de verificación.',
        }
    }

    const cleanEmail = (email || '').trim().toLowerCase()

    if (!cleanEmail || cleanEmail.length > 254 || !EMAIL_REGEX.test(cleanEmail)) {
        return { error: 'Por favor, ingresa un correo electrónico válido.' }
    }

    const captchaCheck = validateCaptchaToken(captchaToken)
    if (!captchaCheck.ok) return { error: captchaCheck.error }

    // Rate limit por correo (máx. 3 solicitudes cada 15 min) + límite global de protección SMTP
    const emailRl = checkRateLimit(`pw-reset-req:${cleanEmail}`, {
        limit: 3,
        windowMs: 15 * 60 * 1000,
    })
    if (!emailRl.allowed) {
        return {
            error: `Por seguridad, espera ${emailRl.retryAfterSec} segundos antes de solicitar otro código.`,
        }
    }

    const globalRl = checkRateLimit('pw-reset-req:global', {
        limit: 30,
        windowMs: 15 * 60 * 1000,
    })
    if (!globalRl.allowed) {
        return {
            error: 'El servicio de recuperación está temporalmente ocupado. Inténtalo en unos minutos.',
        }
    }

    const supabase = await createClient()
    const origin = await getAppOrigin()

    const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
        redirectTo: `${origin}/auth/callback?next=${encodeURIComponent('/forgot-password?step=reset')}`,
        ...(captchaCheck.token ? { captchaToken: captchaCheck.token } : {}),
    })

    if (error) {
        const msg = error.message.toLowerCase()
        if (isCaptchaError(msg)) {
            return {
                error: 'La verificación de seguridad expiró o falló. Vuelve a intentarlo.',
            }
        }
        if (
            msg.includes('rate limit') ||
            msg.includes('over_email_send_rate_limit') ||
            msg.includes('only request this after') ||
            msg.includes('security purposes')
        ) {
            return {
                error: 'Por seguridad, debes esperar unos segundos antes de solicitar otro código.',
            }
        }
        return {
            error: 'No pudimos enviar el correo de recuperación en este momento. Inténtalo nuevamente.',
        }
    }

    return {
        success: true,
        email: cleanEmail,
        message: 'Si el correo está registrado en Komy, te enviamos un código de verificación.',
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

    if (!cleanEmail || cleanEmail.length > 254 || !EMAIL_REGEX.test(cleanEmail)) {
        return { error: 'Correo electrónico no válido.' }
    }

    if (cleanToken.length < 6 || cleanToken.length > 8) {
        return { error: 'Ingresa el código numérico completo que llegó a tu correo (6 a 8 dígitos).' }
    }

    // Limitar intentos de verificación OTP por correo (máx. 5 cada 15 min)
    const rl = checkRateLimit(`pw-reset-verify:${cleanEmail}`, {
        limit: 5,
        windowMs: 15 * 60 * 1000,
    })
    if (!rl.allowed) {
        return {
            error: `Demasiados intentos incorrectos. Espera ${rl.retryAfterSec} segundos o solicita un nuevo código.`,
        }
    }

    const supabase = await createClient()

    const { data, error } = await supabase.auth.verifyOtp({
        email: cleanEmail,
        token: cleanToken,
        type: 'recovery',
    })

    if (error || !data?.user) {
        return {
            error: 'El código es incorrecto o ha expirado. Verifica el correo o solicita un código nuevo.',
        }
    }

    clearRateLimit(`pw-reset-verify:${cleanEmail}`)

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
        email: data.user.email || cleanEmail,
    }
}

export async function updateRecoveredPasswordAction({
    password,
    confirmPassword,
}: {
    password: string
    confirmPassword: string
}) {
    if (!password || password.length < MIN_PASSWORD_LENGTH) {
        return { error: `La nueva contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.` }
    }

    if (password.length > MAX_PASSWORD_LENGTH) {
        return { error: `La contraseña no puede superar los ${MAX_PASSWORD_LENGTH} caracteres.` }
    }

    if (password !== confirmPassword) {
        return { error: 'Las contraseñas no coinciden. Revísalas e intenta de nuevo.' }
    }

    // Exigir obligatoriamente la cookie httpOnly de recuperación activa (impide cambiar clave
    // aprovechando una sesión normal abierta sin haber verificado OTP / enlace de recuperación)
    const cookieStore = await cookies()
    if (cookieStore.get(RECOVERY_PENDING_COOKIE)?.value !== '1') {
        return {
            error: 'Tu sesión de recuperación expiró o no fue verificada. Solicita un nuevo código.',
            expired: true,
        }
    }

    const supabase = await createClient()
    const {
        data: { user },
        error: userError,
    } = await supabase.auth.getUser()

    if (userError || !user) {
        cookieStore.delete(RECOVERY_PENDING_COOKIE)
        return {
            error: 'Tu sesión de recuperación expiró. Solicita un nuevo código para continuar.',
            expired: true,
        }
    }

    const rl = checkRateLimit(`pw-reset-update:${user.id}`, {
        limit: 5,
        windowMs: 15 * 60 * 1000,
    })
    if (!rl.allowed) {
        return {
            error: `Demasiados intentos. Espera ${rl.retryAfterSec} segundos antes de intentarlo de nuevo.`,
        }
    }

    const { error } = await supabase.auth.updateUser({ password })

    if (error) {
        const msg = error.message.toLowerCase()
        if (msg.includes('different from the old password') || msg.includes('same_password')) {
            return { error: 'La nueva contraseña debe ser diferente a tu contraseña anterior.' }
        }
        if (msg.includes('weak') || msg.includes('password')) {
            return { error: `Elige una contraseña más segura (mínimo ${MIN_PASSWORD_LENGTH} caracteres).` }
        }
        return { error: 'No se pudo actualizar tu contraseña. Inténtalo nuevamente.' }
    }

    cookieStore.delete(RECOVERY_PENDING_COOKIE)
    clearRateLimit(`pw-reset-update:${user.id}`)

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
