/**
 * v4.10.183 (C-37): MockDataSpec computed + kind:"decimal" 精确十进制算术。
 *
 * 目标：与 .NET `decimal` 同域/同精度上限：
 * - 96 位无符号尾数上限 MAX96 = 79228162514264337593543950335；
 * - scale ∈ [0, 28]；超 scale/尾数时按 round-half-even 缩减 scale；
 * - 除法从 s=28 递减取最大可容 scale（受 MAX96 约束），末位 round-half-even；
 * - 规范输出：无指数、无尾随零、-0 → "0"。
 *
 * 内部模块（不新增公共导出）。
 */

export interface DecimalValue {
  unscaled: bigint;
  scale: number;
}

const MAX_SCALE = 28;
const MAX96 = 79228162514264337593543950335n;

function pow10(exp: number): bigint {
  let result = 1n;
  for (let i = 0; i < exp; i += 1) result *= 10n;
  return result;
}

function absBig(value: bigint): bigint {
  return value < 0n ? -value : value;
}

/** 对非负整数做 round-half-even 除法（返回四舍五入后的商）。 */
function divRoundHalfEvenMagnitude(magnitude: bigint, divisor: bigint): bigint {
  const quotient = magnitude / divisor;
  const remainder = magnitude % divisor;
  const twice = remainder * 2n;
  if (twice > divisor) return quotient + 1n;
  if (twice < divisor) return quotient;
  return quotient % 2n === 0n ? quotient : quotient + 1n;
}

function roundScaledSigned(unscaled: bigint, divisor: bigint): bigint {
  const negative = unscaled < 0n;
  const rounded = divRoundHalfEvenMagnitude(absBig(unscaled), divisor);
  return negative ? -rounded : rounded;
}

function normalize(value: DecimalValue): DecimalValue {
  let { unscaled, scale } = value;
  if (unscaled === 0n) return { unscaled: 0n, scale: 0 };
  while (scale > 0 && unscaled % 10n === 0n) {
    unscaled /= 10n;
    scale -= 1;
  }
  return { unscaled, scale };
}

/** 将精确值收敛到 .NET decimal 域（scale ≤ 28、|尾数| ≤ MAX96）；不可表示返回 undefined。
 *  从最大可行 scale 起逐级一次性舍入（单次 round-half-even，避免两段舍入的 1-ulp 分叉）。 */
export function fitDecimal(value: DecimalValue): DecimalValue | undefined {
  const { unscaled, scale } = value;
  if (scale <= MAX_SCALE && absBig(unscaled) <= MAX96) return normalize(value);
  for (let target = Math.min(MAX_SCALE, scale); target >= 0; target -= 1) {
    const diff = scale - target;
    const candidate = diff === 0 ? unscaled : roundScaledSigned(unscaled, pow10(diff));
    if (absBig(candidate) <= MAX96) return normalize({ unscaled: candidate, scale: target });
  }
  return undefined;
}

function numberToPlainDecimalString(value: number): string {
  const text = String(value);
  if (!/[eE]/.test(text)) return text;
  const match = /^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text);
  if (match === null) return text;
  const sign = match[1];
  const intPart = match[2];
  const fracPart = match[3] ?? "";
  const exponent = Number.parseInt(match[4], 10);
  if (!Number.isSafeInteger(exponent)) return text;
  const digits = intPart + fracPart;
  const pointPosition = intPart.length + exponent;
  if (pointPosition <= 0) return `${sign}0.${"0".repeat(-pointPosition)}${digits}`;
  if (pointPosition >= digits.length) return `${sign}${digits}${"0".repeat(pointPosition - digits.length)}`;
  return `${sign}${digits.slice(0, pointPosition)}.${digits.slice(pointPosition)}`;
}

/**
 * 解析操作数（C6 单源严格语法）：
 * - number：有限值，先展开为 plain 定点文本（避免 1e-7 被误拒）；
 * - string：trim 后 `^[+-]?\d+(?:\.\d+)?$`（无指数、无千分位、无空串）。
 */
export function parseDecimalInput(value: unknown): DecimalValue | undefined {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    text = numberToPlainDecimalString(value);
  } else if (typeof value === "string") {
    text = value.trim();
    if (text.length === 0) return undefined;
  } else {
    return undefined;
  }
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (match === null) return undefined;
  const sign = match[1] === "-" ? -1n : 1n;
  const intPart = match[2];
  const fracPart = match[3] ?? "";
  if (intPart.length + fracPart.length > 1000) return undefined;
  const unscaled = BigInt(intPart + fracPart) * sign;
  return fitDecimal({ unscaled, scale: fracPart.length });
}

/** 规范十进制文本：无指数、无尾随零、-0 → "0"。 */
export function formatDecimal(value: DecimalValue): string {
  const normalized = normalize(value);
  if (normalized.unscaled === 0n) return "0";
  const negative = normalized.unscaled < 0n;
  let digits = absBig(normalized.unscaled).toString();
  const sign = negative ? "-" : "";
  if (normalized.scale === 0) return `${sign}${digits}`;
  if (digits.length <= normalized.scale) {
    digits = `${"0".repeat(normalized.scale - digits.length + 1)}${digits}`;
  }
  const split = digits.length - normalized.scale;
  return `${sign}${digits.slice(0, split)}.${digits.slice(split)}`;
}

export function decimalZero(): DecimalValue {
  return { unscaled: 0n, scale: 0 };
}

export function decimalIsZero(value: DecimalValue): boolean {
  return value.unscaled === 0n;
}

export function decimalAdd(a: DecimalValue, b: DecimalValue): DecimalValue | undefined {
  const scale = Math.max(a.scale, b.scale);
  const aUnscaled = a.unscaled * pow10(scale - a.scale);
  const bUnscaled = b.unscaled * pow10(scale - b.scale);
  return fitDecimal({ unscaled: aUnscaled + bUnscaled, scale });
}

export function decimalSubtract(a: DecimalValue, b: DecimalValue): DecimalValue | undefined {
  const scale = Math.max(a.scale, b.scale);
  const aUnscaled = a.unscaled * pow10(scale - a.scale);
  const bUnscaled = b.unscaled * pow10(scale - b.scale);
  return fitDecimal({ unscaled: aUnscaled - bUnscaled, scale });
}

export function decimalMultiply(a: DecimalValue, b: DecimalValue): DecimalValue | undefined {
  return fitDecimal({ unscaled: a.unscaled * b.unscaled, scale: a.scale + b.scale });
}

/** 除法：从 s=28 递减取最大可容 scale（half-even 舍入后尾数 ≤ MAX96）；除零/溢出返回 undefined。 */
export function decimalDivide(a: DecimalValue, b: DecimalValue): DecimalValue | undefined {
  if (b.unscaled === 0n) return undefined;
  const negative = (a.unscaled < 0n) !== (b.unscaled < 0n);
  let numerator = absBig(a.unscaled);
  let denominator = absBig(b.unscaled);
  if (b.scale > 0) numerator *= pow10(b.scale);
  if (a.scale > 0) denominator *= pow10(a.scale);
  if (numerator === 0n) return decimalZero();

  for (let scale = MAX_SCALE; scale >= 0; scale -= 1) {
    const scaled = numerator * pow10(scale);
    let quotient = scaled / denominator;
    const remainder = scaled % denominator;
    const twice = remainder * 2n;
    if (twice > denominator || (twice === denominator && quotient % 2n !== 0n)) {
      quotient += 1n;
    }
    if (quotient <= MAX96) {
      return normalize({ unscaled: negative ? -quotient : quotient, scale });
    }
  }
  return undefined;
}
