// app/forgot-password/page.tsx
import type { Metadata } from "next"
import { cookies } from "next/headers"
import { createClient } from "@/utils/supabase/server"
import { ForgotPasswordForm } from "./ForgotPasswordForm"

export const metadata: Metadata = {
    title: "Recuperar contraseña | Komy",
    description: "Restablece el acceso a tu cuenta de Komy mediante código de verificación.",
}

export default async function ForgotPasswordPage() {
    const supabase = await createClient()
    const {
        data: { user },
    } = await supabase.auth.getUser()

    const cookieStore = await cookies()
    const hasPendingRecovery = cookieStore.get("komy_recovery_pending")?.value === "1"

    // Solo entrar directo al paso de nueva contraseña si existe una sesión verificada
    // Y la cookie httpOnly `komy_recovery_pending` emitida tras validar el OTP o enlace de recuperación.
    const startAtReset = Boolean(user && hasPendingRecovery)

    return (
        <div className="flex-1 flex flex-col w-full px-4 sm:px-8 sm:max-w-md justify-center gap-2 mx-auto min-h-screen py-8">
            <ForgotPasswordForm
                initialEmail={startAtReset ? user?.email || "" : ""}
                initialStep={startAtReset ? "reset" : "email"}
            />
        </div>
    )
}
