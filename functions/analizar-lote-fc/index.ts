/**
 * analizar-lote-fc — Orquestador del motor de análisis de lotes FC.
 *
 * Disparado por Database Webhook al INSERT en lotes_signos_vitales.
 *
 * ╔══════════════════════════════════════════════════════════════════╗
 * ║ ARQUITECTURA: PATRÓN DRAINER + ADVISORY LOCK POR PACIENTE        ║
 * ╠══════════════════════════════════════════════════════════════════╣
 * ║ Cada webhook NO procesa solo su lote disparador — procesa TODA la║
 * ║ cola de lotes pendientes del paciente, en orden cronológico,     ║
 * ║ dentro de una única transacción con `pg_advisory_xact_lock`      ║
 * ║ tomado sobre el id_paciente.                                     ║
 * ║                                                                  ║
 * ║ Esto resuelve cuatro problemas a la vez:                         ║
 * ║   1. ORDEN: ORDER BY inicio_intervalo ASC garantiza secuencia    ║
 * ║      cronológica del EWMA aunque los webhooks lleguen mezclados. ║
 * ║   2. RACE EN MODELO: solo una invocación toca el modelo del      ║
 * ║      paciente a la vez (el lock las serializa).                  ║
 * ║   3. IDEMPOTENCIA: las invocaciones que llegan tarde encuentran  ║
 * ║      la cola vacía y hacen early-exit 200 silencioso.            ║
 * ║   4. ATOMICIDAD: BEGIN/COMMIT cubre todo el drain. Si algo falla,║
 * ║      ROLLBACK descarta TODO y el siguiente webhook reintentará.  ║
 * ║                                                                  ║
 * ║ Trade-off: usamos el driver directo de Postgres (no PostgREST)   ║
 * ║ porque PostgREST no puede sostener locks ni transacciones largas.║
 * ╚══════════════════════════════════════════════════════════════════╝
 *
 * Flujo por invocación:
 *   1. Verificar x-webhook-secret y método.
 *   2. Parsear payload, extraer lote disparador.
 *   3. Si el lote no tiene id_paciente → marcar inválido vía PostgREST y salir
 *      (sin paciente no hay drainer posible).
 *   4. Abrir conexión PG dedicada → BEGIN.
 *   5. pg_advisory_xact_lock(hash(id_paciente)) — bloqueante.
 *   6. SELECT lotes pendientes del paciente (NOT EXISTS en analisis_lotes_fc),
 *      ORDER BY inicio_intervalo ASC.
 *      → Si está vacío: COMMIT y 200 (drenado por invocación previa).
 *   7. Cargar modelo (UNA vez) y asignaciones (UNA vez).
 *   8. Loop sobre lotes pendientes:
 *      a. Hard rules → si fallan, INSERT analisis no-evaluable + lote=invalido.
 *      b. Si pasan: Poisson, EWMA/EWMV, estadísticos, evaluación de alertas.
 *      c. INSERT analisis_lotes_fc + INSERT alertas (tipo_signo='fc').
 *      d. Mutar modelo en memoria (no persistir aún).
 *      e. UPDATE lote.estado_calidad.
 *   9. Persistir modelo UNA vez al final (UPSERT).
 *  10. COMMIT (libera advisory_xact_lock).
 *  11. Despachar pushes en background (fuera de transacción).
 *  12. Responder 200.
 *
 * Si cualquier paso del bloque transaccional falla → ROLLBACK + 500.
 * Los lotes vuelven a la cola (porque su analisis_lotes_fc no se commiteó)
 * y serán recogidos por el siguiente webhook.
 */

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { getPool, type PgClient } from './db.ts';
import type {
  WebhookPayload,
  LoteSignosVitales,
  LoteValidado,
  ModeloEstadistico,
  AsignacionConUmbral,
} from './types.ts';
import {
  validarHardRules,
  validarPoisson,
  COLD_START_MIN_LOTES,
} from './validacion.ts';
import {
  actualizarModelo,
  calcularEstadisticosOrden,
  duracionLoteHoras,
} from './estadisticos.ts';
import {
  evaluarInteligente,
  generarAlertasParaAsignacion,
  resumirDisparos,
} from './alertas.ts';
import {
  despacharNotificaciones,
  type AlertaParaNotificar,
} from '../_shared/notificaciones.ts';

