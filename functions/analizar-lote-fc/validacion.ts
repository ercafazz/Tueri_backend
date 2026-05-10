/**
 * Validación estructural y de calidad de un lote de signos vitales.
 *
 *   - validarHardRules: descarta lotes lógicamente imposibles. Si retorna
 *     un mensaje, el lote se marca 'invalido' y NO se procesa estadísticamente.
 *     IMPORTANTE: aún así, sus valores de fc_maxima/fc_minima deben pasar
 *     por el chequeo de umbrales personalizados del médico (esto sucede
 *     en alertas.ts, no aquí).
 *
 *   - validarPoisson: una vez que el lote es estructuralmente válido,
 *     verifica que su densidad de lecturas sea consistente con el patrón
 *     histórico del paciente. Si la densidad es anormalmente baja
 *     (Z < -2.33, p < 0.01), el lote es 'invalido' para estadística
 *     pero igual se evalúa contra umbrales personalizados.
 *
 *   - cold start: si el paciente tiene < 10 lotes válidos históricos,
 *     no hay base para el test de Poisson; aceptamos como 'valido_inicial'
 *     cualquier lote con n ≥ 5.
 */

import type { LoteSignosVitales } from './types.ts';

export type EstadoLote = 'valido' | 'valido_inicial' | 'invalido';

/** Umbral crítico para test unilateral de Poisson, α = 0.01 (Z = -2.326). */
export const Z_CRITICO_POISSON = -2.33;

/** Mínimo de lotes válidos históricos antes de salir del cold start. */
export const COLD_START_MIN_LOTES = 10;

/** Mínimo de lecturas para aceptar un lote durante cold start. */
export const COLD_START_MIN_LECTURAS = 5;

/**
 * Hard rules — validación estructural lógica.
 * Devuelve `null` si el lote pasa, o un mensaje describiendo la falla.
 */
export function validarHardRules(lote: LoteSignosVitales): string | null {
  if (!lote.id_paciente) return 'id_paciente nulo';
  if (!lote.inicio_intervalo || !lote.fin_intervalo) return 'fechas nulas';

  if (lote.fc_promedio === null || lote.fc_maxima === null || lote.fc_minima === null) {
    return 'métricas FC nulas';
  }

  const ini = new Date(lote.inicio_intervalo).getTime();
  const fin = new Date(lote.fin_intervalo).getTime();
  if (Number.isNaN(ini) || Number.isNaN(fin)) return 'fechas malformadas';
  if (fin <= ini) return 'fin_intervalo <= inicio_intervalo';

  if (lote.fc_lecturas < 1) return 'fc_lecturas < 1';
  if (lote.fc_minima > lote.fc_promedio) return 'fc_minima > fc_promedio';
  if (lote.fc_promedio > lote.fc_maxima) return 'fc_promedio > fc_maxima';

  return null;
}

/**
 * Test de Poisson sobre la densidad de lecturas del lote.
 *
 * @param n               fc_lecturas del lote
 * @param deltaHoras      duración del intervalo del lote
 * @param lambdaHistorica modelo.densidad_lambda (lecturas/hora histórico)
 * @param lotesValidos    modelo.lotes_validos_procesados
 */
export function validarPoisson(
  n: number,
  deltaHoras: number,
  lambdaHistorica: number | null,
  lotesValidos: number,
): { estado: EstadoLote; zScore: number | null; mu: number | null } {
  // Cold start: sin modelo o aún en fase de calibración.
  if (lambdaHistorica === null || lotesValidos < COLD_START_MIN_LOTES) {
    const estado: EstadoLote = n >= COLD_START_MIN_LECTURAS ? 'valido_inicial' : 'invalido';
    return { estado, zScore: null, mu: null };
  }

  const mu = lambdaHistorica * deltaHoras;
  if (mu <= 0) {
    return { estado: 'invalido', zScore: null, mu };
  }

  // Aproximación normal a Poisson: (n - μ) / √μ ~ N(0,1).
  const z = (n - mu) / Math.sqrt(mu);
  const estado: EstadoLote = z >= Z_CRITICO_POISSON ? 'valido' : 'invalido';

  return { estado, zScore: z, mu };
}
