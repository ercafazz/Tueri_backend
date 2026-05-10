/**
 * Despacho de notificaciones push a los médicos asignados.
 *
 * Módulo COMPARTIDO entre todas las edge functions que generan alertas
 * (analizar-lote-fc para FC, procesar-lectura-puntual para SpO2/FR, etc.).
 * Trabaja sobre la tabla genérica `alertas` (post Fase 1) que soporta
 * múltiples tipos de signos vitales.
 *
 * Diseño:
 *   - Solo Expo Push API en esta versión. FCM/APNs directo se añadirá si
 *     más adelante despachamos a tokens nativos sin pasar por Expo.
 *   - Las notificaciones se envían en background (EdgeRuntime.waitUntil)
 *     para que la respuesta HTTP del webhook sea inmediata (<500ms).
 *   - Tokens marcados como inválidos por Expo (DeviceNotRegistered) se
 *     desactivan automáticamente en tokens_push_medico.activo=false.
 *   - Cada intento queda registrado en notificaciones_push para auditoría.
 *
 * Importante:
 *   El fallo de un push NUNCA aborta otros despachos ni la creación de la
 *   alerta en BD. Promise.allSettled aísla cada token.
 */

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

/* ─── Tipos públicos ─────────────────────────────────────────── */

/** Token de un médico tal como vive en `tokens_push_medico`. Lo declaramos
 *  aquí (no en types compartidos) porque este módulo es la única superficie
 *  que necesita conocerlo desde otras edge functions. */
export interface TokenPushMedico {
  id_token: string;
  id_medico: string;
  token: string;
  plataforma: 'expo' | 'fcm' | 'apns';
  activo: boolean;
}

/** Estructura mínima de una alerta ya persistida que necesita notificación.
 *
 *  Generalizada en Fase 2 para soportar múltiples signos vitales:
 *    - tipo_signo: 'fc' (lote de frecuencia cardíaca), 'spo2' (saturación),
 *                  'fr' (frecuencia respiratoria).
 *    - valor + unidad: reemplazan el antiguo `valor_fc_lpm`. La unidad se
 *      envía en el payload del push para que el cliente formatee
 *      correctamente ("220 lpm" vs "82 %" vs "30 rpm").
 *    - origen_alerta: 'inteligente' solo aplica a FC (modelo estadístico);
 *      SpO2/FR usan únicamente 'personalizado' o 'critico'.
 */
export interface AlertaParaNotificar {
  id_alerta: string;
  id_paciente: string;
  id_medico_asignado: string;
  tipo_signo: 'fc' | 'spo2' | 'fr';
  tipo_anomalia: 'alta' | 'baja';
  valor: number;
  unidad: 'lpm' | '%' | 'rpm';
  origen_alerta: 'inteligente' | 'personalizado' | 'critico';
  mensaje_push: string;
}

/* ─── Internos ───────────────────────────────────────────────── */

interface ExpoTicket {
  status: 'ok' | 'error';
  id?: string;
  message?: string;
  details?: { error?: string };
}

interface ExpoResponse {
  data: ExpoTicket | ExpoTicket[];
  errors?: Array<{ code: string; message: string }>;
}

/**
 * Envía un payload a la Expo Push API. Devuelve el ticket parseado o lanza.
 * No reintenta sobre errores de red — el caller decide qué hacer.
 */
async function enviarAExpo(
  token: string,
  titulo: string,
  cuerpo: string,
  data: Record<string, unknown>,
): Promise<ExpoTicket> {
  const accessToken = Deno.env.get('EXPO_ACCESS_TOKEN'); // opcional pero recomendado

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'Accept-Encoding': 'gzip, deflate',
  };
  if (accessToken) headers['Authorization'] = `Bearer ${accessToken}`;

  const res = await fetch(EXPO_PUSH_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      to: token,
      title: titulo,
      body: cuerpo,
      data,
      sound: 'default',
      priority: 'high',
      // El channelId se mantiene como 'alertas-fc' por compatibilidad con el
      // canal Android ya creado en pushNotifications.ts del cliente. Aunque
      // ahora despachamos también SpO2/FR, todas comparten el mismo canal
      // (mismo nivel de importancia clínica). Renombrarlo rompería las
      // instalaciones existentes.
      channelId: 'alertas-fc',
    }),
  });

  if (!res.ok) {
    throw new Error(`Expo HTTP ${res.status}: ${await res.text()}`);
  }

  const json = await res.json() as ExpoResponse;
  // Expo devuelve { data: ticket } cuando se envía un solo mensaje.
  const ticket = Array.isArray(json.data) ? json.data[0] : json.data;
  if (!ticket) {
    throw new Error(`Expo: respuesta sin ticket: ${JSON.stringify(json)}`);
  }
  return ticket;
}

/** Construye el título visible en el banner según severidad clínica.
 *  Genérico para cualquier signo: la diferenciación entre signos se hace
 *  en el body (`mensaje_push`) que cada motor genera específicamente. */
