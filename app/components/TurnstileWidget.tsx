"use client"

import { useEffect, useRef } from "react"

declare global {
    interface Window {
        turnstile?: {
            render: (
                container: HTMLElement,
                options: {
                    sitekey: string
                    theme?: "light" | "dark" | "auto"
                    language?: string
                    size?: "normal" | "compact" | "flexible"
                    action?: string
                    callback?: (token: string) => void
                    "expired-callback"?: () => void
                    "error-callback"?: () => void
                }
            ) => string
            reset: (widgetId?: string) => void
            remove: (widgetId?: string) => void
        }
    }
}

const TURNSTILE_SCRIPT_ID = "cf-turnstile-api-script"
const TURNSTILE_SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"

export const TURNSTILE_SITE_KEY = (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || "").trim()
export const IS_TURNSTILE_ENABLED = TURNSTILE_SITE_KEY.length > 0

interface TurnstileWidgetProps {
    action: "login" | "register" | "forgot-password" | "resend-otp"
    resetSignal?: number
    onToken: (token: string) => void
    onExpire?: () => void
    onError?: () => void
}

export function TurnstileWidget({
    action,
    resetSignal = 0,
    onToken,
    onExpire,
    onError,
}: TurnstileWidgetProps) {
    const containerRef = useRef<HTMLDivElement>(null)
    const widgetIdRef = useRef<string | null>(null)
    const callbacksRef = useRef({ onToken, onExpire, onError })

    useEffect(() => {
        callbacksRef.current = { onToken, onExpire, onError }
    }, [onToken, onExpire, onError])

    useEffect(() => {
        if (!IS_TURNSTILE_ENABLED) return

        let cancelled = false

        const mountWidget = () => {
            if (cancelled || !containerRef.current || !window.turnstile) return
            if (widgetIdRef.current) {
                try {
                    window.turnstile.remove(widgetIdRef.current)
                } catch {
                    // Ignorar si ya fue desmontado
                }
                widgetIdRef.current = null
            }

            widgetIdRef.current = window.turnstile.render(containerRef.current, {
                sitekey: TURNSTILE_SITE_KEY,
                theme: "light",
                language: "es",
                size: "flexible",
                action,
                callback: (token: string) => {
                    callbacksRef.current.onToken(token)
                },
                "expired-callback": () => {
                    callbacksRef.current.onToken("")
                    callbacksRef.current.onExpire?.()
                },
                "error-callback": () => {
                    callbacksRef.current.onToken("")
                    callbacksRef.current.onError?.()
                },
            })
        }

        if (window.turnstile) {
            mountWidget()
        } else {
            let script = document.getElementById(TURNSTILE_SCRIPT_ID) as HTMLScriptElement | null
            if (!script) {
                script = document.createElement("script")
                script.id = TURNSTILE_SCRIPT_ID
                script.src = TURNSTILE_SCRIPT_SRC
                script.async = true
                script.defer = true
                document.head.appendChild(script)
            }

            const onLoad = () => mountWidget()
            script.addEventListener("load", onLoad)

            // Fallback por si el script ya terminó de cargar antes de registrar el listener
            const poll = window.setInterval(() => {
                if (window.turnstile) {
                    window.clearInterval(poll)
                    mountWidget()
                }
            }, 150)

            return () => {
                cancelled = true
                window.clearInterval(poll)
                script?.removeEventListener("load", onLoad)
                if (widgetIdRef.current && window.turnstile) {
                    try {
                        window.turnstile.remove(widgetIdRef.current)
                    } catch {
                        // Ignorar
                    }
                    widgetIdRef.current = null
                }
            }
        }

        return () => {
            cancelled = true
            if (widgetIdRef.current && window.turnstile) {
                try {
                    window.turnstile.remove(widgetIdRef.current)
                } catch {
                    // Ignorar
                }
                widgetIdRef.current = null
            }
        }
    }, [action])

    // Los tokens de Turnstile son de un solo uso: resetear cuando el formulario lo pida
    useEffect(() => {
        if (!IS_TURNSTILE_ENABLED || resetSignal === 0) return
        if (widgetIdRef.current && window.turnstile) {
            try {
                callbacksRef.current.onToken("")
                window.turnstile.reset(widgetIdRef.current)
            } catch {
                // Ignorar
            }
        }
    }, [resetSignal])

    if (!IS_TURNSTILE_ENABLED) return null

    return (
        <div className="flex flex-col items-center justify-center py-1">
            <div ref={containerRef} className="w-full min-h-[65px] flex items-center justify-center" />
        </div>
    )
}
