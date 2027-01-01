import type { UiLocale } from '../i18n';

// Shared by outline import and canvas commands. Units remain case sensitive.
// A scale is part of the unit. Never drop “million” from “USD million”.
const currency = String.raw`(?:USD|GBP|EUR|HKD|CAD|AUD|CNY|RMB|JPY|US\$|[$¥￥€£])`;
const scale = String.raw`(?:[Tt]housands?|[Mm]illions?|[Bb]illions?|[Tt]rillions?|[KMBT]|bn|mn)`;
export const currencyUnit = String.raw`(?:${currency}(?:[ \t]?(?:in )?${scale})?|${scale}[ \t]${currency})`;
export const unitPattern = String.raw`(?:${currencyUnit}|[%％$¥￥€£a-zA-Zμµ°℃\u4e00-\u9fff/²³㎡]{1,16})`;
export const normalizeUnit = (unit: string) => unit.replace('％', '%');

export function chartQuantity(value: string, unit: string | undefined, locale: UiLocale, spacedInChinese = false) {
  if (!unit) return value;
  if (locale === 'zh-CN') return value + (spacedInChinese ? ' ' : '') + unit;
  if (/^[$¥￥€£]$/.test(unit)) return value.replace(/^[+−-]?/, sign => sign + unit);
  return value + (/^[%‰°]/.test(unit) ? '' : ' ') + unit;
}