declare const EdgeRuntime: { waitUntil: (p: Promise<unknown>) => void };

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, x-webhook-secret',
};

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

/* ════════════════════════════════════════════════════════════════════
 * Helpers de IO sobre el cliente PG dedicado (dentro de la transacción)
 * ════════════════════════════════════════════════════════════════════ */

/**
 * Toma el advisory lock per-paciente. Usa hashtextextended (built-in PG ≥11)
 * para mapear el UUID a bigint. Se libera automáticamente al COMMIT/ROLLBACK
 * porque es la variante `_xact_` (transaction-scoped).
 */
async function tomarLockPaciente(client: PgClient, id_paciente: string): Promise<void> {
  await client.queryArray(
    'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [id_paciente],
  );
}

/**
 * Devuelve los id_lote pendientes para este paciente, en orden cronológico.
 * "Pendiente" = no tiene fila en analisis_lotes_fc todavía.
 */
async function listarPendientes(client: PgClient, id_paciente: string): Promise<string[]> {
  const { rows } = await client.queryObject<{ id_lote: string }>(
    `SELECT l.id_lote
       FROM lotes_signos_vitales l
      WHERE l.id_paciente = $1
        AND NOT EXISTS (
          SELECT 1 FROM analisis_lotes_fc a WHERE a.id_lote = l.id_lote
        )
      ORDER BY l.inicio_intervalo ASC`,
    [id_paciente],
  );
  return rows.map((r) => r.id_lote);
}

/** Carga la fila completa del lote, normalizando timestamps a ISO strings. */
async function cargarLote(client: PgClient, id_lote: string): Promise<LoteSignosVitales> {
  const { rows } = await client.queryObject<Record<string, unknown>>(
    `SELECT id_lote, id_paciente, inicio_intervalo, fin_intervalo,
            fc_promedio, fc_maxima, fc_minima, fc_lecturas,
            fc_minima_timestamp, fc_maxima_timestamp,
            duracion, densidad_lecturas, estado_calidad, creado_en
       FROM lotes_signos_vitales
      WHERE id_lote = $1`,
    [id_lote],
  );
  if (rows.length === 0) throw new Error(`lote ${id_lote} no encontrado`);
  const r = rows[0];
  // El driver devuelve Date para timestamps; los pasamos a ISO strings
  // para que la lógica pura (que usa new Date(string)) siga funcionando.
  // IMPORTANTE: deno-postgres devuelve columnas NUMERIC como strings para
  // preservar precisión arbitraria. El cast `as number` de TypeScript NO convierte
  // en runtime — hay que llamar Number() explícitamente en cada campo numérico.
  // Sin esto, operaciones aritméticas producen concatenaciones de strings:
  //   "72" + (-32.63) → "72-32.630987258608194" (string inválido para Postgres).
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v as string | null));
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    id_lote: r.id_lote as string,
    id_paciente: r.id_paciente as string | null,
    inicio_intervalo: iso(r.inicio_intervalo) as string,
    fin_intervalo: iso(r.fin_intervalo) as string,
    fc_promedio: num(r.fc_promedio),
    fc_maxima: num(r.fc_maxima),
    fc_minima: num(r.fc_minima),
    fc_lecturas: Number(r.fc_lecturas),
    fc_minima_timestamp: iso(r.fc_minima_timestamp),
    fc_maxima_timestamp: iso(r.fc_maxima_timestamp),
    duracion: num(r.duracion),
    densidad_lecturas: num(r.densidad_lecturas),
    estado_calidad: r.estado_calidad as 'pendiente' | 'valido' | 'invalido',
    creado_en: iso(r.creado_en) as string,
  };
}

