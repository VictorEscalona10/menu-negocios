// app/auth/callback/route.ts
import { createClient } from '@/utils/supabase/server'
import { NextResponse } from 'next/server'

export async function GET(request: Request) {
    const { searchParams, origin } = new URL(request.url)
    const code = searchParams.get('code')
    const token_hash = searchParams.get('token_hash')
    const type = searchParams.get('type')
    const rawNext = searchParams.get('next') ?? '/dashboard'
    // Evitar Open Redirect: asegurar que sea una ruta relativa válida que empiece con un solo '/'
    const safeNext =
        rawNext.startsWith('/') && !rawNext.startsWith('//') && !rawNext.includes('\\')
            ? rawNext
            : '/dashboard'

    const supabase = await createClient()

    const buildRedirect = (targetPath: string, setRecoveryCookie: boolean) => {
        const response = NextResponse.redirect(new URL(targetPath, origin))
        if (setRecoveryCookie) {
            response.cookies.set('komy_recovery_pending', '1', {
                httpOnly: true,
                sameSite: 'lax',
                secure: process.env.NODE_ENV === 'production',
                maxAge: 900,
                path: '/',
            })
        }
        return response
    }

    // 1. Manejar flujo PKCE con code (enlace de confirmación o recuperación)
    if (code) {
        const { data, error } = await supabase.auth.exchangeCodeForSession(code)
        if (!error) {
            // Solo activar la cookie de recuperación si realmente hubo una solicitud de recovery reciente
            const recoverySentAt = data.user?.recovery_sent_at
                ? new Date(data.user.recovery_sent_at).getTime()
                : 0
            const isRecentRecovery =
                recoverySentAt > 0 && Date.now() - recoverySentAt < 60 * 60 * 1000
            const isRecovery =
                type === 'recovery' ||
                (safeNext === '/forgot-password?step=reset' && isRecentRecovery)
            return buildRedirect(isRecovery ? '/forgot-password?step=reset' : safeNext, isRecovery)
        }
    }

    // 2. Manejar flujo con token_hash y type
    if (token_hash && type) {
        const { error } = await supabase.auth.verifyOtp({
            type: type as 'signup' | 'recovery' | 'invite' | 'magiclink' | 'email_change' | 'email',
            token_hash,
        })
        if (!error) {
            const isRecovery = type === 'recovery'
            return buildRedirect(isRecovery ? '/forgot-password?step=reset' : safeNext, isRecovery)
        }
    }

    // En caso de enlace inválido o expirado (código fijo para evitar content spoofing en /login)
    return NextResponse.redirect(`${origin}/login?error=invalid_link`)
}
