import NumberFlow, { NumberFlowGroup } from '@number-flow/react';
import { Fragment, memo } from 'react';
import { useUiLocale } from '../../shared/useUiLocale';
import { clock } from '../../../electron/pace';

// Short transitions for prep metrics only. Presentation timers stay plain text.
const timing = { duration: 260, easing: 'cubic-bezier(0.22, 0.7, 0.3, 1)' };
const motion = {
  transformTiming: timing,
  spinTiming: timing,
  opacityTiming: { duration: 130 },
  respectMotionPreference: true,
};

export const FlowNumber = memo(function FlowNumber({
  value, grouped = false, decimals = 0,
}: {
  value: number;
  grouped?: boolean;
  decimals?: number;
}) {
  const locales = useUiLocale();
  return (
    <NumberFlow
      {...motion} locales={locales}
      value={value}
      format={{ useGrouping: grouped, minimumFractionDigits: decimals, maximumFractionDigits: decimals }}
    />
  );
});

export const FlowClock = memo(function FlowClock({ seconds }: { seconds: number }) {
  const locales = useUiLocale();
  const total = Math.round(Math.abs(seconds));
  return (
    <span role="img" aria-label={clock(seconds)} style={{ whiteSpace: 'nowrap' }}>
      <NumberFlowGroup>
        <NumberFlow {...motion} locales={locales} value={Math.floor(total / 60)} format={{ useGrouping: false }} />
        <NumberFlow
          {...motion} locales={locales}
          value={total % 60}
          prefix=":"
          digits={{ 1: { max: 5 } }}
          format={{ minimumIntegerDigits: 2 }}
        />
      </NumberFlowGroup>
    </span>
  );
});

// Keep the same units and precision as the plain-text rehearsal and usage labels.
// These metrics use ungrouped, non-negative decimals.
export const FlowMetricText = memo(function FlowMetricText({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\d+(?:\.\d+)?)/).map((part, i) =>
        i % 2 === 0 ? part : (
          <FlowNumber key={i} value={Number(part)} decimals={part.split('.')[1]?.length} />
        ),
      )}
    </>
  );
});

// Break between metrics, never inside a unit or cache percentage.
export const TokenUsageBar = memo(function TokenUsageBar({ usage, model }: { usage: string; model?: string }) {
  return (
    <div className="studio-rt__usage-bar" title={[model, usage].filter(Boolean).join(' · ')}>
      {model}
      {usage && usage.split(' · ').map((part, i) => (
        <Fragment key={i}>
          {(i > 0 || model) && ' · '}
          <span><FlowMetricText text={part} /></span>
        </Fragment>
      ))}
    </div>
  );
});
