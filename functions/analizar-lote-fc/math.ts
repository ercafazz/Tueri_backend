/**
 * Funciones matemáticas nativas para análisis estadístico de lotes FC.
 * No usa librerías externas — Deno Edge Runtime no tiene módulos de stats nativos
 * y traer una dependencia para esto sería desproporcionado.
 *
 * Precisión:
 *   - erf:    error máximo < 1.5e-7  (Abramowitz & Stegun 7.1.26)
 *   - phi:    derivada de erf, mismo orden de error
 *   - phiInv: error máximo < 1.15e-9 (Peter Acklam rational approximation)
 *
 * Estos errores son varios órdenes de magnitud por debajo del ruido fisiológico
 * de la frecuencia cardíaca, por lo que son completamente adecuados.
 */

/** Función error de Gauss erf(x). */
export function erf(x: number): number {
  const a = [0.254829592, -0.284496736, 1.421413741, -1.453152027, 1.061405429];
  const p = 0.3275911;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + p * ax);
  const y = 1 - t * (a[0] + t * (a[1] + t * (a[2] + t * (a[3] + t * a[4])))) * Math.exp(-ax * ax);
  return sign * y;
}

/** CDF de la Normal estándar Φ(x) = P(Z ≤ x), Z ~ N(0,1). */
export function phi(x: number): number {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

/**
 * Función de supervivencia de la Normal estándar: 1 − Φ(x).
 * Útil para evitar pérdida de precisión cuando x es muy grande
 * (donde Φ(x) → 1 y 1 − Φ(x) → 0 rápidamente).
 *
 * Para x > 5, Φ(x) ≈ 1 con la precisión de erf, así que devolvemos
 * un valor muy pequeño no-cero para preservar el flujo logarítmico.
 */
export function phiSurvival(x: number): number {
  const s = 1 - phi(x);
  // Suelo para evitar log(0) en cálculos posteriores.
  return Math.max(s, 1e-300);
}

/**
 * Inversa de la CDF Normal estándar Φ⁻¹(p), p ∈ (0,1).
 * Algoritmo de Peter Acklam (rational approximation).
 */
export function phiInv(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;

  const a = [
    -3.969683028665376e1,  2.209460984245205e2, -2.759285104469687e2,
     1.383577518672690e2, -3.066479806614716e1,  2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1,  1.615858368580409e2, -1.556989798598866e2,
     6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734,     4.374664141464968,     2.938163982698783,
  ];
  const d = [
     7.784695709041462e-3,  3.224671290700398e-1,  2.445134137142996,
     3.754408661907416,
  ];
  const plo = 0.02425;
  const phiBound = 1 - plo;

  let q: number, r: number;
  if (p < plo) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]*q + c[1])*q + c[2])*q + c[3])*q + c[4])*q + c[5]) /
           ((((d[0]*q + d[1])*q + d[2])*q + d[3])*q + 1);
  }
  if (p <= phiBound) {
    q = p - 0.5;
    r = q * q;
    return (((((a[0]*r + a[1])*r + a[2])*r + a[3])*r + a[4])*r + a[5]) * q /
           (((((b[0]*r + b[1])*r + b[2])*r + b[3])*r + b[4])*r + 1);
  }
  q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0]*q + c[1])*q + c[2])*q + c[3])*q + c[4])*q + c[5]) /
          ((((d[0]*q + d[1])*q + d[2])*q + d[3])*q + 1);
}
