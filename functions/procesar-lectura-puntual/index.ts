/**
 * procesar-lectura-puntual — Webhook handler de INSERT en `lecturas_puntuales`.
 *
 * Responsabilidad:
 *   Cada vez que la app del Paciente registra una lectura puntual de SpO2
 *   o FR, este endpoint la evalúa contra los umbrales personalizados que
 *   el médico configuró para ese paciente. Si excede el umbral, persiste
 *   una alerta en la tabla genérica `alertas` y dispara push notifications
 *   a todos los médicos asignados al paciente cuyo sistema personalizado
 *   esté activo.
 *
 * Diferencias vs. analizar-lote-fc:
 *   - No hay modelo estadístico para SpO2/FR; el motor "inteligente" no
 *     aplica. Solo manejamos `personalizado` (no hay `critico` aquí).
 *   - Trabajamos con lecturas puntuales (un valor a la vez) en vez de
 *     lotes (con prom/máx/mín).
 *   - No hay ventana de Poisson, EWMA, ni varianza que mantener.
 *   - Latencia objetivo: <500ms — el push se despacha en background con
 *     EdgeRuntime.waitUntil.
 *
 * Reglas de disparo (acordadas con el equipo médico):
 *   - SpO2:
 *       · Solo dispara si valor < umbral.spo2_min (hipoxemia desde la
 *         perspectiva del médico tratante).
 *       · Sobre el umbral NO dispara (saturación alta no es problema clínico).
 *   - FR:
 *       · Dispara si valor < umbral.fr_min (bradipnea).
 *       · Dispara si valor > umbral.fr_max (taquipnea).
 *   - Asignaciones con sistema_alertas en {'apagado', 'inteligente'} no
 *     reciben notificaciones de SpO2/FR. El motor inteligente solo aplica
 *     a FC; para signos puntuales solo cuenta el motor personalizado.
 *
 * El sistema ya NO tiene umbrales clínicos universales hardcodeados. Los
 * estándares clínicos (SpO2_min=95, FR=12-20) se ofrecen como atajo de
 * configuración en la UI ("Usar estándar actual"), pero a nivel de motor
 * cada médico decide sus umbrales.
 */

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  despacharNotificaciones,
  type AlertaParaNotificar,
} from '../_shared/notificaciones.ts';

declare const EdgeRuntime: { waitUntil: (p: Promise<unknown>) => void };

/* ─── CORS / response helpers ───────────────────────────────── */

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

/* ─── Tipos ─────────────────────────────────────────────────── */

interface LecturaPuntual {
  id_lectura: string;
  id_paciente: string;
  tipo_signo: string;        // 'spo2' | 'fr' tras validación
  valor: number;
  fecha_lectura: string;
  creado_en?: string;
}

interface WebhookPayload {
  type: 'INSERT' | 'UPDATE' | 'DELETE';
  table: string;
  schema: string;
  record: LecturaPuntual;
  old_record: LecturaPuntual | null;
}

interface UmbralPaciente {
  spo2_min: number;
  fr_min: number;
  fr_max: number;
}

interface AsignacionConUmbral {
  id_asignacion: string;
  id_medico: string;
  sistema_alertas: 'apagado' | 'inteligente' | 'personalizado' | 'ambos';
  umbral: UmbralPaciente | null;
}

interface ResultadoEvaluacion {
  tipo_anomalia: 'alta' | 'baja';
  unidad: '%' | 'rpm';
  mensaje: string;
}

