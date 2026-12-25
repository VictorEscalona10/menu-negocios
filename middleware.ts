// middleware.ts
import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

function hasSupabaseAuthCookie(request: NextRequest): boolean {
    return request.cookies.getAll().some((c) => c.name.startsWith('sb-'))
}

export async function middleware(request: NextRequest) {
    const pathname = request.nextUrl.pathname

    const isProtectedAppRoute =
        pathname.startsWith('/dashboard') || pathname.startsWith('/onboarding')
    const isAuthRoute =
        pathname.startsWith('/login') ||
        pathname.startsWith('/register') ||
        pathname.startsWith('/forgot-password')
    const isApiRoute = pathname.startsWith('/api/')

    // Optimización y anti-amplificación: en páginas públicas (/, /menu/*, /mesero/*, /privacidad, /terminos)
    // sin cookies de sesión de Supabase, no consultar supabase.auth.getUser() en cada hit.
    if (!isProtectedAppRoute && !isAuthRoute && !isApiRoute && !hasSupabaseAuthCookie(request)) {
        return NextResponse.next({
            request: { headers: request.headers },
        })
    }

    let response = NextResponse.next({
        request: {
            headers: request.headers,
        },
    })

    const supabase = createServerClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
        {
            cookies: {
                getAll() {
                    return request.cookies.getAll()
                },
                setAll(cookiesToSet) {
                    cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
                    response = NextResponse.next({
                        request: {
                            headers: request.headers,
                        },
                    })
                    cookiesToSet.forEach(({ name, value, options }) =>
                        response.cookies.set(name, value, options)
                    )
                },
            },
        }
    )

    // Obtenemos y refrescamos el usuario actual
    const {
        data: { user },
    } = await supabase.auth.getUser()

    const isRecoveryPending = request.cookies.get('komy_recovery_pending')?.value === '1'

    // Si el usuario está en medio de una recuperación de contraseña verificada,
    // bloquear también /api/* y redirigir rutas del panel hasta que termine de cambiar su clave.
    if (user && isRecoveryPending) {
        if (isApiRoute && !pathname.startsWith('/api/webhooks/')) {
            return NextResponse.json(
                { error: 'Debes completar el cambio de contraseña antes de continuar.' },
                { status: 403 }
            )
        }
        if (
            isProtectedAppRoute ||
            pathname.startsWith('/login') ||
            pathname.startsWith('/register')
        ) {
            return NextResponse.redirect(new URL('/forgot-password?step=reset', request.url))
        }
    }

    // Proteger todas las rutas que empiecen con /dashboard o /onboarding
    if (isProtectedAppRoute && !user) {
        return NextResponse.redirect(new URL('/login', request.url))
    }

    // Si el usuario ya está logueado y trata de entrar al login o registro, lo mandamos al dashboard
    if ((pathname.startsWith('/login') || pathname.startsWith('/register')) && user) {
        return NextResponse.redirect(new URL('/dashboard', request.url))
    }

    return response
}

export const config = {
    matcher: [
        /*
         * Ejecutar en todas las rutas de la app excepto assets estáticos e imágenes,
         * para garantizar que las sesiones de Supabase se refresquen y no expiren
         * silenciosamente mientras el usuario navega por la app.
         */
        '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
    ],
}