/**
 * Carga el modelo del paciente, o devuelve null si no existe (cold start).
 * El estado se mutará en memoria durante el drain y se persistirá UNA vez al final.
 */
async function cargarModelo(
  client: PgClient,
  id_paciente: string,
): Promise<ModeloEstadistico | null> {
  const { rows } = await client.queryObject<Record<string, unknown>>(
    `SELECT id_modelo, id_paciente, fc_ema, tau_fc_horas, fc_varianza, fc_desviacion,
            tau_varianza_horas, densidad_lambda, tau_densidad_horas, alfa_evento,
            fecha_ultimo_lote_valido, lotes_validos_procesados, estado_modelo,
            creado_en, actualizado_en
       FROM modelo_estadistico_paciente
      WHERE id_paciente = $1`,
    [id_paciente],
  );
  if (rows.length === 0) return null;
  const r = rows[0];
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v as string | null));
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    id_modelo: r.id_modelo as string,
    id_paciente: r.id_paciente as string,
    fc_ema: num(r.fc_ema),
    tau_fc_horas: Number(r.tau_fc_horas),
    fc_varianza: num(r.fc_varianza),
    fc_desviacion: num(r.fc_desviacion),
    tau_varianza_horas: Number(r.tau_varianza_horas),
    densidad_lambda: num(r.densidad_lambda),
    tau_densidad_horas: Number(r.tau_densidad_horas),
    alfa_evento: Number(r.alfa_evento),
    fecha_ultimo_lote_valido: iso(r.fecha_ultimo_lote_valido),
    lotes_validos_procesados: Number(r.lotes_validos_procesados),
    estado_modelo: r.estado_modelo as 'calibrando' | 'activo',
    creado_en: iso(r.creado_en) as string,
    actualizado_en: iso(r.actualizado_en) as string,
  };
}

/** Modelo "vacío" para cold start (no existe fila aún). */
function modeloVacio(id_paciente: string): ModeloEstadistico {
  return {
    id_modelo: '',
    id_paciente,
    fc_ema: null,
    tau_fc_horas: 72,
    fc_varianza: null,
    fc_desviacion: null,
    tau_varianza_horas: 72,
    densidad_lambda: null,
    tau_densidad_horas: 168,
    alfa_evento: 0.01,
    fecha_ultimo_lote_valido: null,
    lotes_validos_procesados: 0,
    estado_modelo: 'calibrando',
    creado_en: '',
    actualizado_en: '',
  };
}

/** Carga el nombre completo del paciente desde `perfiles`.
 *  Se llama UNA vez por drain — todos los lotes que estamos procesando son
 *  del mismo paciente (asegurado por el advisory lock + filtro de pendientes
 *  en listarPendientes), así que un solo lookup alimenta los mensajes de
 *  todas las alertas que generemos en este pase.
 *  Si el paciente no se encuentra (caso muy raro: race con desvincular o
 *  borrado de perfil), devolvemos string vacío y el mensaje queda como
 *  "Paciente : Frecuencia cardíaca…" — el push no se rompe, solo pierde
 *  el nombre. Es preferible a abortar el procesamiento del lote. */
async function cargarNombrePaciente(
  client: PgClient,
  id_paciente: string,
): Promise<string> {
  const { rows } = await client.queryObject<{ nombre_completo: string }>(
    `SELECT nombre_completo FROM perfiles WHERE id = $1`,
    [id_paciente],
  );
  if (rows.length === 0) {
    console.warn('[analizar-lote-fc] perfil no encontrado para id_paciente=', id_paciente);
    return '';
  }
  return String(rows[0].nombre_completo ?? '').trim();
}