/* ─── Server entrypoint ─────────────────────────────────────── */

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);

  try {
    /* ── 1. Parse del payload del webhook ── */
    let payload: WebhookPayload;
    try {
      payload = await req.json();
    } catch {
      return json({ error: 'Body JSON inválido' }, 400);
    }

    if (payload?.type !== 'INSERT' || payload?.table !== 'lecturas_puntuales') {
      console.log('[procesar-lectura-puntual] Evento ignorado:', {
        type: payload?.type,
        table: payload?.table,
      });
      return json({ ignored: true, reason: 'tipo_o_tabla_no_esperado' });
    }

    const lectura = payload.record;
    if (
      !lectura?.id_lectura
      || !lectura?.id_paciente
      || !lectura?.tipo_signo
      || lectura?.valor == null
      || !lectura?.fecha_lectura
    ) {
      console.warn('[procesar-lectura-puntual] Lectura incompleta:', lectura);
      return json({ error: 'Lectura incompleta' }, 400);
    }

    if (lectura.tipo_signo !== 'spo2' && lectura.tipo_signo !== 'fr') {
      console.log('[procesar-lectura-puntual] tipo_signo no manejado:', lectura.tipo_signo);
      return json({ ignored: true, reason: 'tipo_signo_no_manejado' });
    }

    /* ── 2. Cliente admin Supabase ── */
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    /* ── 3. Lookup de TODAS las asignaciones activas del paciente con sus umbrales.
       Replicamos el patrón de analizar-lote-fc: una alerta por médico tratante. ── */
    const asignaciones = await getAsignacionesConUmbral(supabaseAdmin, lectura.id_paciente);
    if (asignaciones.length === 0) {
      console.log('[procesar-lectura-puntual] Paciente sin asignaciones activas:', lectura.id_paciente);
      return json({ ignored: true, reason: 'sin_asignaciones' });
    }

    /* ── 4. Filtrar a las asignaciones que SÍ disparan personalizado.
       Para SpO2/FR no existe el motor "inteligente"; solo cuenta personalizado.
       Si sistema_alertas es 'apagado' o 'inteligente', se ignora ese médico —
       cero notificaciones de signos puntuales para él. ── */
    const asignacionesActivas = asignaciones.filter(
      (a) => a.sistema_alertas === 'personalizado' || a.sistema_alertas === 'ambos',
    );
    if (asignacionesActivas.length === 0) {
      console.log('[procesar-lectura-puntual] Ningún médico tiene personalizado activo');
      return json({ ignored: true, reason: 'personalizado_apagado_en_todos' });
    }

    /* ── 5. Lookup del nombre del paciente — se interpolará en el mensaje
       de cada push generado para esta lectura. Lookup único, reusado por
       todas las asignaciones que disparen alerta. ── */
    const nombrePaciente = await getNombrePaciente(supabaseAdmin, lectura.id_paciente);

    /* ── 6. Evaluar la lectura por cada asignación.
       Razón de evaluar por asignación (no globalmente): el resultado
       depende del umbral personalizado del médico — dos médicos pueden
       tener umbrales distintos para el mismo paciente. ── */
    const alertasParaInsertar: Array<{
      asignacion: AsignacionConUmbral;
      evaluacion: ResultadoEvaluacion;
    }> = [];

    for (const asig of asignacionesActivas) {
      if (!asig.umbral) {
        console.warn('[procesar-lectura-puntual] Asignación sin umbral:', asig.id_asignacion);
        continue;
      }
      const evaluacion = evaluarAnomalia(lectura, asig.umbral, nombrePaciente);
      if (evaluacion) {
        alertasParaInsertar.push({ asignacion: asig, evaluacion });
      }
    }

    if (alertasParaInsertar.length === 0) {
      console.log('[procesar-lectura-puntual] Lectura dentro de umbrales para todos los médicos');
      return json({ ok: true, alertas: 0 });
    }

    /* ── 7. Insertar alertas en BD y construir payloads para push ── */
    const alertasParaPush: AlertaParaNotificar[] = [];
    for (const item of alertasParaInsertar) {
      const alerta = await insertarAlerta(supabaseAdmin, {
        id_paciente: lectura.id_paciente,
        id_medico_asignado: item.asignacion.id_medico,
        id_lectura_puntual: lectura.id_lectura,
        tipo_signo: lectura.tipo_signo as 'spo2' | 'fr',
        tipo_anomalia: item.evaluacion.tipo_anomalia,
        valor: Number(lectura.valor),
        unidad: item.evaluacion.unidad,
        mensaje_push: item.evaluacion.mensaje,
        timestamp_evento: lectura.fecha_lectura,
      });
      if (alerta) alertasParaPush.push(alerta);
    }

    if (alertasParaPush.length === 0) {
      console.error('[procesar-lectura-puntual] Todas las inserciones de alerta fallaron');
      return json({ error: 'fallo_insertar_alertas' }, 500);
    }

    /* ── 8. Despachar pushes en background — la respuesta HTTP del webhook
       no espera a Expo Push API. ── */
    EdgeRuntime.waitUntil(despacharNotificaciones(supabaseAdmin, alertasParaPush));

    console.log('[procesar-lectura-puntual] Procesado:', {
      id_lectura: lectura.id_lectura,
      tipo_signo: lectura.tipo_signo,
      valor: lectura.valor,
      alertas_creadas: alertasParaPush.length,
    });

    return json({ ok: true, alertas: alertasParaPush.length });
  } catch (err) {
    console.error('[procesar-lectura-puntual] Excepción no controlada:', err);
    return json({ error: 'Error interno del servidor' }, 500);
  }
});

/* ─── Lookup de asignaciones + umbrales ─────────────────────── */

async function getAsignacionesConUmbral(
  client: SupabaseClient,
  id_paciente: string,
): Promise<AsignacionConUmbral[]> {
  /* Nested select aprovecha la FK umbrales_alerta_paciente.id_asignacion →
     asignaciones_clinicas.id_asignacion. Filtramos asignaciones activas y
     dentro del nested seleccionamos solo umbrales activos.
     Incluye fr_min (agregado en migración Fase 1 del rediseño de notificaciones). */
  const { data, error } = await client
    .from('asignaciones_clinicas')
    .select(`
      id_asignacion,
      id_medico,
      sistema_alertas,
      umbrales_alerta_paciente(spo2_min, fr_min, fr_max, estado)
    `)
    .eq('id_paciente', id_paciente)
    .eq('estado', 'activo');

  if (error) {
    console.error('[procesar-lectura-puntual] Error leyendo asignaciones:', error);
    return [];
  }
  if (!data) return [];

  return (data as Array<{
    id_asignacion: string;
    id_medico: string;
    sistema_alertas: AsignacionConUmbral['sistema_alertas'];
    umbrales_alerta_paciente: Array<{
      spo2_min: number;
      fr_min: number;
      fr_max: number;
      estado: string;
    }> | null;
  }>).map((row) => {
    const umbralActivo = row.umbrales_alerta_paciente?.find((u) => u.estado === 'activo');
    return {
      id_asignacion: row.id_asignacion,
      id_medico: row.id_medico,
      sistema_alertas: row.sistema_alertas,
      umbral: umbralActivo
        ? {
            spo2_min: umbralActivo.spo2_min,
            fr_min: umbralActivo.fr_min,
            fr_max: umbralActivo.fr_max,
          }
        : null,
    };
  });
}

