import { tr, uiLocale } from './i18n';
import type { TtsVoiceOption } from './types';

// The settings picker and the script player must pass identical voice IDs
// to the OS. The language only changes labels and order, never the saved ID.
export function systemVoices(windows: boolean): TtsVoiceOption[] {
  const defaults = {
    id: '',
    label: tr('系统默认'),
    hint: windows ? tr('Windows 内置离线语音（SAPI）') : tr('macOS 内置'),
  };
  const chinese = windows
    ? [
        { id: 'Microsoft Huihui Desktop', label: tr('Huihui（普通话女声）'), hint: tr('Windows 内置中文') },
        { id: 'Microsoft Yaoyao Desktop', label: tr('Yaoyao（温和女声）'), hint: tr('Windows 内置中文') },
        { id: 'Microsoft Kangkang Desktop', label: tr('Kangkang（普通话男声）'), hint: tr('Windows 内置中文') },
      ]
    : [
        { id: 'Tingting', label: tr('Tingting（普通话女声）'), hint: tr('macOS 内置中文') },
        { id: 'Meijia', label: tr('Meijia（台湾女声）'), hint: tr('macOS 内置中文') },
        { id: 'Sinji', label: tr('Sinji（粤语女声）'), hint: tr('macOS 内置粤语') },
      ];
  const english = windows
    ? [
        { id: 'Microsoft Zira Desktop', label: tr('Zira（美式英语）'), hint: tr('需安装英语语音包') },
        { id: 'Microsoft David Desktop', label: tr('David（美式英语）'), hint: tr('需安装英语语音包') },
      ]
    : [
        { id: 'Samantha', label: tr('Samantha（美式英语）'), hint: tr('macOS 内置') },
        { id: 'Daniel', label: tr('Daniel（英式英语）'), hint: tr('macOS 内置') },
        { id: 'Karen', label: tr('Karen（澳式英语）'), hint: tr('macOS 内置') },
      ];
  return uiLocale() === 'en' ? [defaults, ...english, ...chinese] : [defaults, ...chinese, ...english];
}