/** Carga asignaciones activas + umbral activo del paciente. */
async function cargarAsignaciones(
  client: PgClient,
  id_paciente: string,
): Promise<AsignacionConUmbral[]> {
  const { rows } = await client.queryObject<{
    id_asignacion: string;
    id_medico: string;
    sistema_alertas: 'apagado' | 'inteligente' | 'personalizado' | 'ambos';
    fc_min: number | null;
    fc_max: number | null;
    spo2_min: number | null;
    fr_max: number | null;
  }>(
    `SELECT a.id_asignacion, a.id_medico, a.sistema_alertas,
            u.fc_min, u.fc_max, u.spo2_min, u.fr_max
       FROM asignaciones_clinicas a
       LEFT JOIN umbrales_alerta_paciente u
         ON u.id_asignacion = a.id_asignacion AND u.estado = 'activo'
      WHERE a.id_paciente = $1 AND a.estado = 'activo'`,
    [id_paciente],
  );
  return rows.map((r) => ({
    id_asignacion: r.id_asignacion,
    id_medico: r.id_medico,
    sistema_alertas: r.sistema_alertas,
    umbral:
      r.fc_min !== null && r.fc_max !== null && r.spo2_min !== null && r.fr_max !== null
        ? { fc_min: r.fc_min, fc_max: r.fc_max, spo2_min: r.spo2_min, fr_max: r.fr_max }
        : null,
  }));
}

/** INSERT analisis no-evaluable (hard rule violada). */
async function insertarAnalisisNoEvaluable(
  client: PgClient,
  lote: LoteSignosVitales,
  motivo: string,
): Promise<void> {
  await client.queryArray(
    `INSERT INTO analisis_lotes_fc
       (id_lote, id_paciente, lote_evaluable, motivo_no_evaluable,
        duracion_horas, fc_lecturas, dispara_inteligente, dispara_personalizado)
     VALUES ($1, $2, false, $3, NULL, $4, false, false)`,
    [lote.id_lote, lote.id_paciente, motivo, lote.fc_lecturas],
  );
}

/** INSERT analisis evaluable. Devuelve el id_analisis recién creado. */
async function insertarAnalisis(
  client: PgClient,
  lote: LoteValidado,
  loteValidoEstadistica: boolean,
  motivoNoEvaluable: string | null,
  duracionHoras: number,
  poisson: { mu: number | null; zScore: number | null },
  mu_prev: number | null,
  sigma_prev: number | null,
  estadisticos: ReturnType<typeof calcularEstadisticosOrden>,
  resumen: ReturnType<typeof resumirDisparos>,
): Promise<string> {
  const { rows } = await client.queryObject<{ id_analisis: string }>(
    `INSERT INTO analisis_lotes_fc
       (id_lote, id_paciente, lote_evaluable, motivo_no_evaluable,
        duracion_horas, fc_lecturas,
        densidad_esperada_mu, p_valor_densidad,
        media_fc_usada, desviacion_fc_usada,
        limite_superior_inteligente, limite_inferior_inteligente,
        p_alta, rareza_alta, p_baja, rareza_baja,
        dispara_inteligente, tipo_evento_inteligente,
        dispara_personalizado, tipo_evento_personalizado)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
     RETURNING id_analisis`,
    [
      lote.id_lote, lote.id_paciente, loteValidoEstadistica, motivoNoEvaluable,
      duracionHoras, lote.fc_lecturas,
      poisson.mu, poisson.zScore,
      mu_prev, sigma_prev,
      estadisticos?.U_max ?? null, estadisticos?.L_min ?? null,
      estadisticos?.p_alta ?? null, estadisticos?.rareza_alta ?? null,
      estadisticos?.p_baja ?? null, estadisticos?.rareza_baja ?? null,
      resumen.disparaInteligente, resumen.tipoEventoInteligente,
      resumen.disparaPersonalizado, resumen.tipoEventoPersonalizado,
    ],
  );
  return rows[0].id_analisis;
}

/** INSERT alertas en bulk (tabla genérica multi-signo: tipo_signo='fc' aquí).
 *  Devuelve filas con id_alerta para el push. */
