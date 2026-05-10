/**
 * Motor estadístico EWMA/EWMV + estadísticos de orden ajustados por n.
 *
 * Convención sobre el "tiempo viejo" (μ_{t-1}, σ_{t-1}):
 *   Los estadísticos de orden y los p-valores se calculan SIEMPRE con los
 *   parámetros del modelo ANTES de actualizarlos con el lote nuevo.
 *   Esto evita filtrar la observación que estamos juzgando hacia el límite
 *   contra el que la juzgamos (sesgo circular).
 *
 * Convención sobre Δt:
 *   Para EWMA/EWMV usamos Δt = horas entre `fecha_ultimo_lote_valido` del
 *   modelo y `fin_intervalo` del lote nuevo. Esto preserva la unidad temporal
 *   real entre observaciones (lotes irregulares).
 */

import type { LoteSignosVitales, ModeloEstadistico, LoteValidado } from './types.ts';
import { phi, phiInv, phiSurvival } from './math.ts';

/* ──────────────────────────────────────────────────────────────────
 * Priors razonables para cold start (sin modelo histórico).
 * ──────────────────────────────────────────────────────────────────
 * Basados en literatura clínica de adultos sanos en reposo:
 *   - μ inicial: usamos el fc_promedio del primer lote como anclaje
 *   - σ inicial: 15 lpm cubre la variabilidad típica intra-día
 *   - varianza inicial: 225 = 15² (consistente con σ)
 */
const SIGMA_PRIOR = 15;
const VARIANZA_PRIOR = 225;

/** Δt asumido para el primer lote (no hay timestamp previo). */
const DELTA_HORAS_INICIAL = 72;

/**
 * Calcula horas transcurridas entre dos timestamps ISO.
 * Si `desde` es null (primer lote), retorna DELTA_HORAS_INICIAL para que
 * el α resultante sea ≈ 1 - exp(-1) ≈ 0.63 (peso razonable a la observación nueva).
 */
export function calcularDeltaHoras(desde: string | null, hasta: string): number {
  if (!desde) return DELTA_HORAS_INICIAL;
  const ms = new Date(hasta).getTime() - new Date(desde).getTime();
  return ms / 3_600_000;
}

/** Duración en horas del intervalo del propio lote. */
export function duracionLoteHoras(lote: LoteSignosVitales): number {
  const ms = new Date(lote.fin_intervalo).getTime() - new Date(lote.inicio_intervalo).getTime();
  return ms / 3_600_000;
}

export interface ActualizacionModelo {
  /** Δt usado entre lote anterior válido y este lote (horas). */
  deltaT: number;
  /** Duración del lote actual (horas). */
  deltaLote: number;

  /** μ y σ ANTES de incorporar este lote — usar para estadísticos de orden. */
  mu_prev: number;
  sigma_prev: number;
  lambda_prev: number;

  /** μ y σ DESPUÉS de incorporar este lote — persistir si lote es válido. */
  mu_new: number;
  sigma_new: number;
  var_new: number;
  lambda_new: number;

  /** Pesos efectivos aplicados (auditoría). */
  alpha_fc: number;
  alpha_dens: number;
}

/**
 * Aplica EWMA al promedio (μ), EWMV a la varianza (σ²), y EWMA a la densidad (λ).
 *
 * Las tres tasas usan τ distintos (modelo.tau_*) porque modelan procesos con
 * memorias temporales distintas: la FC media cambia más rápido que el patrón
 * de lecturas/hora del hardware del paciente.
 */
export function actualizarModelo(
  modelo: ModeloEstadistico,
  lote: LoteValidado,
): ActualizacionModelo {
  const deltaT = calcularDeltaHoras(modelo.fecha_ultimo_lote_valido, lote.fin_intervalo);
  const deltaLote = duracionLoteHoras(lote);

  // ── Valores t-1 (anteriores) ──
  const mu_prev = modelo.fc_ema ?? lote.fc_promedio;
  const sigma_prev = modelo.fc_desviacion ?? SIGMA_PRIOR;
  const var_prev = modelo.fc_varianza ?? VARIANZA_PRIOR;

  const densidad_lote = lote.fc_lecturas / Math.max(deltaLote, 0.001);
  const lambda_prev = modelo.densidad_lambda ?? densidad_lote;

  // ── Pesos exponenciales basados en Δt (lotes irregulares) ──
  const alpha_fc = 1 - Math.exp(-deltaT / modelo.tau_fc_horas);
  const alpha_dens = 1 - Math.exp(-deltaT / modelo.tau_densidad_horas);

  // ── EWMA sobre la media ──
  const mu_new = alpha_fc * lote.fc_promedio + (1 - alpha_fc) * mu_prev;

  // ── EWMV sobre la varianza ──
  // CRUCIAL: usamos mu_prev (no mu_new) en el residuo cuadrado.
  // Si usamos mu_new, la observación se "auto-estabiliza" hacia μ y la
  // varianza queda subestimada — se pierde sensibilidad para detectar anomalías.
  const var_new = alpha_fc * Math.pow(lote.fc_promedio - mu_prev, 2)
                + (1 - alpha_fc) * var_prev;
  const sigma_new = Math.sqrt(var_new);

  // ── EWMA sobre la densidad ──
  const lambda_new = alpha_dens * densidad_lote + (1 - alpha_dens) * lambda_prev;

  return {
    deltaT,
    deltaLote,
    mu_prev,
    sigma_prev,
    lambda_prev,
    mu_new,
    sigma_new,
    var_new,
    lambda_new,
    alpha_fc,
    alpha_dens,
  };
}

