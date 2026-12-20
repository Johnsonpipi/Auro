import {
  RiClaudeFill,
  RiCpuLine,
  RiDeepseekFill,
  RiGrokAiFill,
  RiMetaFill,
  RiOpenaiFill,
  RiPerplexityFill,
  RiQwenAiFill,
  RiSparkling2Line,
} from '@remixicon/react';
import { memo, useId, type CSSProperties } from 'react';
import type { LlmProvider, StudioAgentEngine } from '../../electron/types';

export type ModelBrand =
  | 'antigravity'
  | 'gemini'
  | 'claude'
  | 'openai'
  | 'deepseek'
  | 'qwen'
  | 'grok'
  | 'meta'
  | 'kimi'
  | 'glm'
  | 'doubao'
  | 'minimax'
  | 'mistral'
  | 'hunyuan'
  | 'ernie'
  | 'yi'
  | 'stepfun'
  | 'perplexity'
  | 'cohere'
  | 'ollama'
  | 'generic';

export interface DetectModelBrandOptions {
  engine?: StudioAgentEngine;
  provider?: LlmProvider;
}

const BRAND_MATCHERS: readonly [ModelBrand, RegExp][] = [
  ['antigravity', /(?:^|[\s/._-])(antigravity|agy)(?:$|[\s/._0-9-])/i],
  ['gemini', /(?:^|[\s/._-])(gemini|gemma|imagen|veo|palm|nano-banana|google\/)/i],
  ['claude', /(?:^|[\s/._-])(claude|anthropic|sonnet|opus|haiku)(?:$|[\s/._0-9-])/i],
  ['openai', /(?:^|[\s/._-])(gpt|openai|chatgpt|codex|dall-e|whisper|o[1-9])(?:$|[\s/._0-9-])/i],
  ['deepseek', /(?:^|[\s/._-])(deepseek|deep-seek)/i],
  ['qwen', /(?:^|[\s/._-])(qwen|qwq|qvq|tongyi|dashscope|wanx|wan2)/i],
  ['grok', /(?:^|[\s/._-])(grok|xai|x-ai)/i],
  ['meta', /(?:^|[\s/._-])(llama|codellama|meta-llama|meta\/)/i],
  ['kimi', /(?:^|[\s/._-])(kimi|moonshot)/i],
  ['glm', /(?:^|[\s/._-])(glm|chatglm|zhipu|z-ai|cogview|bigmodel)/i],
  ['doubao', /(?:^|[\s/._-])(doubao|bytedance|seed-|seedance|seedream|volcengine|skylark)/i],
  ['minimax', /(?:^|[\s/._-])(minimax|abab|hailuo)/i],
  ['mistral', /(?:^|[\s/._-])(mistral|mixtral|codestral|pixtral|devstral|ministral)/i],
  ['hunyuan', /(?:^|[\s/._-])(hunyuan|tencent)/i],
  ['ernie', /(?:^|[\s/._-])(ernie|wenxin|baidu)/i],
  ['yi', /(?:^|[\s/._-])(01-ai|01\.ai|yi[-._0-9])/i],
  ['stepfun', /(?:^|[\s/._-])(stepfun|step[-._]?[1-9])/i],
  ['perplexity', /(?:^|[\s/._-])(perplexity|sonar)/i],
  ['cohere', /(?:^|[\s/._-])(cohere|command-r|command-a|aya-)/i],
  ['ollama', /(?:^|[\s/._-])(ollama)/i],
];

export function detectModelBrand(
  modelId?: string | null,
  opts?: DetectModelBrandOptions,
): ModelBrand {
  const raw = (modelId ?? '').trim();
  if (raw) {
    for (const [brand, pattern] of BRAND_MATCHERS) {
      if (pattern.test(raw)) {
        if (brand === 'gemini' && opts?.engine === 'antigravity-cli') return 'antigravity';
        return brand;
      }
    }
  }
  if (opts?.engine === 'codex-cli') return 'openai';
  if (opts?.engine === 'claude-cli') return 'claude';
  if (opts?.engine === 'antigravity-cli') return 'antigravity';
  if (opts?.provider === 'gemini') return 'gemini';
  return 'generic';
}

export interface ModelLogoProps {
  modelId?: string | null;
  brand?: ModelBrand;
  engine?: StudioAgentEngine;
  provider?: LlmProvider;
  size?: number;
  monochrome?: boolean;
  /** Render a CPU icon instead of a sparkle when falling back to generic. */
  fallbackIcon?: 'sparkle' | 'cpu';
  className?: string;
  style?: CSSProperties;
}