async function insertarAlertas(
  client: PgClient,
  id_analisis: string,
  alertas: ReturnType<typeof generarAlertasParaAsignacion>,
): Promise<AlertaParaNotificar[]> {
  if (alertas.length === 0) return [];
  const insertadas: AlertaParaNotificar[] = [];
  // INSERT one-by-one con RETURNING — el volumen por lote es bajo (típicamente 0-2).
  for (const a of alertas) {
    const { rows } = await client.queryObject<{ id_alerta: string }>(
      `INSERT INTO alertas
         (id_analisis, id_lote, id_paciente, id_medico_asignado,
          origen_alerta, tipo_anomalia, tipo_signo, unidad, valor,
          timestamp_evento, mensaje_push)
       VALUES ($1,$2,$3,$4,$5,$6,'fc','lpm',$7,$8,$9)
       RETURNING id_alerta`,
      [
        id_analisis, a.id_lote, a.id_paciente, a.id_medico_asignado,
        a.origen_alerta, a.tipo_anomalia, a.valor_fc_lpm,
        a.timestamp_evento, a.mensaje_push,
      ],
    );
    // Mapeo a la interfaz genérica del módulo compartido. El motor de FC
    // usa `valor_fc_lpm` internamente (nombre legacy del análisis), pero
    // el push se despacha con el contrato genérico tipo_signo+valor+unidad.
    insertadas.push({
      id_alerta: rows[0].id_alerta,
      id_paciente: a.id_paciente,
      id_medico_asignado: a.id_medico_asignado,
      tipo_signo: 'fc',
      tipo_anomalia: a.tipo_anomalia,
      valor: a.valor_fc_lpm,
      unidad: 'lpm',
      origen_alerta: a.origen_alerta,
      mensaje_push: a.mensaje_push,
    });
  }
  return insertadas;
}

/** UPDATE estado_calidad del lote tras procesarlo. */
async function actualizarEstadoLote(
  client: PgClient,
  id_lote: string,
  estado: 'valido' | 'invalido',
): Promise<void> {
  await client.queryArray(
    `UPDATE lotes_signos_vitales SET estado_calidad = $2 WHERE id_lote = $1`,
    [id_lote, estado],
  );
}

/**
 * Persiste el modelo final del paciente. Una sola escritura al cierre del drain.
 * INSERT si era cold-start, UPDATE si ya existía. La advisory_xact_lock garantiza
 * que no haya concurrencia sobre esta fila.
 */
async function persistirModelo(
  client: PgClient,
  modelo: ModeloEstadistico,
  esModeloNuevo: boolean,
): Promise<void> {
  if (esModeloNuevo) {
    await client.queryArray(
      `INSERT INTO modelo_estadistico_paciente
         (id_paciente, fc_ema, fc_varianza, fc_desviacion, densidad_lambda,
          fecha_ultimo_lote_valido, lotes_validos_procesados, estado_modelo,
          actualizado_en)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, NOW())`,
      [
        modelo.id_paciente,
        modelo.fc_ema, modelo.fc_varianza, modelo.fc_desviacion,
        modelo.densidad_lambda, modelo.fecha_ultimo_lote_valido,
        modelo.lotes_validos_procesados, modelo.estado_modelo,
      ],
    );
  } else {
    await client.queryArray(
      `UPDATE modelo_estadistico_paciente SET
         fc_ema = $2, fc_varianza = $3, fc_desviacion = $4,
         densidad_lambda = $5, fecha_ultimo_lote_valido = $6,
         lotes_validos_procesados = $7, estado_modelo = $8,
         actualizado_en = NOW()
       WHERE id_paciente = $1`,
      [
        modelo.id_paciente,
        modelo.fc_ema, modelo.fc_varianza, modelo.fc_desviacion,
        modelo.densidad_lambda, modelo.fecha_ultimo_lote_valido,
        modelo.lotes_validos_procesados, modelo.estado_modelo,
      ],
    );
  }
}

/* ════════════════════════════════════════════════════════════════════
 * Procesamiento de UN lote (función pura sobre el modelo en memoria).
 * Devuelve los efectos a aplicar en BD y el nuevo estado del modelo.
 * ════════════════════════════════════════════════════════════════════ */

