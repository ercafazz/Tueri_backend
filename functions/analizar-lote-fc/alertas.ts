/**
 * Lógica de cruce entre el motor inteligente (estadísticos de orden) y el
 * motor personalizado (umbrales del médico).
 *
 * Reglas centrales:
 *   - El motor PERSONALIZADO siempre evalúa, aunque el lote sea inválido para
 *     estadística. Lo único que lo desactiva es que el médico haya elegido
 *     'apagado' o 'inteligente' (sin personalizado) en sistema_alertas.
 *
 *   - El motor INTELIGENTE solo evalúa si:
 *       1. El lote es estructuralmente válido (pasó hard rules).
 *       2. El test de Poisson lo aceptó (estado 'valido').
 *       3. El modelo del paciente está fuera de cold start (estado_modelo='activo').
 *       4. El médico activó 'inteligente' o 'ambos' en sistema_alertas.
 *
 *   - Cada extremo (alta y baja) se evalúa independientemente. Un mismo lote
 *     puede generar 0, 1 o 2 alertas por médico.
 *
 *   - Si ambos motores coinciden en un mismo extremo → origen 'critico'.
 *     Si solo uno → origen 'inteligente' o 'personalizado' según corresponda.
 */

import type {
  LoteValidado,
  AsignacionConUmbral,
  AlertaParaInsertar,
} from './types.ts';

/** Umbral de p-valor para disparar alerta inteligente. */
export const P_VALOR_INTELIGENTE = 0.01;

/** Resultado de la evaluación inteligente para un lote (independiente del médico). */
export interface EvaluacionInteligente {
  /** ¿Se evaluó realmente? (false en cold start, lote inválido, σ≤0, etc.) */
  evaluable: boolean;
  /** P-valor cola superior (null si no evaluable). */
  pAlta: number | null;
  /** P-valor cola inferior. */
  pBaja: number | null;
  /** ¿La fc_maxima del lote es estadísticamente anómala? */
  disparaAlta: boolean;
  /** ¿La fc_minima del lote es estadísticamente anómala? */
  disparaBaja: boolean;
}

/**
 * Calcula si el componente inteligente dispara, dado los p-valores ya computados
 * en estadisticos.ts. Esta función no depende del médico — la salida es global
 * para el lote y se reutiliza en cada asignación.
 */
export function evaluarInteligente(
  pAlta: number | null,
  pBaja: number | null,
  loteValidoEstadistica: boolean,
  modeloActivo: boolean,
): EvaluacionInteligente {
  const evaluable = loteValidoEstadistica && modeloActivo && pAlta !== null && pBaja !== null;

  if (!evaluable) {
    return { evaluable: false, pAlta, pBaja, disparaAlta: false, disparaBaja: false };
  }

  return {
    evaluable: true,
    pAlta,
    pBaja,
    disparaAlta: (pAlta as number) < P_VALOR_INTELIGENTE,
    disparaBaja: (pBaja as number) < P_VALOR_INTELIGENTE,
  };
}

/** ¿El sistema_alertas del médico incluye al motor inteligente? */
function incluyeInteligente(sistema: AsignacionConUmbral['sistema_alertas']): boolean {
  return sistema === 'inteligente' || sistema === 'ambos';
}

/** ¿El sistema_alertas del médico incluye al motor personalizado? */
function incluyePersonalizado(sistema: AsignacionConUmbral['sistema_alertas']): boolean {
  return sistema === 'personalizado' || sistema === 'ambos';
}

/**
 * Construye el mensaje de push según el motor que disparó.
 *
 * Reglas:
 *   - 'personalizado' o 'critico' (ambos motores) → mensaje base sin sufijo.
 *   - 'inteligente' (solo motor estadístico, personalizado no disparó o
 *      está apagado) → mensaje base + sufijo "evento inusual".
 *
 * El nombre del paciente viene del lookup que hace el caller en `index.ts`.
 * El campo `tipo` ('alta'/'baja') ya no se incluye en el texto: el médico
 * lo verá al abrir el detalle del lote en la app.
 */
function construirMensaje(
  nombrePaciente: string,
  origen: 'inteligente' | 'personalizado' | 'critico',
  valor: number,
): string {
  const base = `Paciente ${nombrePaciente}: Frecuencia cardíaca en ${Math.round(valor)} lpm`;
  if (origen === 'inteligente') {
    return `${base}, evento inusual para este paciente`;
  }
  // 'personalizado' o 'critico' → sin sufijo (el límite del médico ya
  // identifica la situación como anómala desde su perspectiva clínica).
  return base;
}

/**
 * Genera las alertas a insertar para UNA asignación, dado el lote y la
 * evaluación inteligente ya computada.
 *
 * Retorna entre 0 y 2 alertas (alta y baja independientes).
 *
 * @param nombrePaciente Nombre completo del paciente para personalizar el
 *                       mensaje push. Se carga UNA vez en el caller (index.ts)
 *                       y se reutiliza para todas las asignaciones de este lote.
 */
