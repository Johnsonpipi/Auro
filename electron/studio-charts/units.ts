// Shared by outline import and canvas commands. Units remain case sensitive.
export const unitPattern = String.raw`[%％$¥￥€£a-zA-Zμµ°℃\u4e00-\u9fff/²³㎡]{1,16}`;
export const normalizeUnit = (unit: string) => unit.replace('％', '%');