export interface EstadisticosOrden {
  /** Límite superior ajustado por n (riesgo α por lote, no por lectura). */
  U_max: number;
  /** Límite inferior ajustado por n. */
  L_min: number;
  /** P-valor de observar un máximo ≥ fc_maxima en n lecturas i.i.d. N(μ,σ). */
  p_alta: number;
  /** Rareza = -log10(p_alta). Útil para auditoría sin underflow. */
  rareza_alta: number;
  /** P-valor de observar un mínimo ≤ fc_minima en n lecturas. */
  p_baja: number;
  rareza_baja: number;
}

/**
 * Estadísticos de orden ajustados por n.
 *
 * El máximo de n variables N(μ,σ) tiene CDF F(x)^n. Si imponemos riesgo α
 * sobre el máximo:
 *     P(M ≤ U_max) = (1 - α) ⇒ Φ((U_max - μ)/σ)^n = 1 - α
 *     U_max = μ + σ · Φ⁻¹((1 - α)^(1/n))
 *
 * P-valor predictivo (cola superior):
 *     p_alta = 1 - Φ((fc_maxima - μ)/σ)^n
 * Para evitar underflow en n grande, calculamos en log-space:
 *     log(1 - x^n) ≈ n · log(x) cuando x → 1, así que usamos directamente
 *     p_alta = 1 - exp(n · log(Φ(z))) y reportamos rareza = -log10(p).
 *
 * Devuelve `null` si σ ≤ 0 o n < 1 (ambos casos invalidan el cálculo).
 */
export function calcularEstadisticosOrden(
  mu: number,
  sigma: number,
  n: number,
  fc_maxima: number,
  fc_minima: number,
  alfa: number,
): EstadisticosOrden | null {
  if (sigma <= 0 || n < 1 || alfa <= 0 || alfa >= 1) return null;

  // ── Límites U_max y L_min ──
  // (1 - α)^(1/n) ∈ (0, 1) ⇒ phiInv siempre converge a un valor finito
  // mientras α esté lejos de 0 o 1, lo cual está garantizado por el caller (α=0.01).
  const probOrden = Math.pow(1 - alfa, 1 / n);
  const U_max = mu + sigma * phiInv(probOrden);
  const L_min = mu + sigma * phiInv(1 - probOrden);

  // ── P-valor cola superior ──
  // Usamos phiSurvival para preservar precisión cuando fc_maxima >> μ.
  const z_alta = (fc_maxima - mu) / sigma;
  const surv_alta = phiSurvival(z_alta);
  // p_alta = 1 - (1 - surv)^n   pero queremos no-cero.
  // Como surv puede ser muy pequeño, usamos:
  //   log(1 - (1 - surv)^n) ≈ n · log(surv) cuando surv → 0
  // y para rareza usamos directamente -n · log10(surv).
  // Cuando surv NO es pequeño (p_alta ~ moderado), la fórmula directa funciona.
  const logCdfAlta = Math.log(1 - surv_alta);   // log(Φ(z_alta))
  const logSobrevivenciaMax = n * logCdfAlta;   // log(P(M ≤ fc_maxima))
  const p_alta = -Math.expm1(logSobrevivenciaMax);  // 1 - exp(...) sin pérdida
  // rareza = -log10(p_alta). Si p_alta es muy pequeño usamos directamente
  // la aproximación log10(p_alta) ≈ log10(n) + log10(surv).
  const rareza_alta = p_alta > 0
    ? -Math.log10(Math.max(p_alta, Number.MIN_VALUE))
    : -(Math.log10(n) + Math.log10(surv_alta));

  // ── P-valor cola inferior ──
  const z_baja = (fc_minima - mu) / sigma;
  const cdf_baja = Math.max(phi(z_baja), 1e-300);     // Φ(z_baja)
  const surv_min = 1 - cdf_baja;                      // P(X > fc_minima)
  const logProbMinSobre = n * Math.log(Math.max(surv_min, 1e-300));
  const p_baja = -Math.expm1(logProbMinSobre);        // 1 - (1 - cdf)^n
  const rareza_baja = p_baja > 0
    ? -Math.log10(Math.max(p_baja, Number.MIN_VALUE))
    : -(Math.log10(n) + Math.log10(cdf_baja));

  return { U_max, L_min, p_alta, rareza_alta, p_baja, rareza_baja };
}