interface EfectosLote {
  esValido: boolean;
  esEvaluableHardRule: boolean;
  motivoHardRule: string | null;
  duracionHoras: number;
  poisson: { mu: number | null; zScore: number | null };
  mu_prev: number | null;
  sigma_prev: number | null;
  estadisticos: ReturnType<typeof calcularEstadisticosOrden>;
  resumen: ReturnType<typeof resumirDisparos>;
  alertas: ReturnType<typeof generarAlertasParaAsignacion>;
}

function evaluarLote(
  lote: LoteSignosVitales,
  modelo: ModeloEstadistico,
  asignaciones: AsignacionConUmbral[],
  nombrePaciente: string,
): EfectosLote {
  const motivo = validarHardRules(lote);
  if (motivo) {
    return {
      esValido: false,
      esEvaluableHardRule: false,
      motivoHardRule: motivo,
      duracionHoras: 0,
      poisson: { mu: null, zScore: null },
      mu_prev: null, sigma_prev: null,
      estadisticos: null,
      resumen: { disparaInteligente: false, tipoEventoInteligente: null,
                 disparaPersonalizado: false, tipoEventoPersonalizado: null },
      alertas: [],
    };
  }

  const loteValidado = lote as LoteValidado;
  const duracionHoras = duracionLoteHoras(loteValidado);

  const poisson = validarPoisson(
    loteValidado.fc_lecturas,
    duracionHoras,
    modelo.densidad_lambda,
    modelo.lotes_validos_procesados,
  );
  const loteValidoEstadistica =
    poisson.estado === 'valido' || poisson.estado === 'valido_inicial';

  let mu_prev: number | null = null;
  let sigma_prev: number | null = null;
  let estadisticos: ReturnType<typeof calcularEstadisticosOrden> = null;
  if (loteValidoEstadistica) {
    const act = actualizarModelo(modelo, loteValidado);
    mu_prev = act.mu_prev;
    sigma_prev = act.sigma_prev;
    estadisticos = calcularEstadisticosOrden(
      mu_prev, sigma_prev,
      loteValidado.fc_lecturas,
      loteValidado.fc_maxima, loteValidado.fc_minima,
      modelo.alfa_evento,
    );
  }

  const modeloActivo = modelo.estado_modelo === 'activo';
  const evalIntel = evaluarInteligente(
    estadisticos?.p_alta ?? null,
    estadisticos?.p_baja ?? null,
    loteValidoEstadistica && estadisticos !== null,
    modeloActivo,
  );

  const alertasPorAsignacion = asignaciones.map((a) =>
    generarAlertasParaAsignacion(loteValidado, a, evalIntel, nombrePaciente),
  );
  const resumen = resumirDisparos(evalIntel, alertasPorAsignacion);

  return {
    esValido: loteValidoEstadistica,
    esEvaluableHardRule: true,
    motivoHardRule: null,
    duracionHoras,
    poisson: { mu: poisson.mu, zScore: poisson.zScore },
    mu_prev, sigma_prev,
    estadisticos,
    resumen,
    alertas: alertasPorAsignacion.flat(),
  };
}

/**
 * Avanza el modelo en memoria con los efectos de un lote VÁLIDO.
 * Mutación in-place porque el modelo es state-bag transitorio del drain.
 */
function avanzarModelo(modelo: ModeloEstadistico, lote: LoteValidado): void {
  const act = actualizarModelo(modelo, lote);
  modelo.fc_ema = act.mu_new;
  modelo.fc_varianza = act.var_new;
  modelo.fc_desviacion = act.sigma_new;
  modelo.densidad_lambda = act.lambda_new;
  modelo.fecha_ultimo_lote_valido = lote.fin_intervalo;
  modelo.lotes_validos_procesados += 1;
  if (modelo.lotes_validos_procesados >= COLD_START_MIN_LOTES) {
    modelo.estado_modelo = 'activo';
  }
}

/* ════════════════════════════════════════════════════════════════════
 * Manejo del lote disparador SIN paciente (caso degenerado).
 * No se puede drenar sin id_paciente. Solo registramos el análisis
 * no-evaluable y marcamos el lote inválido vía PostgREST.
 * ════════════════════════════════════════════════════════════════════ */
