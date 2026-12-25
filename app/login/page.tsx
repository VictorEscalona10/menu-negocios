// app/login/page.tsx
import { LoginForm } from "./LoginForm"

// Whitelist de mensajes permitidos por código en query string (previene content spoofing)
const LOGIN_ERROR_MESSAGES: Record<string, string> = {
    invalid_link: "El enlace de verificación no es válido o ha expirado.",
    session_expired: "Tu sesión expiró. Por favor, inicia sesión nuevamente.",
}

export default async function LoginPage({
    searchParams,
}: {
    searchParams: Promise<{ error?: string }>
}) {
    const params = await searchParams
    const initialMessage = params?.error ? LOGIN_ERROR_MESSAGES[params.error] : undefined
    return (
        <div className="flex-1 flex flex-col w-full px-4 sm:px-8 sm:max-w-md justify-center gap-2 mx-auto min-h-screen">
            <LoginForm initialMessage={initialMessage} />
        </div>
    )
}