export const ModelLogo = memo(function ModelLogo({
  modelId,
  brand,
  engine,
  provider,
  size = 14,
  monochrome = false,
  fallbackIcon = 'sparkle',
  className,
  style,
}: ModelLogoProps) {
  const uid = useId().replace(/:/g, '');
  const resolvedBrand = brand ?? detectModelBrand(modelId, { engine, provider });
  const baseStyle: CSSProperties = {
    display: 'inline-block',
    flexShrink: 0,
    verticalAlign: 'middle',
    ...style,
  };
  const cls = className ? `model-logo ${className}` : 'model-logo';

  switch (resolvedBrand) {
    case 'antigravity': {
      const clipId = `agy-clip-${uid}`;
      const redId = `agy-red-${uid}`;
      const yellowId = `agy-yellow-${uid}`;
      const greenId = `agy-green-${uid}`;
      const agyPath =
        'M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z';
      return (
        <svg
          width={size}
          height={size}
          viewBox="12 12 88 88"
          fill="none"
          aria-hidden="true"
          className={cls}
          style={baseStyle}
        >
          {monochrome ? (
            <path d={agyPath} fill="currentColor" />
          ) : (
            <>
              <defs>
                <clipPath id={clipId}>
                  <path d={agyPath} />
                </clipPath>
                <radialGradient id={redId} cx="74" cy="28" r="36" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#FC413D" />
                  <stop offset="100%" stopColor="#FC413D" stopOpacity="0" />
                </radialGradient>
                <radialGradient id={yellowId} cx="46" cy="24" r="34" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#FBBC04" />
                  <stop offset="100%" stopColor="#FFE432" stopOpacity="0" />
                </radialGradient>
                <radialGradient id={greenId} cx="24" cy="64" r="38" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#00B95C" />
                  <stop offset="100%" stopColor="#00B95C" stopOpacity="0" />
                </radialGradient>
              </defs>
              <g clipPath={`url(#${clipId})`}>
                <rect x="10" y="10" width="92" height="92" fill="#3186FF" />
                <rect x="10" y="10" width="92" height="92" fill={`url(#${greenId})`} />
                <rect x="10" y="10" width="92" height="92" fill={`url(#${yellowId})`} />
                <rect x="10" y="10" width="92" height="92" fill={`url(#${redId})`} />
              </g>
            </>
          )}
        </svg>
      );
    }

    case 'gemini': {
      const clipId = `gemini-clip-${uid}`;
      const redId = `gemini-red-${uid}`;
      const yellowId = `gemini-yellow-${uid}`;
      const greenId = `gemini-green-${uid}`;
      const blueId = `gemini-blue-${uid}`;
      const geminiPath =
        'M164.93 86.68c-13.56-5.84-25.42-13.84-35.6-24.01-10.17-10.17-18.18-22.04-24.01-35.6-2.23-5.19-4.04-10.54-5.42-16.02C99.45 9.26 97.85 8 96 8s-3.45 1.26-3.9 3.05c-1.38 5.48-3.18 10.81-5.42 16.02-5.84 13.56-13.84 25.43-24.01 35.6-10.17 10.16-22.04 18.17-35.6 24.01-5.19 2.23-10.54 4.04-16.02 5.42C9.26 92.55 8 94.15 8 96s1.26 3.45 3.05 3.9c5.48 1.38 10.81 3.18 16.02 5.42 13.56 5.84 25.42 13.84 35.6 24.01 10.17 10.17 18.18 22.04 24.01 35.6 2.24 5.2 4.04 10.54 5.42 16.02A4.03 4.03 0 0 0 96 184c1.85 0 3.45-1.26 3.9-3.05 1.38-5.48 3.18-10.81 5.42-16.02 5.84-13.56 13.84-25.42 24.01-35.6 10.17-10.17 22.04-18.18 35.6-24.01 5.2-2.24 10.54-4.04 16.02-5.42A4.03 4.03 0 0 0 184 96c0-1.85-1.26-3.45-3.05-3.9-5.48-1.38-10.81-3.18-16.02-5.42Z';
      return (
        <svg
          width={size}
          height={size}
          viewBox="6 6 180 180"
          fill="none"
          aria-hidden="true"
          className={cls}
          style={baseStyle}
        >
          {monochrome ? (
            <path d={geminiPath} fill="currentColor" />
          ) : (
            <>
              <defs>
                <clipPath id={clipId}>
                  <path d={geminiPath} />
                </clipPath>
                <radialGradient id={blueId} cx="146" cy="96" r="102" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#3186FF" />
                  <stop offset="65%" stopColor="#4285F4" />
                  <stop offset="100%" stopColor="#4285F4" stopOpacity="0" />
                </radialGradient>
                <radialGradient id={redId} cx="88" cy="24" r="96" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#EA4335" />
                  <stop offset="55%" stopColor="#FC413D" stopOpacity="0.88" />
                  <stop offset="100%" stopColor="#EA4335" stopOpacity="0" />
                </radialGradient>
                <radialGradient id={yellowId} cx="26" cy="100" r="88" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#FBBC04" />
                  <stop offset="58%" stopColor="#FBBC04" stopOpacity="0.88" />
                  <stop offset="100%" stopColor="#FBBC04" stopOpacity="0" />
                </radialGradient>
                <radialGradient id={greenId} cx="88" cy="172" r="96" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#34A853" />
                  <stop offset="58%" stopColor="#00B95C" stopOpacity="0.88" />
                  <stop offset="100%" stopColor="#34A853" stopOpacity="0" />
                </radialGradient>
              </defs>
              <g clipPath={`url(#${clipId})`}>
                <rect x="0" y="0" width="192" height="192" fill="#3186FF" />
                <rect x="0" y="0" width="192" height="192" fill={`url(#${greenId})`} />
                <rect x="0" y="0" width="192" height="192" fill={`url(#${yellowId})`} />
                <rect x="0" y="0" width="192" height="192" fill={`url(#${redId})`} />
                <rect x="0" y="0" width="192" height="192" fill={`url(#${blueId})`} />
              </g>
            </>
          )}
        </svg>
      );
    }

    case 'claude':
      return (
        <RiClaudeFill
          size={size}
          aria-hidden="true"
          className={cls}
          style={{ ...baseStyle, color: monochrome ? 'currentColor' : '#D97757' }}
        />
      );

    case 'openai':
      return (
        <RiOpenaiFill
          size={size}
          aria-hidden="true"
          className={cls}
          style={{ ...baseStyle, color: 'currentColor' }}
        />
      );

    case 'deepseek':
      return (
        <RiDeepseekFill
          size={size}
          aria-hidden="true"
          className={cls}
          style={{ ...baseStyle, color: monochrome ? 'currentColor' : '#4D6BFE' }}
        />
      );

    case 'qwen':
      return (
        <RiQwenAiFill
          size={size}
          aria-hidden="true"
          className={cls}
          style={{ ...baseStyle, color: monochrome ? 'currentColor' : '#615CED' }}
        />
      );

    case 'grok':
      return (
        <RiGrokAiFill
          size={size}
          aria-hidden="true"
          className={cls}
          style={{ ...baseStyle, color: 'currentColor' }}
        />
      );

    case 'meta':
      return (
        <RiMetaFill
          size={size}
          aria-hidden="true"
          className={cls}
          style={{ ...baseStyle, color: monochrome ? 'currentColor' : '#0081FB' }}
        />
      );

    case 'perplexity':
      return (
        <RiPerplexityFill
          size={size}
          aria-hidden="true"
          className={cls}
          style={{ ...baseStyle, color: monochrome ? 'currentColor' : '#20808D' }}
        />
      );

    case 'mistral':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cls}
          style={baseStyle}
        >
          <path d="M3 4H7V7.2H3V4ZM17 4H21V7.2H17V4Z" fill={monochrome ? 'currentColor' : '#FFD800'} />
          <path d="M3 7.2H10.5V10.4H3V7.2ZM13.5 7.2H21V10.4H13.5V7.2Z" fill={monochrome ? 'currentColor' : '#FFAF00'} />
          <path d="M3 10.4H21V13.6H3V10.4Z" fill={monochrome ? 'currentColor' : '#FF8205'} />
          <path d="M3 13.6H7V16.8H3V13.6ZM10.25 13.6H13.75V16.8H10.25V13.6ZM17 13.6H21V16.8H17V13.6Z" fill={monochrome ? 'currentColor' : '#FA500F'} />
          <path d="M2 16.8H8V20H2V16.8ZM16 16.8H22V20H16V16.8Z" fill={monochrome ? 'currentColor' : '#E10500'} />
        </svg>
      );

    case 'kimi':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cls}
          style={baseStyle}
        >
          <path
            d="M5.5 4.25C5.5 3.56 6.06 3 6.75 3H8.25C8.94 3 9.5 3.56 9.5 4.25V10.35L15.1 4.2C15.56 3.7 16.34 3.67 16.84 4.13L17.9 5.1C18.4 5.56 18.43 6.34 17.97 6.84L13.15 12L18.35 18.25C18.8 18.8 18.72 19.6 18.17 20.04L17.02 20.96C16.47 21.4 15.67 21.31 15.23 20.76L9.5 13.7V19.75C9.5 20.44 8.94 21 8.25 21H6.75C6.06 21 5.5 20.44 5.5 19.75V4.25Z"
            fill="currentColor"
          />
          <circle cx="18.6" cy="5.2" r="2.2" fill={monochrome ? 'currentColor' : '#0EA5E9'} />
        </svg>
      );

    case 'glm': {
      const gradId = `glm-grad-${uid}`;
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cls}
          style={baseStyle}
        >
          {!monochrome && (
            <defs>
              <linearGradient id={gradId} x1="3" y1="4" x2="21" y2="20" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#3B5BFF" />
                <stop offset="100%" stopColor="#22A6FF" />
              </linearGradient>
            </defs>
          )}
          <path
            d="M4.5 5.5C4.5 4.67 5.17 4 6 4H18.4C19.66 4 20.36 5.45 19.58 6.44L11.4 16.8H18.5C19.33 16.8 20 17.47 20 18.3V18.5C20 19.33 19.33 20 18.5 20H5.6C4.34 20 3.64 18.55 4.42 17.56L12.6 7.2H6C5.17 7.2 4.5 6.53 4.5 5.7V5.5Z"
            fill={monochrome ? 'currentColor' : `url(#${gradId})`}
          />
        </svg>
      );
    }

    case 'doubao': {
      const gradId = `doubao-grad-${uid}`;
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cls}
          style={baseStyle}
        >
          {!monochrome && (
            <defs>
              <linearGradient id={gradId} x1="3" y1="4" x2="21" y2="20" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#3370FF" />
                <stop offset="100%" stopColor="#00C4CC" />
              </linearGradient>
            </defs>
          )}
          <rect x="3.5" y="7" width="3.4" height="10.5" rx="1.7" fill={monochrome ? 'currentColor' : `url(#${gradId})`} />
          <rect x="8.3" y="10.2" width="3.4" height="9.3" rx="1.7" fill={monochrome ? 'currentColor' : `url(#${gradId})`} />
          <rect x="13.1" y="6" width="3.4" height="11.5" rx="1.7" fill={monochrome ? 'currentColor' : `url(#${gradId})`} />
          <rect x="17.9" y="4" width="3.4" height="14.5" rx="1.7" fill={monochrome ? 'currentColor' : `url(#${gradId})`} />
        </svg>
      );
    }

    case 'minimax': {
      const gradId = `minimax-grad-${uid}`;
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cls}
          style={baseStyle}
        >
          {!monochrome && (
            <defs>
              <linearGradient id={gradId} x1="2" y1="12" x2="22" y2="12" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#F23F5D" />
                <stop offset="55%" stopColor="#FF5B55" />
                <stop offset="100%" stopColor="#FF914D" />
              </linearGradient>
            </defs>
          )}
          <rect x="2.5" y="9" width="2.8" height="6" rx="1.4" fill={monochrome ? 'currentColor' : `url(#${gradId})`} />
          <rect x="6.5" y="5.5" width="2.8" height="13" rx="1.4" fill={monochrome ? 'currentColor' : `url(#${gradId})`} />
          <rect x="10.6" y="3.5" width="2.8" height="17" rx="1.4" fill={monochrome ? 'currentColor' : `url(#${gradId})`} />
          <rect x="14.7" y="5.5" width="2.8" height="13" rx="1.4" fill={monochrome ? 'currentColor' : `url(#${gradId})`} />
          <rect x="18.7" y="9" width="2.8" height="6" rx="1.4" fill={monochrome ? 'currentColor' : `url(#${gradId})`} />
        </svg>
      );
    }

    case 'hunyuan': {
      const gradId = `hunyuan-grad-${uid}`;
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cls}
          style={baseStyle}
        >
          {!monochrome && (
            <defs>
              <linearGradient id={gradId} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#0052D9" />
                <stop offset="100%" stopColor="#26A3FF" />
              </linearGradient>
            </defs>
          )}
          <path
            d="M12 3C7.03 3 3 7.03 3 12C3 16.97 7.03 21 12 21C16.97 21 21 16.97 21 12C21 7.03 16.97 3 12 3ZM12 6.2C14.7 6.2 16.95 8.1 17.55 10.65C15.95 9.65 13.95 9.25 12 9.85C9.55 10.6 8.35 13.15 9.1 15.6C9.35 16.4 9.8 17.08 10.35 17.6C7.85 16.95 6.2 14.68 6.2 12C6.2 8.8 8.8 6.2 12 6.2ZM12 17.8C10.95 17.8 9.98 17.52 9.15 17.02C10.65 17.4 12.35 17.2 13.75 16.35C15.85 15.05 16.75 12.45 15.9 10.15C17.08 11.15 17.8 12.65 17.8 14.3C17.8 16.23 15.2 17.8 12 17.8Z"
            fill={monochrome ? 'currentColor' : `url(#${gradId})`}
          />
        </svg>
      );
    }

    case 'ernie': {
      const gradId = `ernie-grad-${uid}`;
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cls}
          style={baseStyle}
        >
          {!monochrome && (
            <defs>
              <linearGradient id={gradId} x1="4" y1="4" x2="20" y2="20" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#2932E1" />
                <stop offset="100%" stopColor="#5B8CFF" />
              </linearGradient>
            </defs>
          )}
          <path
            d="M12 2.5L20.5 7.5V16.5L12 21.5L3.5 16.5V7.5L12 2.5ZM12 6.1L6.6 9.3V14.7L12 17.9L17.4 14.7V9.3L12 6.1Z"
            fill={monochrome ? 'currentColor' : `url(#${gradId})`}
          />
          <circle cx="12" cy="12" r="2.6" fill={monochrome ? 'currentColor' : `url(#${gradId})`} />
        </svg>
      );
    }

    case 'yi':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cls}
          style={baseStyle}
        >
          <circle
            cx="8.5"
            cy="12"
            r="5"
            stroke={monochrome ? 'currentColor' : '#059669'}
            strokeWidth="2.8"
          />
          <rect
            x="16.5"
            y="6"
            width="3.2"
            height="12"
            rx="1.6"
            fill={monochrome ? 'currentColor' : '#10B981'}
          />
        </svg>
      );

    case 'stepfun': {
      const gradId = `stepfun-grad-${uid}`;
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cls}
          style={baseStyle}
        >
          {!monochrome && (
            <defs>
              <linearGradient id={gradId} x1="3" y1="19" x2="21" y2="5" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#2563EB" />
                <stop offset="100%" stopColor="#38BDF8" />
              </linearGradient>
            </defs>
          )}
          <path
            d="M3.5 15.5H9.5V10.5H15.5V5.5H20.5V9H18V14H12V19H3.5V15.5Z"
            fill={monochrome ? 'currentColor' : `url(#${gradId})`}
          />
        </svg>
      );
    }

    case 'cohere':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cls}
          style={baseStyle}
        >
          <path
            d="M7.8 5.2C11.9 4.5 17.5 6.4 17.5 9.8C17.5 12.1 14.3 13 10.6 13.5C6.8 14 4.2 12.3 4.2 9.4C4.2 7.1 5.6 5.6 7.8 5.2Z"
            fill={monochrome ? 'currentColor' : '#39594D'}
          />
          <path
            d="M11.6 14.8C15.2 14.2 19.6 15.2 19.6 17.7C19.6 19.6 16.9 20.2 13.7 19.9C10.9 19.6 9.2 18.4 9.5 16.6C9.7 15.6 10.5 15 11.6 14.8Z"
            fill={monochrome ? 'currentColor' : '#D18EE2'}
          />
          <circle cx="6.2" cy="17.2" r="2.1" fill={monochrome ? 'currentColor' : '#FF7759'} />
        </svg>
      );

    case 'ollama':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cls}
          style={baseStyle}
        >
          <path
            d="M8.5 3.5C7.6 3.5 7 4.4 7.2 5.4L8 9.2C6.5 10.4 5.6 12.3 5.6 14.4C5.6 18 8.4 20.5 12 20.5C15.6 20.5 18.4 18 18.4 14.4C18.4 12.3 17.5 10.4 16 9.2L16.8 5.4C17 4.4 16.4 3.5 15.5 3.5C14.7 3.5 14 4.2 13.8 5.2L13.3 7.8C12.9 7.7 12.4 7.6 12 7.6C11.6 7.6 11.1 7.7 10.7 7.8L10.2 5.2C10 4.2 9.3 3.5 8.5 3.5Z"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <circle cx="9.8" cy="13.8" r="1.15" fill="currentColor" />
          <circle cx="14.2" cy="13.8" r="1.15" fill="currentColor" />
          <path d="M10.8 16.5C11.2 17 12.8 17 13.2 16.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );

    case 'generic':
    default:
      return fallbackIcon === 'cpu' ? (
        <RiCpuLine
          size={size}
          aria-hidden="true"
          className={cls}
          style={baseStyle}
        />
      ) : (
        <RiSparkling2Line
          size={size}
          aria-hidden="true"
          className={cls}
          style={{ ...baseStyle, opacity: 0.72 }}
        />
      );
  }
});