export function generarAlertasParaAsignacion(
  lote: LoteValidado,
  asignacion: AsignacionConUmbral,
  evalIntel: EvaluacionInteligente,
  nombrePaciente: string,
): AlertaParaInsertar[] {
  const alertas: AlertaParaInsertar[] = [];

  // Si el médico apagó las alertas, no hay nada que evaluar.
  if (asignacion.sistema_alertas === 'apagado') return alertas;

  const personalizado = incluyePersonalizado(asignacion.sistema_alertas);
  const inteligente = incluyeInteligente(asignacion.sistema_alertas);
  const u = asignacion.umbral;

  // ── Evaluación ALTA (fc_maxima) ──
  const personalizadoAlta = personalizado && u !== null && lote.fc_maxima >= u.fc_max;
  const inteligenteAlta = inteligente && evalIntel.disparaAlta;

  if (personalizadoAlta || inteligenteAlta) {
    const origen = personalizadoAlta && inteligenteAlta
      ? 'critico'
      : personalizadoAlta
        ? 'personalizado'
        : 'inteligente';

    alertas.push({
      id_lote: lote.id_lote,
      id_paciente: lote.id_paciente,
      id_medico_asignado: asignacion.id_medico,
      origen_alerta: origen,
      tipo_anomalia: 'alta',
      valor_fc_lpm: lote.fc_maxima,
      timestamp_evento: lote.fc_maxima_timestamp ?? lote.fin_intervalo,
      mensaje_push: construirMensaje(nombrePaciente, origen, lote.fc_maxima),
    });
  }

  // ── Evaluación BAJA (fc_minima) ──
  const personalizadoBaja = personalizado && u !== null && lote.fc_minima <= u.fc_min;
  const inteligenteBaja = inteligente && evalIntel.disparaBaja;

  if (personalizadoBaja || inteligenteBaja) {
    const origen = personalizadoBaja && inteligenteBaja
      ? 'critico'
      : personalizadoBaja
        ? 'personalizado'
        : 'inteligente';

    alertas.push({
      id_lote: lote.id_lote,
      id_paciente: lote.id_paciente,
      id_medico_asignado: asignacion.id_medico,
      origen_alerta: origen,
      tipo_anomalia: 'baja',
      valor_fc_lpm: lote.fc_minima,
      timestamp_evento: lote.fc_minima_timestamp ?? lote.fin_intervalo,
      mensaje_push: construirMensaje(nombrePaciente, origen, lote.fc_minima),
    });
  }

  return alertas;
}

/**
 * Resume las decisiones del análisis para persistir en analisis_lotes_fc.
 * Como esa tabla guarda UN row por lote (no por médico), agregamos OR sobre
 * todas las asignaciones para los flags de disparo.
 */
export interface ResumenDisparos {
  disparaInteligente: boolean;
  tipoEventoInteligente: 'alta' | 'baja' | 'alta_y_baja' | null;
  disparaPersonalizado: boolean;
  tipoEventoPersonalizado: 'alta' | 'baja' | 'alta_y_baja' | null;
}

export function resumirDisparos(
  evalIntel: EvaluacionInteligente,
  alertasPorAsignacion: AlertaParaInsertar[][],
): ResumenDisparos {
  // Inteligente: depende SOLO del cálculo central, no de cada asignación,
  // porque los p-valores son globales al lote.
  const intelAlta = evalIntel.disparaAlta;
  const intelBaja = evalIntel.disparaBaja;
  const tipoIntel: ResumenDisparos['tipoEventoInteligente'] =
    intelAlta && intelBaja ? 'alta_y_baja'
    : intelAlta ? 'alta'
    : intelBaja ? 'baja'
    : null;

  // Personalizado: TRUE si CUALQUIER médico tuvo disparo personalizado.
  let persAlta = false;
  let persBaja = false;
  for (const lista of alertasPorAsignacion) {
    for (const a of lista) {
      if (a.origen_alerta === 'inteligente') continue;  // 'critico' o 'personalizado' cuentan
      if (a.tipo_anomalia === 'alta') persAlta = true;
      if (a.tipo_anomalia === 'baja') persBaja = true;
    }
  }
  const tipoPers: ResumenDisparos['tipoEventoPersonalizado'] =
    persAlta && persBaja ? 'alta_y_baja'
    : persAlta ? 'alta'
    : persBaja ? 'baja'
    : null;

  return {
    disparaInteligente: intelAlta || intelBaja,
    tipoEventoInteligente: tipoIntel,
    disparaPersonalizado: persAlta || persBaja,
    tipoEventoPersonalizado: tipoPers,
  };
}
