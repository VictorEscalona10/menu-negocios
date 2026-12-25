"use client"

import { useState, useEffect, useRef } from "react"
import Link from "next/link"
import {
    Mail,
    Lock,
    KeyRound,
    ShieldCheck,
    Eye,
    EyeOff,
    ArrowRight,
    ArrowLeft,
    RefreshCw,
    CheckCircle2,
    AlertCircle,
    Check,
} from "lucide-react"
import {
    requestPasswordResetOtpAction,
    verifyRecoveryOtpAction,
    updateRecoveredPasswordAction,
    cancelPasswordRecoveryAction,
    signOut,
} from "@/src/actions/auth"
import { TurnstileWidget, IS_TURNSTILE_ENABLED } from "@/app/components/TurnstileWidget"

type RecoveryStep = "email" | "verify" | "reset" | "success"

const STEPS: Array<{ id: Exclude<RecoveryStep, "success">; label: string }> = [
    { id: "email", label: "Correo" },
    { id: "verify", label: "Código" },
    { id: "reset", label: "Nueva clave" },
]

function getPasswordStrength(pw: string): { score: 0 | 1 | 2 | 3; label: string; color: string } {
    if (!pw) return { score: 0, label: "", color: "bg-zinc-200" }
    let points = 0
    if (pw.length >= 8) points += 1
    if (pw.length >= 12 || (/[A-Z]/.test(pw) && /[a-z]/.test(pw))) points += 1
    if (/[0-9]/.test(pw) && /[^A-Za-z0-9]/.test(pw)) points += 1

    if (points <= 1) return { score: 1, label: "Básica", color: "bg-amber-500" }
    if (points === 2) return { score: 2, label: "Buena", color: "bg-zinc-900" }
    return { score: 3, label: "Fuerte", color: "bg-emerald-500" }
}