async function manejarLoteSinPaciente(
  supabaseAdmin: SupabaseClient,
  lote: LoteSignosVitales,
): Promise<Response> {
  console.warn('[analizar-lote-fc] Lote sin id_paciente:', lote.id_lote);
  await supabaseAdmin.from('analisis_lotes_fc').insert({
    id_lote: lote.id_lote,
    id_paciente: null,
    lote_evaluable: false,
    motivo_no_evaluable: 'id_paciente nulo',
    duracion_horas: null,
    fc_lecturas: lote.fc_lecturas,
    dispara_inteligente: false,
    dispara_personalizado: false,
  });
  await supabaseAdmin
    .from('lotes_signos_vitales')
    .update({ estado_calidad: 'invalido' })
    .eq('id_lote', lote.id_lote);
  return json({ mensaje: 'Lote sin id_paciente', procesados: 0 }, 200);
}

/* ════════════════════════════════════════════════════════════════════
 * Handler principal.
 * ════════════════════════════════════════════════════════════════════ */
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);

  /* ── 1. Verificar secret ── */
  const sharedSecret = Deno.env.get('WEBHOOK_SHARED_SECRET');
  if (!sharedSecret) {
    console.error('[analizar-lote-fc] WEBHOOK_SHARED_SECRET no configurado');
    return json({ error: 'Configuración del servidor incompleta' }, 500);
  }
  if (req.headers.get('x-webhook-secret') !== sharedSecret) {
    console.warn('[analizar-lote-fc] x-webhook-secret inválido');
    return json({ error: 'No autorizado' }, 401);
  }

  /* ── 2. Parsear payload ── */
  let payload: WebhookPayload;
  try {
    payload = await req.json();
  } catch {
    return json({ error: 'Body JSON inválido' }, 400);
  }
  if (payload?.type !== 'INSERT' || payload?.table !== 'lotes_signos_vitales') {
    return json({ mensaje: 'Evento ignorado' }, 200);
  }
  const loteDisparador: LoteSignosVitales = payload.record;
  if (!loteDisparador?.id_lote) return json({ error: 'Payload sin id_lote' }, 400);

  const supabaseAdmin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  );

  /* ── 3. Caso degenerado: lote sin paciente ── */
  if (!loteDisparador.id_paciente) {
    return await manejarLoteSinPaciente(supabaseAdmin, loteDisparador);
  }

  const id_paciente = loteDisparador.id_paciente;
  const triggerId = loteDisparador.id_lote;

  /* ── 4-10. Drainer transaccional con advisory lock ── */
  const pool = getPool();
  const client = await pool.connect();
  let alertasParaNotificar: AlertaParaNotificar[] = [];
  let procesados = 0;
  let validos = 0;
  let invalidos = 0;
  let triggerEnEstaTanda = false;

  try {
    await client.queryArray('BEGIN');
    console.log(`[drain] paciente=${id_paciente} trigger=${triggerId} adquiriendo lock…`);
    await tomarLockPaciente(client, id_paciente);
    console.log(`[drain] paciente=${id_paciente} lock adquirido`);

    const pendientes = await listarPendientes(client, id_paciente);

    if (pendientes.length === 0) {
      // Otra invocación drenó la cola entera (incluyendo nuestro trigger).
      // Early-exit idempotente.
      await client.queryArray('COMMIT');
      console.log(
        `[drain] paciente=${id_paciente} cola vacía → early exit (drenado por invocación previa)`,
      );
      return json({
        mensaje: 'Sin lotes pendientes (drenado por invocación previa)',
        procesados: 0,
        trigger_id_lote: triggerId,
      }, 200);
    }

    triggerEnEstaTanda = pendientes.includes(triggerId);
    console.log(
      `[drain] paciente=${id_paciente} cola=${pendientes.length} ` +
      `triggerIncluido=${triggerEnEstaTanda} ids=[${pendientes.slice(0, 5).join(',')}${pendientes.length > 5 ? ',…' : ''}]`,
    );

    /* Cargar modelo y asignaciones UNA vez para todo el drain. */
    const modeloOriginal = await cargarModelo(client, id_paciente);
    const esModeloNuevo = modeloOriginal === null;
    const modelo: ModeloEstadistico = modeloOriginal ?? modeloVacio(id_paciente);

    const asignaciones = await cargarAsignaciones(client, id_paciente);
    /* Nombre del paciente — se interpolará en cada mensaje de push generado
       en este drain. Lookup único; reutilizado por todos los lotes. */
    const nombrePaciente = await cargarNombrePaciente(client, id_paciente);

    /* Loop de procesamiento, en orden cronológico estricto. */
    let i = 0;
    for (const id_lote of pendientes) {
      i += 1;
      const lote = await cargarLote(client, id_lote);
      console.log(`[drain] paciente=${id_paciente} (${i}/${pendientes.length}) lote=${id_lote}`);

      const efectos = evaluarLote(lote, modelo, asignaciones, nombrePaciente);

      if (!efectos.esEvaluableHardRule) {
        // Hard rule violada: persistir analisis no-evaluable y marcar lote inválido.
        // No tocamos el modelo (data corrupta).
        await insertarAnalisisNoEvaluable(client, lote, efectos.motivoHardRule!);
        await actualizarEstadoLote(client, id_lote, 'invalido');
        invalidos += 1;
        procesados += 1;
        continue;
      }

      const loteValidado = lote as LoteValidado;
      const motivoNoEv = efectos.esValido
        ? null
        : `Densidad insuficiente (Z=${efectos.poisson.zScore?.toFixed(3) ?? 'n/a'})`;

      const id_analisis = await insertarAnalisis(
        client, loteValidado, efectos.esValido, motivoNoEv,
        efectos.duracionHoras, efectos.poisson,
        efectos.mu_prev, efectos.sigma_prev,
        efectos.estadisticos, efectos.resumen,
      );

      const insertadas = await insertarAlertas(client, id_analisis, efectos.alertas);
      alertasParaNotificar = alertasParaNotificar.concat(insertadas);

      // Avanzar modelo en memoria SOLO si el lote fue válido estadísticamente.
      if (efectos.esValido) {
        avanzarModelo(modelo, loteValidado);
        validos += 1;
      } else {
        invalidos += 1;
      }

      await actualizarEstadoLote(client, id_lote, efectos.esValido ? 'valido' : 'invalido');
      procesados += 1;
    }

    /* Persistir modelo UNA vez (si hubo al menos un lote válido). */
    if (validos > 0) {
      await persistirModelo(client, modelo, esModeloNuevo);
    }

    await client.queryArray('COMMIT');
    console.log(
      `[drain] paciente=${id_paciente} COMMIT — procesados=${procesados} ` +
      `validos=${validos} invalidos=${invalidos} alertas=${alertasParaNotificar.length}`,
    );
  } catch (err) {
    try {
      await client.queryArray('ROLLBACK');
    } catch (rbErr) {
      console.error('[drain] ROLLBACK falló:', rbErr);
    }
    console.error(
      `[drain] paciente=${id_paciente} EXCEPCIÓN en transacción → ROLLBACK. ` +
      `procesados_antes=${procesados}. err=`,
      err,
    );
    return json({ error: 'Error en el drain transaccional' }, 500);
  } finally {
    client.release();
  }

  /* ── 11. Despachar pushes en background (fuera de la transacción) ── */
  if (alertasParaNotificar.length > 0) {
    try {
      EdgeRuntime.waitUntil(despacharNotificaciones(supabaseAdmin, alertasParaNotificar));
    } catch {
      await despacharNotificaciones(supabaseAdmin, alertasParaNotificar);
    }
  }

  /* ── 12. Respuesta al webhook ── */
  return json({
    mensaje: 'Drain completado',
    procesados,
    validos,
    invalidos,
    alertas_generadas: alertasParaNotificar.length,
    trigger_procesado_aqui: triggerEnEstaTanda,
    trigger_id_lote: triggerId,
  }, 200);
});
