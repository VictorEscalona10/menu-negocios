// lib/vexpay.ts
// Cliente VEXPay server-side — NUNCA importar desde componentes client
import VexPay, { WebhookEvent, PaymentWebhookData } from '@vexpay/node'

/**
 * Bandera maestra para activar/desactivar la pasarela VEXPay.
 * Mientras sea false, los planes se gestionan manualmente desde Komy Admin.
 */
export const VEXPAY_ENABLED = false

let _vexpayClient: VexPay | null = null

/**
 * Instanciación perezosa del cliente VEXPay.
 * Evita errores en tiempo de build/deploy cuando VEXPAY_API_KEY no existe en .env.
 */
export function getVexpayClient(): VexPay {
  if (!VEXPAY_ENABLED) {
    throw new Error('VEXPay está desactivado temporalmente.')
  }
  const apiKey = process.env.VEXPAY_API_KEY?.trim()
  if (!apiKey) {
    throw new Error('[VEXPay] VEXPAY_API_KEY no está configurada en .env')
  }
  if (!_vexpayClient) {
    _vexpayClient = new VexPay(apiKey)
  }
  return _vexpayClient
}

export type { WebhookEvent, PaymentWebhookData }

export interface NormalizedWebhookData {
  paymentId?: string
  reference?: string
  status?: string
  usdAmount?: number
  vesAmount?: number
  bcvRate?: number
}

export interface NormalizedWebhookEvent {
  event: string
  timestamp: string | number
  data: NormalizedWebhookData
}

/**
 * Verifica la firma del webhook de VEXPay usando el SDK oficial si existe secret,
 * o parsea directamente en desarrollo local si no se ha configurado secret.
 */
export function verifyVexpayWebhook(
  rawBody: string,
  signatureHeader: string | null,
): NormalizedWebhookEvent | null {
  const secret = process.env.VEXPAY_WEBHOOK_SECRET?.trim()

  // Fail-closed: en producción o sin bandera explícita de desarrollo local,
  // jamás aceptar webhooks sin firma criptográfica verificada.
  if (!secret) {
    const allowUnverifiedDev =
      process.env.NODE_ENV === 'development' &&
      process.env.VEXPAY_ALLOW_UNVERIFIED_DEV === 'true'

    if (!allowUnverifiedDev) {
      console.error('[VEXPay] ❌ VEXPAY_WEBHOOK_SECRET no configurado — webhook rechazado')
      return null
    }

    console.warn('[VEXPay] ⚠️ Webhook sin firma permitido SOLO por VEXPAY_ALLOW_UNVERIFIED_DEV=true en dev')
    try {
      const parsed = JSON.parse(rawBody)
      const data = parsed.data || {}
      return {
        event: parsed.event,
        timestamp: parsed.timestamp,
        data: {
          paymentId: data.paymentId || data.id,
          reference: data.externalRef || data.reference,
          status: data.status,
          usdAmount: data.usdAmount ?? data.amountUsd,
          vesAmount: data.vesAmount ?? data.amount,
          bcvRate: data.bcvRate,
        },
      }
    } catch {
      return null
    }
  }

  if (!signatureHeader) {
    console.error('[VEXPay] ❌ Falta header VexPay-Signature')
    return null
  }

  try {
    const event = getVexpayClient().webhooks.constructEvent(rawBody, signatureHeader, secret)
    const d = event.data as unknown as Record<string, unknown>
    return {
      event: event.event,
      timestamp: event.timestamp,
      data: {
        paymentId: (d.paymentId as string) || (d.id as string),
        reference: (d.externalRef as string) || (d.reference as string),
        status: d.status as string,
        usdAmount: typeof d.usdAmount === 'number' ? d.usdAmount : undefined,
        vesAmount: typeof d.vesAmount === 'number' ? d.vesAmount : (typeof d.amount === 'number' ? d.amount : undefined),
        bcvRate: typeof d.bcvRate === 'number' ? d.bcvRate : undefined,
      },
    }
  } catch (err) {
    console.error('[VEXPay] ❌ Error verificando webhook:', err)
    return null
  }
}