/* ─── Lookup del nombre del paciente ────────────────────────── */

async function getNombrePaciente(
  client: SupabaseClient,
  id_paciente: string,
): Promise<string> {
  /* Espejo del helper homónimo en analizar-lote-fc. Si el perfil no existe
     (race con desvinculación o borrado), devolvemos string vacío en vez
     de abortar — el push queda como "Paciente : ..." pero sigue funcional. */
  const { data, error } = await client
    .from('perfiles')
    .select('nombre_completo')
    .eq('id', id_paciente)
    .maybeSingle();

  if (error) {
    console.error('[procesar-lectura-puntual] Error leyendo perfil:', error);
    return '';
  }
  return String(data?.nombre_completo ?? '').trim();
}

/* ─── Evaluación de anomalía ────────────────────────────────── */

function evaluarAnomalia(
  lectura: LecturaPuntual,
  umbral: UmbralPaciente,
  nombrePaciente: string,
): ResultadoEvaluacion | null {
  const v = Number(lectura.valor);

  if (lectura.tipo_signo === 'spo2') {
    /* SpO2 — solo dispara si está POR DEBAJO del umbral del médico.
       Sobre el umbral no es problema clínico (saturación alta es positiva). */
    if (v < umbral.spo2_min) {
      return {
        tipo_anomalia: 'baja',
        unidad: '%',
        mensaje: `Paciente ${nombrePaciente}: Saturación de Oxígeno en ${v}%`,
      };
    }
    return null;
  }

  if (lectura.tipo_signo === 'fr') {
    /* FR — dispara en ambos extremos del umbral del médico.
       Bradipnea (< fr_min) y taquipnea (> fr_max) son ambas situaciones
       de relevancia clínica. Mensaje idéntico para ambos casos: el médico
       verá el valor exacto y deduce la dirección. */
    if (v < umbral.fr_min) {
      return {
        tipo_anomalia: 'baja',
        unidad: 'rpm',
        mensaje: `Paciente ${nombrePaciente}: Frecuencia respiratoria en ${v} rpm`,
      };
    }
    if (v > umbral.fr_max) {
      return {
        tipo_anomalia: 'alta',
        unidad: 'rpm',
        mensaje: `Paciente ${nombrePaciente}: Frecuencia respiratoria en ${v} rpm`,
      };
    }
    return null;
  }

  return null;
}

/* ─── Persistencia de la alerta ─────────────────────────────── */

interface DatosAlerta {
  id_paciente: string;
  id_medico_asignado: string;
  id_lectura_puntual: string;
  tipo_signo: 'spo2' | 'fr';
  tipo_anomalia: 'alta' | 'baja';
  valor: number;
  unidad: '%' | 'rpm';
  mensaje_push: string;
  timestamp_evento: string;
}

async function insertarAlerta(
  client: SupabaseClient,
  d: DatosAlerta,
): Promise<AlertaParaNotificar | null> {
  /* origen_alerta siempre 'personalizado' aquí — no existe `'critico'` para
     SpO2/FR en el rediseño actual (se eliminaron los umbrales clínicos
     universales). El valor se hardcodea para no leakear estado superfluo
     desde el caller. */
  const ORIGEN: AlertaParaNotificar['origen_alerta'] = 'personalizado';

  const { data, error } = await client
    .from('alertas')
    .insert({
      id_paciente: d.id_paciente,
      id_medico_asignado: d.id_medico_asignado,
      id_lectura_puntual: d.id_lectura_puntual,
      tipo_signo: d.tipo_signo,
      tipo_anomalia: d.tipo_anomalia,
      valor: d.valor,
      unidad: d.unidad,
      origen_alerta: ORIGEN,
      mensaje_push: d.mensaje_push,
      timestamp_evento: d.timestamp_evento,
      // id_lote e id_analisis quedan NULL (esta alerta no proviene de un lote FC).
    })
    .select('id_alerta')
    .single();

  if (error || !data) {
    console.error('[procesar-lectura-puntual] Error insertando alerta:', error);
    return null;
  }

  return {
    id_alerta: data.id_alerta,
    id_paciente: d.id_paciente,
    id_medico_asignado: d.id_medico_asignado,
    tipo_signo: d.tipo_signo,
    tipo_anomalia: d.tipo_anomalia,
    valor: d.valor,
    unidad: d.unidad,
    origen_alerta: ORIGEN,
    mensaje_push: d.mensaje_push,
  };
}