export function ForgotPasswordForm({
    initialEmail = "",
    initialStep = "email",
}: {
    initialEmail?: string
    initialStep?: "email" | "reset"
}) {
    const [step, setStep] = useState<RecoveryStep>(initialStep)
    const [email, setEmail] = useState(initialEmail)
    const [otpCode, setOtpCode] = useState("")
    const [password, setPassword] = useState("")
    const [confirmPassword, setConfirmPassword] = useState("")
    const [honeypot, setHoneypot] = useState("")
    const [captchaToken, setCaptchaToken] = useState("")
    const [captchaReset, setCaptchaReset] = useState(0)
    const [resendCaptchaToken, setResendCaptchaToken] = useState("")
    const [resendCaptchaReset, setResendCaptchaReset] = useState(0)

    const [showPassword, setShowPassword] = useState(false)
    const [showConfirmPassword, setShowConfirmPassword] = useState(false)
    const [isPending, setIsPending] = useState(false)
    const [isCancelling, setIsCancelling] = useState(false)
    const [errorMsg, setErrorMsg] = useState("")
    const [infoMsg, setInfoMsg] = useState("")
    const [cooldown, setCooldown] = useState(0)

    const otpInputRef = useRef<HTMLInputElement>(null)
    const passwordInputRef = useRef<HTMLInputElement>(null)

    // Leer email pre-llenado desde sessionStorage (sin exponer PII en la URL)
    useEffect(() => {
        if (initialEmail || initialStep !== "email") return
        try {
            const saved = window.sessionStorage.getItem("komy_recovery_email")
            if (saved) {
                setEmail(saved)
                window.sessionStorage.removeItem("komy_recovery_email")
            }
        } catch {
            // Ignorar si sessionStorage no está disponible
        }
    }, [initialEmail, initialStep])

    useEffect(() => {
        if (cooldown <= 0) return
        const timer = setInterval(() => {
            setCooldown((prev) => Math.max(0, prev - 1))
        }, 1000)
        return () => clearInterval(timer)
    }, [cooldown])

    useEffect(() => {
        if (step === "verify") {
            otpInputRef.current?.focus()
        } else if (step === "reset") {
            passwordInputRef.current?.focus()
        }
    }, [step])

    const currentStepIndex =
        step === "email" ? 0 : step === "verify" ? 1 : step === "reset" ? 2 : 3

    const strength = getPasswordStrength(password)
    const passwordsMatch = confirmPassword.length > 0 && password === confirmPassword

    // Paso 1: Solicitar envío de código OTP por correo
    const handleRequestOtp = async (e: React.FormEvent<HTMLFormElement>) => {
        e.preventDefault()
        setErrorMsg("")
        setInfoMsg("")

        const cleanEmail = email.trim().toLowerCase()
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
        if (!cleanEmail || !emailRegex.test(cleanEmail)) {
            setErrorMsg("Ingresa un correo electrónico válido (ejemplo: tu@negocio.com).")
            return
        }

        if (IS_TURNSTILE_ENABLED && !captchaToken) {
            setErrorMsg("Completa la verificación de seguridad antes de continuar.")
            return
        }

        setIsPending(true)
        try {
            const res = await requestPasswordResetOtpAction({
                email: cleanEmail,
                captchaToken: captchaToken || undefined,
                honeypot,
            })
            if (res?.error) {
                setErrorMsg(res.error)
                setCaptchaReset((n) => n + 1)
            } else if (res?.success) {
                setEmail(cleanEmail)
                setOtpCode("")
                setResendCaptchaToken("")
                setStep("verify")
                setCooldown(60)
                setInfoMsg(res.message || "Código enviado. Revisa tu bandeja de entrada o spam.")
            }
        } catch {
            setErrorMsg("Ocurrió un error al enviar el código. Inténtalo nuevamente.")
            setCaptchaReset((n) => n + 1)
        } finally {
            setIsPending(false)
        }
    }

    // Reenviar OTP en Paso 2
    const handleResendOtp = async () => {
        if (cooldown > 0 || isPending) return
        if (IS_TURNSTILE_ENABLED && !resendCaptchaToken) {
            setErrorMsg("Completa la verificación de seguridad para reenviar el código.")
            return
        }
        setErrorMsg("")
        setInfoMsg("")
        setIsPending(true)

        try {
            const res = await requestPasswordResetOtpAction({
                email: email.trim().toLowerCase(),
                captchaToken: resendCaptchaToken || undefined,
                honeypot,
            })
            if (res?.error) {
                setErrorMsg(res.error)
                setResendCaptchaReset((n) => n + 1)
            } else {
                setCooldown(60)
                setResendCaptchaReset((n) => n + 1)
                setInfoMsg("Enviamos un nuevo código a tu correo.")
            }
        } catch {
            setErrorMsg("No se pudo reenviar el código. Inténtalo nuevamente.")
            setResendCaptchaReset((n) => n + 1)
        } finally {
            setIsPending(false)
        }
    }

    // Paso 2: Verificar código OTP de recuperación
    const handleVerifyOtp = async (e: React.FormEvent<HTMLFormElement>) => {
        e.preventDefault()
        setErrorMsg("")
        setInfoMsg("")

        const cleanCode = otpCode.replace(/\D/g, "")
        if (cleanCode.length < 6 || cleanCode.length > 8) {
            setErrorMsg("Introduce el código numérico completo que recibiste en tu correo.")
            return
        }

        setIsPending(true)
        try {
            const res = await verifyRecoveryOtpAction({
                email: email.trim().toLowerCase(),
                token: cleanCode,
            })

            if (res?.error) {
                setErrorMsg(res.error)
            } else if (res?.success) {
                if (res.email) setEmail(res.email)
                setStep("reset")
                setInfoMsg("Identidad verificada. Ahora elige tu nueva contraseña.")
            }
        } catch {
            setErrorMsg("Código inválido o expirado. Solicita uno nuevo e intenta otra vez.")
        } finally {
            setIsPending(false)
        }
    }

    // Paso 3: Guardar nueva contraseña
    const handleUpdatePassword = async (e: React.FormEvent<HTMLFormElement>) => {
        e.preventDefault()
        setErrorMsg("")
        setInfoMsg("")

        if (password.length < 8) {
            setErrorMsg("La nueva contraseña debe tener al menos 8 caracteres.")
            return
        }

        if (password !== confirmPassword) {
            setErrorMsg("Las contraseñas no coinciden. Revísalas antes de continuar.")
            return
        }

        setIsPending(true)
        try {
            const res = await updateRecoveredPasswordAction({
                password,
                confirmPassword,
            })

            if (res?.error) {
                setErrorMsg(res.error)
                if (res.expired) {
                    setStep("email")
                }
            } else if (res?.success) {
                setPassword("")
                setConfirmPassword("")
                setStep("success")
            }
        } catch {
            setErrorMsg("No pudimos guardar tu nueva contraseña. Inténtalo de nuevo.")
        } finally {
            setIsPending(false)
        }
    }

    const isNextRedirectError = (err: unknown) => {
        if (!err || typeof err !== "object") return false
        const e = err as { message?: string; digest?: string }
        return Boolean(e.message?.includes("NEXT_REDIRECT") || e.digest?.startsWith("NEXT_REDIRECT"))
    }

    const handleCancelRecovery = async () => {
        if (isCancelling) return
        setIsCancelling(true)
        try {
            await cancelPasswordRecoveryAction()
        } catch (err: unknown) {
            if (isNextRedirectError(err)) throw err
            setIsCancelling(false)
        }
    }

    const handleSignOutToLogin = async () => {
        setIsPending(true)
        try {
            await signOut()
        } catch (err: unknown) {
            if (isNextRedirectError(err)) throw err
            setIsPending(false)
        }
    }

    return (
        <div className="flex-1 flex flex-col w-full justify-center text-foreground bg-white p-8 sm:p-10 rounded-[2.5rem] shadow-[0_8px_30px_rgb(0,0,0,0.04)] border border-zinc-100">
            {/* Cabecera Komy */}
            <div className="text-center mb-4">
                <Link href="/" className="inline-flex items-center gap-2 group mb-5">
                    <div className="w-9 h-9 rounded-xl bg-[#1D1D1F] flex items-center justify-center text-white font-black text-sm shadow-sm group-hover:scale-105 transition-transform duration-200">
                        K
                    </div>
                    <span className="font-extrabold text-2xl tracking-tight text-[#1D1D1F]">
                        komy<span className="text-[#FF453A]">.</span>
                    </span>
                </Link>

                {/* Indicador de pasos (oculto en pantalla de éxito final) */}
                {step !== "success" && (
                    <div className="flex items-center justify-center gap-2 mb-5" aria-label="Progreso de recuperación">
                        {STEPS.map((item, index) => {
                            const isCompleted = index < currentStepIndex
                            const isActive = index === currentStepIndex
                            return (
                                <div key={item.id} className="flex items-center gap-2">
                                    <div className="flex items-center gap-1.5">
                                        <span
                                            className={`w-5 h-5 rounded-full text-[11px] font-bold flex items-center justify-center transition-colors ${
                                                isCompleted
                                                    ? "bg-emerald-500 text-white"
                                                    : isActive
                                                    ? "bg-[#1D1D1F] text-white"
                                                    : "bg-zinc-100 text-zinc-400"
                                            }`}
                                        >
                                            {isCompleted ? <Check className="w-3 h-3 stroke-[3]" /> : index + 1}
                                        </span>
                                        <span
                                            className={`text-xs font-bold transition-colors ${
                                                isActive
                                                    ? "text-zinc-900"
                                                    : isCompleted
                                                    ? "text-emerald-700"
                                                    : "text-zinc-400"
                                            }`}
                                        >
                                            {item.label}
                                        </span>
                                    </div>
                                    {index < STEPS.length - 1 && (
                                        <div
                                            className={`w-4 h-px transition-colors ${
                                                isCompleted ? "bg-emerald-400" : "bg-zinc-200"
                                            }`}
                                        />
                                    )}
                                </div>
                            )
                        })}
                    </div>
                )}

                {/* Título contextual por paso */}
                {step === "email" && (
                    <>
                        <div className="w-12 h-12 rounded-2xl bg-zinc-100 flex items-center justify-center mx-auto mb-3 text-zinc-900">
                            <KeyRound className="w-6 h-6 stroke-[2]" />
                        </div>
                        <h1 className="text-2xl sm:text-3xl font-black text-zinc-900 tracking-tight">
                            Recupera tu acceso
                        </h1>
                        <p className="text-zinc-500 font-medium mt-1.5 text-sm leading-relaxed">
                            Te enviaremos un código de verificación por correo para restablecer tu contraseña.
                        </p>
                    </>
                )}

                {step === "verify" && (
                    <>
                        <div className="w-12 h-12 rounded-2xl bg-zinc-100 flex items-center justify-center mx-auto mb-3 text-zinc-900">
                            <Mail className="w-6 h-6 stroke-[2]" />
                        </div>
                        <h1 className="text-2xl sm:text-3xl font-black text-zinc-900 tracking-tight">
                            Ingresa el código
                        </h1>
                        <p className="text-zinc-500 font-medium mt-1.5 text-xs sm:text-sm leading-relaxed max-w-sm mx-auto">
                            Enviamos un código de verificación a{" "}
                            <strong className="text-zinc-900 font-semibold break-all">{email}</strong>.
                        </p>
                    </>
                )}

                {step === "reset" && (
                    <>
                        <div className="w-12 h-12 rounded-2xl bg-emerald-50 border border-emerald-100 flex items-center justify-center mx-auto mb-3 text-emerald-700">
                            <ShieldCheck className="w-6 h-6 stroke-[2]" />
                        </div>
                        <h1 className="text-2xl sm:text-3xl font-black text-zinc-900 tracking-tight">
                            Nueva contraseña
                        </h1>
                        <p className="text-zinc-500 font-medium mt-1.5 text-xs sm:text-sm leading-relaxed">
                            {email ? (
                                <>
                                    Crea una clave nueva para{" "}
                                    <strong className="text-zinc-900 font-semibold break-all">{email}</strong>.
                                </>
                            ) : (
                                "Elige una contraseña segura para volver a entrar a tu panel."
                            )}
                        </p>
                    </>
                )}

                {step === "success" && (
                    <>
                        <div className="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center justify-center mx-auto mb-4 text-emerald-600">
                            <CheckCircle2 className="w-8 h-8 stroke-[2]" />
                        </div>
                        <h1 className="text-2xl sm:text-3xl font-black text-zinc-900 tracking-tight">
                            ¡Contraseña actualizada!
                        </h1>
                        <p className="text-zinc-500 font-medium mt-2 text-sm leading-relaxed">
                            Tu clave se guardó correctamente y cerramos sesiones activas en otros dispositivos.
                        </p>
                    </>
                )}
            </div>

            {/* ════════════════════════════════════════════════
                PASO 1: INGRESAR CORREO
               ════════════════════════════════════════════════ */}
            {step === "email" && (
                <form onSubmit={handleRequestOtp} className="space-y-4 mt-1">
                    <div className="space-y-1.5">
                        <label className="text-sm font-bold text-zinc-800 ml-1" htmlFor="recovery-email">
                            Correo electrónico
                        </label>
                        <div className="relative">
                            <input
                                id="recovery-email"
                                name="email"
                                type="email"
                                autoComplete="email"
                                value={email}
                                onChange={(e) => setEmail(e.target.value)}
                                placeholder="tu@negocio.com"
                                className="w-full bg-zinc-50 border border-zinc-200 rounded-2xl pl-12 pr-5 py-3.5 text-zinc-900 outline-none focus:ring-2 focus:ring-black focus:border-black transition-all font-medium placeholder-zinc-400 text-sm sm:text-base"
                                required
                            />
                            <div className="absolute inset-y-0 left-4 flex items-center pointer-events-none">
                                <Mail className="w-5 h-5 text-zinc-400" />
                            </div>
                        </div>
                    </div>

                    {/* Honeypot invisible anti-bot */}
                    <input
                        type="text"
                        name="website"
                        value={honeypot}
                        onChange={(e) => setHoneypot(e.target.value)}
                        tabIndex={-1}
                        autoComplete="off"
                        aria-hidden="true"
                        className="hidden"
                    />

                    <TurnstileWidget
                        action="forgot-password"
                        resetSignal={captchaReset}
                        onToken={setCaptchaToken}
                    />

                    <button
                        type="submit"
                        disabled={isPending || (IS_TURNSTILE_ENABLED && !captchaToken)}
                        className="w-full bg-black text-white rounded-2xl px-4 py-4 text-sm font-bold shadow-sm hover:bg-zinc-800 hover:-translate-y-0.5 active:scale-[0.98] transition-all disabled:opacity-60 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                    >
                        {isPending ? (
                            <>
                                <RefreshCw className="w-4 h-4 animate-spin" />
                                <span>Enviando código...</span>
                            </>
                        ) : (
                            <>
                                <span>Enviar código por correo</span>
                                <ArrowRight className="w-4 h-4" />
                            </>
                        )}
                    </button>
                </form>
            )}

            {/* ════════════════════════════════════════════════
                PASO 2: VERIFICAR CÓDIGO OTP
               ════════════════════════════════════════════════ */}
            {step === "verify" && (
                <form onSubmit={handleVerifyOtp} className="space-y-5 mt-1">
                    <div className="space-y-2.5">
                        <label
                            className="text-xs font-bold text-zinc-700 uppercase tracking-wider block text-center"
                            htmlFor="recovery-otp-input"
                        >
                            Código de verificación
                        </label>
                        <div className="relative max-w-[320px] mx-auto">
                            <input
                                ref={otpInputRef}
                                id="recovery-otp-input"
                                type="text"
                                inputMode="numeric"
                                autoComplete="one-time-code"
                                maxLength={8}
                                value={otpCode}
                                onChange={(e) => {
                                    const val = e.target.value.replace(/\D/g, "").slice(0, 8)
                                    setOtpCode(val)
                                }}
                                onPaste={(e) => {
                                    const pasted = e.clipboardData.getData("text").replace(/\D/g, "").slice(0, 8)
                                    if (pasted) {
                                        e.preventDefault()
                                        setOtpCode(pasted)
                                    }
                                }}
                                placeholder="000000"
                                className="w-full bg-zinc-50 border-2 border-zinc-200 focus:border-black rounded-2xl py-4 px-3 text-center font-mono text-2xl sm:text-3xl font-extrabold tracking-[0.22em] text-zinc-900 outline-none transition-all shadow-inner focus:bg-white placeholder:text-zinc-300"
                                required
                            />
                        </div>
                        <p className="text-xs text-zinc-400 text-center font-medium">
                            Copia el código numérico de tu correo (revisa también spam).
                        </p>
                    </div>

                    <button
                        type="submit"
                        disabled={isPending || otpCode.length < 6}
                        className="w-full bg-black text-white rounded-2xl px-4 py-4 text-sm font-bold shadow-sm hover:bg-zinc-800 hover:-translate-y-0.5 active:scale-[0.98] transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                    >
                        {isPending ? (
                            <>
                                <RefreshCw className="w-4 h-4 animate-spin" />
                                <span>Verificando código...</span>
                            </>
                        ) : (
                            <>
                                <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                                <span>Verificar código</span>
                            </>
                        )}
                    </button>

                    {IS_TURNSTILE_ENABLED && cooldown === 0 && (
                        <TurnstileWidget
                            action="resend-otp"
                            resetSignal={resendCaptchaReset}
                            onToken={setResendCaptchaToken}
                        />
                    )}

                    <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-2 text-xs text-zinc-500 font-semibold border-t border-zinc-100">
                        <button
                            type="button"
                            onClick={() => {
                                setStep("email")
                                setErrorMsg("")
                                setInfoMsg("")
                                setCaptchaReset((n) => n + 1)
                            }}
                            className="inline-flex items-center gap-1.5 text-zinc-600 hover:text-black transition-colors cursor-pointer"
                        >
                            <ArrowLeft className="w-3.5 h-3.5" />
                            <span>Cambiar correo</span>
                        </button>

                        <button
                            type="button"
                            onClick={handleResendOtp}
                            disabled={cooldown > 0 || isPending || (IS_TURNSTILE_ENABLED && !resendCaptchaToken)}
                            className={`inline-flex items-center gap-1.5 transition-colors ${
                                cooldown > 0 || (IS_TURNSTILE_ENABLED && !resendCaptchaToken)
                                    ? "text-zinc-400 cursor-not-allowed"
                                    : "text-zinc-900 hover:underline cursor-pointer"
                            }`}
                        >
                            <RefreshCw className={`w-3.5 h-3.5 ${isPending ? "animate-spin" : ""}`} />
                            <span>
                                {cooldown > 0 ? `Reenviar en ${cooldown}s` : "Reenviar código"}
                            </span>
                        </button>
                    </div>
                </form>
            )}

            {/* ════════════════════════════════════════════════
                PASO 3: CREAR NUEVA CONTRASEÑA
               ════════════════════════════════════════════════ */}
            {step === "reset" && (
                <form onSubmit={handleUpdatePassword} className="space-y-4 mt-1">
                    {/* Nueva contraseña */}
                    <div className="space-y-1.5">
                        <div className="flex items-center justify-between ml-1">
                            <label className="text-sm font-bold text-zinc-800" htmlFor="new-password">
                                Nueva contraseña
                            </label>
                            {strength.score > 0 && (
                                <span className="text-[11px] font-bold text-zinc-500">
                                    Seguridad: <span className="text-zinc-900">{strength.label}</span>
                                </span>
                            )}
                        </div>
                        <div className="relative">
                            <input
                                ref={passwordInputRef}
                                id="new-password"
                                name="password"
                                type={showPassword ? "text" : "password"}
                                autoComplete="new-password"
                                value={password}
                                onChange={(e) => setPassword(e.target.value)}
                                placeholder="Mínimo 8 caracteres"
                                minLength={8}
                                required
                                className="w-full bg-zinc-50 border border-zinc-200 rounded-2xl pl-12 pr-12 py-3.5 text-zinc-900 outline-none focus:ring-2 focus:ring-black focus:border-black transition-all font-medium placeholder-zinc-400 text-sm sm:text-base"
                            />
                            <div className="absolute inset-y-0 left-4 flex items-center pointer-events-none">
                                <Lock className="w-5 h-5 text-zinc-400" />
                            </div>
                            <button
                                type="button"
                                onClick={() => setShowPassword(!showPassword)}
                                tabIndex={-1}
                                aria-label={showPassword ? "Ocultar contraseña" : "Mostrar contraseña"}
                                className="absolute inset-y-0 right-4 flex items-center text-zinc-400 hover:text-zinc-600 transition-colors focus:outline-none"
                            >
                                {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                            </button>
                        </div>

                        {/* Barra de fuerza sutil */}
                        {password.length > 0 && (
                            <div className="grid grid-cols-3 gap-1.5 pt-1 px-1">
                                {[1, 2, 3].map((bar) => (
                                    <div
                                        key={bar}
                                        className={`h-1 rounded-full transition-colors ${
                                            strength.score >= bar ? strength.color : "bg-zinc-200"
                                        }`}
                                    />
                                ))}
                            </div>
                        )}
                    </div>

                    {/* Confirmar nueva contraseña */}
                    <div className="space-y-1.5">
                        <label className="text-sm font-bold text-zinc-800 ml-1" htmlFor="confirm-new-password">
                            Confirmar contraseña
                        </label>
                        <div className="relative">
                            <input
                                id="confirm-new-password"
                                name="confirmPassword"
                                type={showConfirmPassword ? "text" : "password"}
                                autoComplete="new-password"
                                value={confirmPassword}
                                onChange={(e) => setConfirmPassword(e.target.value)}
                                placeholder="Repite tu nueva contraseña"
                                minLength={8}
                                required
                                className="w-full bg-zinc-50 border border-zinc-200 rounded-2xl pl-12 pr-12 py-3.5 text-zinc-900 outline-none focus:ring-2 focus:ring-black focus:border-black transition-all font-medium placeholder-zinc-400 text-sm sm:text-base"
                            />
                            <div className="absolute inset-y-0 left-4 flex items-center pointer-events-none">
                                <Lock className="w-5 h-5 text-zinc-400" />
                            </div>
                            <button
                                type="button"
                                onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                                tabIndex={-1}
                                aria-label={showConfirmPassword ? "Ocultar confirmación" : "Mostrar confirmación"}
                                className="absolute inset-y-0 right-4 flex items-center text-zinc-400 hover:text-zinc-600 transition-colors focus:outline-none"
                            >
                                {showConfirmPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                            </button>
                        </div>

                        {/* Requisitos rápidos */}
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 px-1 text-xs font-medium">
                            <span
                                className={`inline-flex items-center gap-1 transition-colors ${
                                    password.length >= 8 ? "text-emerald-700" : "text-zinc-400"
                                }`}
                            >
                                <Check className="w-3.5 h-3.5" />
                                Mínimo 8 caracteres
                            </span>
                            <span
                                className={`inline-flex items-center gap-1 transition-colors ${
                                    passwordsMatch ? "text-emerald-700" : "text-zinc-400"
                                }`}
                            >
                                <Check className="w-3.5 h-3.5" />
                                Coinciden
                            </span>
                        </div>
                    </div>

                    <button
                        type="submit"
                        disabled={isPending || password.length < 8 || password !== confirmPassword}
                        className="w-full bg-black text-white rounded-2xl px-4 py-4 text-sm font-bold shadow-sm hover:bg-zinc-800 hover:-translate-y-0.5 active:scale-[0.98] transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2 mt-1"
                    >
                        {isPending ? (
                            <>
                                <RefreshCw className="w-4 h-4 animate-spin" />
                                <span>Guardando contraseña...</span>
                            </>
                        ) : (
                            <>
                                <ShieldCheck className="w-4 h-4 text-emerald-400" />
                                <span>Guardar nueva contraseña</span>
                            </>
                        )}
                    </button>

                    <div className="text-center pt-1">
                        <button
                            type="button"
                            onClick={handleCancelRecovery}
                            disabled={isCancelling || isPending}
                            className="text-xs font-semibold text-zinc-500 hover:text-zinc-900 transition-colors cursor-pointer disabled:opacity-50"
                        >
                            {isCancelling ? "Cancelando..." : "Cancelar y volver al inicio de sesión"}
                        </button>
                    </div>
                </form>
            )}

            {/* ════════════════════════════════════════════════
                PASO 4: CONFIRMACIÓN FINAL
               ════════════════════════════════════════════════ */}
            {step === "success" && (
                <div className="space-y-3 mt-3">
                    <Link
                        href="/dashboard"
                        className="w-full bg-black text-white rounded-2xl px-4 py-4 text-sm font-bold shadow-sm hover:bg-zinc-800 hover:-translate-y-0.5 active:scale-[0.98] transition-all flex items-center justify-center gap-2"
                    >
                        <span>Entrar a mi Panel</span>
                        <ArrowRight className="w-4 h-4" />
                    </Link>

                    <button
                        type="button"
                        onClick={handleSignOutToLogin}
                        disabled={isPending}
                        className="w-full bg-zinc-50 hover:bg-zinc-100 text-zinc-700 border border-zinc-200 rounded-2xl px-4 py-3.5 text-sm font-bold transition-all cursor-pointer disabled:opacity-60"
                    >
                        {isPending ? "Redirigiendo..." : "Cerrar sesión e iniciar manualmente"}
                    </button>
                </div>
            )}

            {/* Alertas */}
            {errorMsg && (
                <div className="bg-red-50 text-red-800 py-3.5 px-4 rounded-xl border border-red-200 flex items-start gap-3 mt-4 text-xs sm:text-sm animate-in fade-in slide-in-from-top-1">
                    <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
                    <span className="font-semibold leading-relaxed">{errorMsg}</span>
                </div>
            )}

            {infoMsg && !errorMsg && step !== "success" && (
                <div className="bg-emerald-50 text-emerald-800 py-3 px-4 rounded-xl border border-emerald-200 flex items-start gap-2.5 mt-4 text-xs font-semibold animate-in fade-in slide-in-from-top-1">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    <span className="leading-relaxed">{infoMsg}</span>
                </div>
            )}

            {/* Footer hacia Login */}
            {step !== "success" && step !== "reset" && (
                <div className="text-center pt-4 mt-4 border-t border-zinc-100">
                    <p className="text-sm text-zinc-500 font-medium">
                        ¿Recordaste tu contraseña?{" "}
                        <Link href="/login" className="text-black font-bold hover:underline transition-all">
                            Volver a iniciar sesión
                        </Link>
                    </p>
                </div>
            )}
        </div>
    )
}