function tituloDeAlerta(origen: AlertaParaNotificar['origen_alerta']): string {
  return origen === 'critico' ? '⚠️ Alerta crítica de paciente' : 'Alerta de paciente';
}

/** Payload de datos que viaja DENTRO del push. La App Médico lo lee desde
 *  `notification.request.content.data` cuando el médico toca la notificación
 *  y navega directamente al detalle del paciente.
 *
 *  - `id_paciente` es CRÍTICO para deep linking — sin él, el tap cae al home.
 *  - `tipo_signo` y `unidad` permiten que el cliente formatee el detalle
 *    con la unidad correcta sin tener que mirar el body.
 *  - `valor` ya no es solo lpm — su unidad la dice `unidad`. */
function construirDataPayload(alerta: AlertaParaNotificar): Record<string, unknown> {
  return {
    id_alerta: alerta.id_alerta,
    id_paciente: alerta.id_paciente,
    tipo_signo: alerta.tipo_signo,
    tipo: alerta.tipo_anomalia,
    origen: alerta.origen_alerta,
    valor: alerta.valor,
    unidad: alerta.unidad,
  };
}

/**
 * Despacha UNA alerta a TODOS los tokens activos de su médico.
 * Cada token se procesa en paralelo y de forma aislada.
 */
async function despacharAlerta(
  supabaseAdmin: SupabaseClient,
  alerta: AlertaParaNotificar,
): Promise<void> {
  const { data: tokens, error: tokensError } = await supabaseAdmin
    .from('tokens_push_medico')
    .select('id_token, id_medico, token, plataforma, activo')
    .eq('id_medico', alerta.id_medico_asignado)
    .eq('activo', true);

  if (tokensError) {
    console.error('[notificaciones] Error leyendo tokens:', tokensError);
    return;
  }
  if (!tokens || tokens.length === 0) {
    console.log('[notificaciones] Médico sin tokens activos:', alerta.id_medico_asignado);
    return;
  }

  const titulo = tituloDeAlerta(alerta.origen_alerta);
  const dataPayload = construirDataPayload(alerta);

  const intentos = (tokens as TokenPushMedico[]).map(async (tk) => {
    // Por ahora solo Expo. Tokens 'fcm'/'apns' se ignoran hasta que
    // implementemos despacho directo a esos servicios.
    if (tk.plataforma !== 'expo') {
      await registrarIntento(supabaseAdmin, alerta, tk, titulo, 'fallido', 'plataforma no soportada aún');
      return;
    }

    try {
      const ticket = await enviarAExpo(tk.token, titulo, alerta.mensaje_push, dataPayload);

      if (ticket.status === 'ok') {
        await registrarIntento(supabaseAdmin, alerta, tk, titulo, 'enviado', null);
      } else {
        // Expo devolvió un error a nivel de ticket (token inválido, etc.)
        const motivo = ticket.details?.error ?? ticket.message ?? 'error desconocido';
        await registrarIntento(supabaseAdmin, alerta, tk, titulo, 'fallido', motivo);

        // Auto-cleanup: si el dispositivo ya no está registrado, desactivamos el token.
        if (ticket.details?.error === 'DeviceNotRegistered') {
          await supabaseAdmin
            .from('tokens_push_medico')
            .update({ activo: false, actualizado_en: new Date().toISOString() })
            .eq('id_token', tk.id_token);
          console.log('[notificaciones] Token desactivado (DeviceNotRegistered):', tk.id_token);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[notificaciones] Error enviando push:', msg);
      await registrarIntento(supabaseAdmin, alerta, tk, titulo, 'fallido', msg);
    }
  });

  await Promise.allSettled(intentos);
}

async function registrarIntento(
  supabaseAdmin: SupabaseClient,
  alerta: AlertaParaNotificar,
  token: TokenPushMedico,
  titulo: string,
  estado: 'enviado' | 'fallido',
  errorMsg: string | null,
): Promise<void> {
  const { error } = await supabaseAdmin
    .from('notificaciones_push')
    .insert({
      id_alerta: alerta.id_alerta,
      id_medico: alerta.id_medico_asignado,
      token_dispositivo: token.token,
      plataforma_dispositivo: token.plataforma,
      titulo,
      cuerpo: alerta.mensaje_push,
      payload_datos: construirDataPayload(alerta),
      estado_envio: estado,
      intentos_envio: 1,
      error_envio: errorMsg,
    });

  if (error) {
    console.error('[notificaciones] Error registrando intento:', error);
  }
}

/* ─── API pública ────────────────────────────────────────────── */

/**
 * Punto de entrada público: despacha un lote de alertas en paralelo.
 * Diseñado para llamarse vía EdgeRuntime.waitUntil(...) sin bloquear
 * la respuesta del webhook que originó las alertas.
 */
export async function despacharNotificaciones(
  supabaseAdmin: SupabaseClient,
  alertas: AlertaParaNotificar[],
): Promise<void> {
  if (alertas.length === 0) return;
  await Promise.allSettled(alertas.map((a) => despacharAlerta(supabaseAdmin, a)));
}
